import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { buildSchemaFromDiscoveryBundle, type DiscoveryBundle } from "@mcpaql/adapter-generator-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Ajv2020 } from "ajv/dist/2020.js";

import { generateAdapterPackage } from "../src/generator.js";
import { buildSchemaFromBundle, persistSchemaBuild } from "../src/schema-builder.js";
import fixture from "./fixtures/nested-parameters.json" with { type: "json" };

const bundle = fixture as DiscoveryBundle;
const ajv = new Ajv2020({ allErrors: true });

test("nullable objects and arrays keep nested constraints and use the adapter's public names", () => {
  const { schema, metadata } = buildSchemaFromDiscoveryBundle({
    bundle, overrides: { operations: { searchKnowledgeBase: { operation_name: "find_assets" } } },
  });
  const [create, search] = metadata.operations;
  assert.equal(schema.operations.create?.[0].params?.schedule.type, "object");
  assert.equal(schema.operations.create?.[0].params?.schedule.required, undefined);
  assert.deepEqual(create.params_schema?.properties.schedule, fixture.raw_capture.tools[0].inputSchema.properties.schedule);
  assert.ok(create.params_schema);
  const schedule = ajv.compile(create.params_schema);
  assert.equal(schedule({ schedule: null }), true);
  assert.equal(schedule({ schedule: { hour: 9, timezone: "UTC", reminders: ["chat"] } }), true);
  assert.equal(schedule({ schedule: { hour: 9 } }), false);
  assert.equal(schedule({ schedule: { hour: 9, timezone: "UTC", extra: true } }), false);
  assert.equal(schedule({ schedule: { hour: 9, timezone: "UTC", reminders: ["unknown"] } }), false);

  assert.equal(search.operation_name, "find_assets");
  assert.deepEqual(search.param_mappings, { asset_ids: "assetIds" });
  assert.equal(schema.operations.read[0].params?.asset_ids.type, "array");
  assert.deepEqual(search.params_schema?.properties.asset_ids, { type: ["null", "array"], items: { type: "string" } });
  assert.deepEqual(search.params_schema?.required, ["query"]);
  assert.ok(search.params_schema);
  const assets = ajv.compile(search.params_schema);
  assert.equal(assets({ query: "q", asset_ids: null }), true);
  assert.equal(assets({ query: "q", asset_ids: ["id"] }), true);
  assert.equal(assets({ query: "q", asset_ids: [1] }), false);
  assert.equal(assets({ asset_ids: [] }), false);
});

test("primitive and structured arrays retain item types, enums and required fields", () => {
  const { metadata } = buildSchemaFromDiscoveryBundle({ bundle });
  const [, , upload, fill] = metadata.operations;
  assert.deepEqual(upload.params_schema?.properties.paths, { type: "array", items: { type: "string" } });
  assert.ok(fill.params_schema);
  assert.deepEqual(fill.params_schema.properties.fields, fixture.raw_capture.tools[3].inputSchema.properties.fields);
  const validate = ajv.compile(fill.params_schema);
  const field = { name: "Title", type: "textbox", ref: "r1", value: "hello" };
  assert.equal(validate({ fields: [field] }), true);
  assert.equal(validate({ fields: [{ ...field, type: "unknown" }] }), false);
  assert.equal(validate({ fields: [{ ...field, extra: true }] }), false);
  assert.equal(validate({ fields: [{ name: "Title" }] }), false);
  assert.equal(validate({}), false);
});

function buildWith(properties: Record<string, unknown>, definitions = {}, required = Object.keys(properties)) {
  const op = bundle.normalized_bundle.operations[1];
  return buildSchemaFromDiscoveryBundle({
    bundle: {
      ...bundle,
      raw_capture: { tools: [{ name: op.source_tool_name, inputSchema: { type: "object", properties, $defs: definitions } }] },
      normalized_bundle: { warnings: [], operations: [{
        ...op, params: Object.keys(properties).map((name) => ({
          name, original_name: name, type: "object", required: required.includes(name),
          source_path: "inputSchema.properties." + name,
        })),
      }] },
    },
  });
}

const jsonValues = [null, false, true, 0, 1.5, "text", [], {}];

test("a reference to false forbids the parameter alongside an array schema", () => {
  const { metadata, warnings } = buildWith({
    blocked: { $ref: "#/$defs/never" }, tags: { type: "array", items: { type: "string" } },
  }, { never: false }, ["tags"]);
  const fragment = metadata.operations[0].params_schema;
  assert.ok(fragment);
  assert.equal(fragment.properties.blocked, false);
  assert.deepEqual(warnings, []);
  const validate = ajv.compile(fragment);
  assert.equal(validate({ tags: [] }), true);
  for (const blocked of jsonValues) assert.equal(validate({ tags: [], blocked }), false);
});

