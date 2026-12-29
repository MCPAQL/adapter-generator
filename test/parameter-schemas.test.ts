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
  assert.deepEqual(upload.params_schema?.properties.paths.items, { type: "string" });
  assert.ok(fill.params_schema);
  assert.deepEqual(fill.params_schema.properties.fields.items, fixture.raw_capture.tools[3].inputSchema.properties.fields?.items);
  const validate = ajv.compile(fill.params_schema);
  const field = { name: "Title", type: "textbox", ref: "r1", value: "hello" };
  assert.equal(validate({ fields: [field] }), true);
  assert.equal(validate({ fields: [{ ...field, type: "unknown" }] }), false);
  assert.equal(validate({ fields: [{ ...field, extra: true }] }), false);
  assert.equal(validate({ fields: [{ name: "Title" }] }), false);
  assert.equal(validate({}), false);
});

function buildWith(properties: Record<string, unknown>, definitions = {}) {
  const op = bundle.normalized_bundle.operations[1];
  return buildSchemaFromDiscoveryBundle({
    bundle: {
      ...bundle,
      raw_capture: { tools: [{ name: op.source_tool_name, inputSchema: { type: "object", properties, $defs: definitions } }] },
      normalized_bundle: { warnings: [], operations: [{
        ...op, params: Object.keys(properties).map((name) => ({
          name, original_name: name, type: "object", required: true, source_path: "inputSchema.properties." + name,
        })),
      }] },
    },
  });
}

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
  assert.equal(metadata.operations[0].params_schema?.properties.matrix.description, "Matrix");
  const validate = ajv.compile(metadata.operations[0].params_schema!);
  assert.equal(validate({ matrix: [[1]] }), true);
  assert.equal(validate({ matrix: [[-1]] }), false);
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
  assert.deepEqual(fragment.properties.fields.items, items);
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
      if (param.type === "array") assert.deepEqual(param.items, op.params_schema.properties[param.name].items);
      assert.equal(param.required, op.params_schema.required?.includes(param.name) ?? false);
    }
  }
});