test("a reference to true accepts every JSON value but still requires the parameter", () => {
  const { metadata, warnings } = buildWith({ anything: { $ref: "#/$defs/any" } }, { any: true });
  const fragment = metadata.operations[0].params_schema;
  assert.ok(fragment);
  assert.equal(fragment.properties.anything, true);
  assert.deepEqual(warnings, []);
  const validate = ajv.compile(fragment);
  assert.equal(validate({}), false);
  for (const anything of jsonValues) assert.equal(validate({ anything }), true);
});

test("direct boolean schemas each trigger a fragment without adding the flat fallback type", () => {
  for (const allowed of [false, true]) {
    const { schema, metadata, warnings } = buildWith({ forbidden: allowed });
    const fragment = metadata.operations[0].params_schema;
    assert.ok(fragment);
    assert.equal(fragment.properties.forbidden, allowed);
    assert.deepEqual(warnings, []);
    assert.deepEqual(schema.operations.read[0].params?.forbidden, { type: "object", required: true });
    const validate = ajv.compile(fragment);
    for (const forbidden of jsonValues) assert.equal(validate({ forbidden }), allowed);
  }
});

test("nullable scalar types and anyOf/oneOf retain null, without making required keys optional", () => {
  for (const [type, value] of [["integer", 1], ["number", 1.5], ["boolean", false], ["string", "ok"]] as const) {
    const { schema, metadata } = buildWith({ scalar: { type: ["null", type] } });
    assert.equal(schema.operations.read[0].params?.scalar.type, type);
    const validate = ajv.compile(metadata.operations[0].params_schema!);
    assert.equal(validate({ scalar: value }), true);
    assert.equal(validate({ scalar: null }), true);
    assert.equal(validate({ scalar: {} }), false);
    assert.equal(validate({}), false);
  }
  const { schema, metadata } = buildWith({
    names: { anyOf: [{ type: "null" }, { type: "array", items: { type: "string" } }] },
    labels: { oneOf: [{ type: "object", additionalProperties: { type: "integer" } }, { type: "null" }] },
    choice: { anyOf: [{ type: "string" }, { type: "boolean" }] },
  });
  assert.equal(schema.operations.read[0].params?.names.type, "array");
  assert.equal(schema.operations.read[0].params?.labels.type, "object");
  assert.equal(schema.operations.read[0].params?.choice.type, "object");
  const validate = ajv.compile(metadata.operations[0].params_schema!);
  assert.equal(validate({ names: null, labels: null, choice: true }), true);
  assert.equal(validate({ names: ["a"], labels: { foo: 1 }, choice: "x" }), true);
  assert.equal(validate({ names: ["a"], labels: { foo: false }, choice: "x" }), false);
});

test("local item references resolve within the tool and leave no dangling pointers", () => {
  const { schema, metadata } = buildWith(
    { matrix: { $ref: "#/$defs/matrix", description: "Matrix" } },
    {
      matrix: { type: ["array", "null"], items: { type: "array", items: { $ref: "#/$defs/a~1b" } } },
      "a/b": { type: "integer", minimum: 0 },
    },
  );
  assert.equal(schema.operations.read[0].params?.matrix.type, "array");
  const matrix = metadata.operations[0].params_schema?.properties.matrix;
  assert.ok(typeof matrix === "object");
  assert.equal(matrix.description, "Matrix");
  const validate = ajv.compile(metadata.operations[0].params_schema!);
  assert.equal(validate({ matrix: [[1]] }), true);
  assert.equal(validate({ matrix: [[-1]] }), false);
});

test("local references decode URI fragments before JSON Pointer escapes", () => {
  const { metadata } = buildWith(
    { values: { type: "array", items: { $ref: "#/$defs/My%20Type" } } },
    { "My Type": { $ref: "#/$defs/a%7E1b%7E0c" }, "a/b~c": { type: "integer" } },
  );
  assert.deepEqual(metadata.operations[0].params_schema?.properties.values, { type: "array", items: { type: "integer" } });

  // An invalid escape must fail even if the literal token happens to exist.
  const malformed = buildWith({ values: { type: "array", items: { $ref: "#/$defs/%ZZ" } } }, { "%ZZ": true });
  assert.equal(malformed.metadata.operations[0].params_schema, undefined);
  assert.equal(malformed.warnings[0].code, "PARAMS_SCHEMA_OMITTED");
});

test("draft-07 property dependencies require the named properties only when triggered", () => {
  const { metadata } = buildWith({
    payment: { type: "object", dependencies: { credit_card: ["billing_address"] } },
  });
  const fragment = metadata.operations[0].params_schema!;
  assert.deepEqual(fragment.properties.payment, {
    type: "object", dependentRequired: { credit_card: ["billing_address"] },
  });
  const validate = ajv.compile(fragment);
  assert.equal(validate({ payment: {} }), true);
  assert.equal(validate({ payment: { credit_card: "1234" } }), false);
  assert.equal(validate({ payment: { credit_card: "1234", billing_address: "Main St" } }), true);
});

test("draft-07 schema dependencies resolve local references and preserve boolean schemas", () => {
  const billing = { type: "object", required: ["billing_address"] };
  const { metadata } = buildWith({
    payment: { type: "object", dependencies: { credit_card: { $ref: "#/$defs/billing" }, blocked: false } },
  }, { billing });
  const fragment = metadata.operations[0].params_schema!;
  assert.deepEqual(fragment.properties.payment, { type: "object", dependentSchemas: { credit_card: billing, blocked: false } });
  const validate = ajv.compile(fragment);
  assert.equal(validate({ payment: {} }), true);
  assert.equal(validate({ payment: { credit_card: "1234" } }), false);
  assert.equal(validate({ payment: { credit_card: "1234", billing_address: "Main St" } }), true);
  assert.equal(validate({ payment: { blocked: false } }), false);
});

test("legacy and modern dependencies both apply regardless of keyword order", () => {
  const legacy = { dependencies: { card: ["address", "name"], bank: { required: ["account"] } } };
  const modern = {
    dependentRequired: { card: ["name", "code"] },
    dependentSchemas: { bank: { required: ["routing"] } },
  };
  for (const constraints of [{ ...legacy, ...modern }, { ...modern, ...legacy }]) {
    const { metadata } = buildWith({ payment: { type: "object", ...constraints } });
    const validate = ajv.compile(metadata.operations[0].params_schema!);
    const payment = { card: "1234", address: "Main St", name: "A", code: 123, bank: "B", account: 1, routing: 2 };
    assert.equal(validate({ payment }), true);
    for (const key of ["address", "name", "code", "account", "routing"] as const) {
      const { [key]: missing, ...incomplete } = payment;
      assert.equal(validate({ payment: incomplete }), false, key);
    }
  }
});

test("malformed or recursive dependencies omit the entire operation schema", () => {
  const ref = { $ref: "#/$defs/node" };
  for (const dependencies of [null, [], { x: null }, { x: "y" }, { x: ["y", 1] }, { x: ["y", "y"] }, { x: ref }]) {
    const output = buildWith({
      other: { type: "array", items: true }, node: { type: "object", dependencies },
    }, { node: { dependencies: { x: ref } } });
    assert.equal(output.metadata.operations[0].params_schema, undefined);
    assert.equal(output.warnings[0].code, "PARAMS_SCHEMA_OMITTED");
    assert.equal(output.warnings[0].field, "node");
  }
});

test("draft-07 tuples preserve positional and additional item constraints", () => {
  const label = { $ref: "#/$defs/label" };
  const count = { $ref: "#/$defs/count" };
  const { metadata } = buildWith({
    pair: { type: "array", additionalItems: false, items: [label, count], minItems: 2 },
    row: { type: "array", items: [label], additionalItems: count },
  }, { label: { type: "string" }, count: { type: "integer" } });
  const fragment = metadata.operations[0].params_schema!;
  assert.deepEqual(fragment.properties.row, {
    type: "array", prefixItems: [{ type: "string" }], items: { type: "integer" },
  });
  const validate = new Ajv2020({ strictTuples: false }).compile(fragment);
  assert.equal(validate({ pair: ["a", 1], row: ["b", 2] }), true);
  assert.equal(validate({ pair: [1, "a"], row: [] }), false);
  assert.equal(validate({ pair: ["a", 1, 2], row: [] }), false);
  assert.equal(validate({ pair: ["a", 1], row: ["b", "bad"] }), false);
});

test("open tuples keep their prefix and invalid tuples omit the operation schema", () => {
  const items = [{ type: "string" }];
  const open = buildWith({ row: { type: "array", items } });
  assert.deepEqual(open.metadata.operations[0].params_schema?.properties.row, { type: "array", prefixItems: items });
  for (const tuple of [{ items: [] }, { items, prefixItems: [false] }, { items, additionalItems: null }]) {
    const output = buildWith({ row: { type: "array", ...tuple } });
    assert.equal(output.metadata.operations[0].params_schema, undefined);
    assert.equal(output.warnings[0].code, "PARAMS_SCHEMA_OMITTED");
  }
});

test("shared definitions can be reused but cannot expand without a bound", () => {
  const definitions: Record<string, unknown> = { leaf: { type: "string" } };
  let node = { $ref: "#/$defs/leaf" };
  for (let i = 0; i < 12; i++) {
    definitions[i] = { type: "object", properties: { left: node, right: node } };
    node = { $ref: "#/$defs/" + i };
  }
  const small = buildWith({ tree: { $ref: "#/$defs/2" } }, definitions);
  assert.ok(small.metadata.operations[0].params_schema);
  const large = buildWith({ tree: node }, definitions);
  assert.equal(large.metadata.operations[0].params_schema, undefined);
  assert.equal(large.warnings[0].code, "PARAMS_SCHEMA_OMITTED");
});

test("excessive nesting, cyclic, missing and external references cannot produce partial schemas", () => {
  let deep: object = { type: "string" };
  for (let i = 0; i < 10000; i++) deep = { type: "array", items: deep };
  const cyclic: { type: string; items?: object } = { type: "array" };
  cyclic.items = cyclic;
  const ref = { $ref: "#/$defs/node" };
  for (const items of [deep, cyclic, ref, { $ref: "#/$defs/missing" }, { $ref: "https://example.invalid/schema" }]) {
    const output = buildWith({ nodes: { type: ["null", "array"], items } }, { node: { type: "array", items: ref } });
    assert.equal(output.schema.operations.read[0].params?.nodes.type, "array");
    assert.equal(output.metadata.operations[0].params_schema, undefined);
    assert.equal(output.warnings[0].code, "PARAMS_SCHEMA_OMITTED");
    assert.doesNotThrow(() => JSON.stringify(output));
  }
});

test("a normalized-only bundle keeps its existing scalar parameters", () => {
  const { schema, metadata } = buildSchemaFromDiscoveryBundle({ bundle: { ...bundle, raw_capture: undefined } });
  assert.equal(schema.operations.read[0].params?.query.pattern, "^\\S");
  assert.equal(metadata.operations[1].params_schema, undefined);
});

test("inline nullable arrays remain valid when no raw tool is available", () => {
  const inline = structuredClone(bundle);
  delete inline.raw_capture;
  const fields = inline.normalized_bundle.operations[3].params[0];
  const items = fixture.raw_capture.tools[3].inputSchema.properties.fields!.items;
  Object.assign(fields, { type: ["null", "array"], items });
  const { schema, metadata } = buildSchemaFromDiscoveryBundle({ bundle: inline });
  assert.deepEqual(schema.operations.execute?.[1].params?.fields, { type: "array", required: true });
  const fragment = metadata.operations[3].params_schema!;
  assert.deepEqual(fragment.properties.fields, { type: ["null", "array"], items });
  assert.equal(ajv.compile(fragment)({ fields: null }), true);
});

test("nullable enums retain null in JSON Schema and only strings in the adapter definition", () => {
  const input = structuredClone(bundle);
  const query = input.normalized_bundle.operations[1].params[1];
  query.enum = ["open", "closed"];
  input.raw_capture!.tools[1] = {
    name: "searchKnowledgeBase",
    inputSchema: { properties: { query: { type: ["null", "string"], enum: [null, "open", "closed"] } } },
  };
  const { schema, metadata } = buildSchemaFromDiscoveryBundle({ bundle: input });
  assert.deepEqual(schema.operations.read[0].params?.query.enum, ["open", "closed"]);
  const validate = ajv.compile(metadata.operations[1].params_schema!);
  assert.equal(validate({ query: null }), true);
  assert.equal(validate({ query: "open" }), true);
  assert.equal(validate({ query: "other" }), false);
});

test("generated adapter exposes the persisted schema only on named introspection", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "mcpaql-nested-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const output = await buildSchemaFromBundle({ bundlePath: path.join(import.meta.dirname, "fixtures/nested-parameters.json") });
  await persistSchemaBuild(output, root);
  await generateAdapterPackage({
    schemaPath: path.join(root, "adapter-schema.json"),
    provenancePath: path.join(root, "adapter-provenance.json"),
    outDir: root,
  });
  const generated = JSON.parse(await readFile(path.join(root, "src/schema.json"), "utf8"));
  assert.deepEqual(generated, JSON.parse(JSON.stringify(output.schema)));
  await symlink(path.resolve(import.meta.dirname, "../node_modules"), path.join(root, "node_modules"), "dir");
  const client = new Client({ name: "nested-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", "src/server.ts"], cwd: root,
  }));
  const introspect = async (name?: string) => {
    const result = await client.callTool({
      name: "mcp_aql_read", arguments: { operation: "introspect", params: { query: "operations", name } },
    });
    return JSON.parse((result.content as Array<{ text: string }>)[0].text).data;
  };
  assert.doesNotMatch(JSON.stringify(await introspect()), /params_schema/);
  for (const op of output.metadata.operations) {
    const { operation } = await introspect(op.operation_name);
    assert.ok(op.params_schema);
    assert.deepEqual(operation.params_schema, op.params_schema);
    for (const param of operation.parameters) {
      if (param.type === "array") {
        const property: Record<string, unknown> | boolean = op.params_schema.properties[param.name];
        assert.ok(typeof property === "object");
        assert.deepEqual(param.items, property.items);
      }
      assert.equal(param.required, op.params_schema.required?.includes(param.name) ?? false);
    }
  }
});
