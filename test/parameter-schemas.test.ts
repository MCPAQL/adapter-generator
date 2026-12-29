import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { buildSchemaFromDiscoveryBundle, type DiscoveryBundle, type SchemaBuildOutput } from "@mcpaql/adapter-generator-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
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

test("GitHub, Chief and Playwright retain their nested schemas and root property policies", () => {
  const { metadata, warnings } = buildSchemaFromDiscoveryBundle({ bundle });
  assert.deepEqual(warnings, []);
  const [, search, upload, , push] = metadata.operations;
  assert.ok(search.params_schema && upload.params_schema && push.params_schema);
  const assets = ajv.compile(search.params_schema);
  assert.equal(assets({ query: "q", asset_ids: ["id"] }), true);
  assert.equal(assets({ query: "q", assetIds: ["id"] }), false);
  const paths = ajv.compile(upload.params_schema);
  assert.equal(paths({ paths: ["file"] }), true);
  assert.equal(paths({ paths: [0] }), false);
  assert.equal(paths({ paths: [], extra: true }), false);
  const files = ajv.compile(push.params_schema);
  assert.equal(files({ files: [{ path: "a", content: "b" }], extra: true }), true);
  assert.equal(files({ files: [{ path: "a" }] }), false);
});

function buildWith(
  properties: Record<string, unknown>, definitions = {}, required = Object.keys(properties), root: Record<string, unknown> = {},
) {
  const op = bundle.normalized_bundle.operations[1];
  const inputSchema = { type: "object", properties, $defs: definitions, ...root };
  return buildSchemaFromDiscoveryBundle({
    bundle: {
      ...bundle,
      raw_capture: { tools: [{ name: op.source_tool_name, inputSchema }] },
      normalized_bundle: { warnings: [], operations: [{
        ...op, params: Object.keys(properties).map((name) => ({
          name, original_name: name, type: "object", required: required.includes(name),
          source_path: "inputSchema.properties." + name,
        })),
      }] },
    },
  });
}

test("unsupported constraints on the parameter object omit the whole fragment and keep flat parameters", () => {
  const properties = {
    tags: { type: "array", items: { type: "string" } },
    credit_card: { type: "string" },
    billing_address: { type: "string" },
  };
  const billing = { required: ["billing_address"] };
  const constraints = {
    dependencies: { credit_card: ["billing_address"] },
    dependentRequired: { credit_card: ["billing_address"] },
    dependentSchemas: { credit_card: billing },
    anyOf: [billing], oneOf: [billing], allOf: [billing], not: billing,
    if: billing, then: billing, else: billing,
    minProperties: 1, maxProperties: 2, patternProperties: { "^credit": false },
    propertyNames: { pattern: "^bill" }, unevaluatedProperties: false,
    $ref: "#/$defs/billing", $dynamicRef: "#billing", $recursiveRef: "#",
    additionalProperties: { type: "integer" }, enum: [{}], const: {},
    required: ["billing_address"], type: "array",
  };
  for (const [keyword, value] of Object.entries(constraints)) {
    const { schema, metadata, warnings } = buildWith(properties, { billing }, [], { [keyword]: value });
    assert.equal(metadata.operations[0].params_schema, undefined, keyword);
    assert.equal(schema.operations.read[0].params?.tags.type, "array");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].code, "PARAMS_SCHEMA_OMITTED");
    assert.equal(warnings[0].tool, "searchKnowledgeBase");
    assert.equal(warnings[0].field, "inputSchema." + keyword);
  }
});

test("closed roots reject unknown keys even without nested values and omit conflicting parameters", () => {
  const closed = { additionalProperties: false };
  for (const properties of [{}, { name: { type: "string" } }]) {
    const { metadata, warnings } = buildWith(properties, {}, [], closed);
    assert.deepEqual(warnings, []);
    const validate = ajv.compile(metadata.operations[0].params_schema!);
    assert.equal(validate({}), true);
    assert.equal(validate({ unknown: 1 }), false);
  }

  const tags = { type: "array", items: { type: "string" } };
  const output = buildWith({ tags, extra: { type: "string" } }, {}, [], { ...closed, properties: { tags } });
  assert.equal(output.metadata.operations[0].params_schema, undefined);
  assert.equal(output.warnings[0].code, "PARAMS_SCHEMA_OMITTED");
  assert.equal(output.warnings[0].field, "inputSchema.additionalProperties");
});

test("root annotations, definitions and explicit open objects allow nested schemas", () => {
  const { metadata, warnings } = buildWith({ tags: { type: "array", items: { $ref: "#/definitions/tag" } } }, {}, [], {
    title: "Tags", description: "Search by tag", additionalProperties: true, definitions: { tag: { type: "string" } },
  });
  assert.deepEqual(warnings, []);
  const validate = ajv.compile(metadata.operations[0].params_schema!);
  assert.equal(validate({ tags: ["x"], extra: 1 }), true);
  assert.equal(validate({ tags: [1] }), false);
});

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

test("Draft-04/06/07 references ignore all siblings, including annotations and nested references", () => {
  const names = {
    type: "array", title: "Names", description: "Target", items: { $ref: "#/definitions/name", minLength: 4 },
  };
  const definitions = { names, name: { type: "string" } };
  const properties = { value: { $ref: "#/definitions/names", minItems: 2, title: "Ignored", description: "Ignored" } };
  // Ajv 8 applies sibling constraints even in its Draft-07 class unless explicitly configured.
  const upstream = new Ajv({ ignoreKeywordsWithRef: true, strictTypes: false, logger: false }).compile({
    $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties, definitions,
  });
  for (const draft of ["04", "06", "07"]) {
    for (const $schema of [`http://json-schema.org/draft-${draft}/schema#`, `https://json-schema.org/draft-${draft}/schema`]) {
      const { metadata, warnings } = buildWith(properties, {}, ["value"], { $schema, definitions });
      assert.deepEqual(warnings, [], $schema);
      const fragment = metadata.operations[0].params_schema!;
      assert.deepEqual(fragment.properties.value, { ...names, items: definitions.name });
      const projected = ajv.compile(fragment);
      for (const value of [[], ["a"], ["a", "b"], [1], null]) {
        assert.equal(projected({ value }), upstream({ value }), $schema);
      }
      assert.equal(projected({ value: [] }), true);
    }
  }
});

test("normalized flat fields cannot restore ignored Draft-07 reference siblings", () => {
  const input = structuredClone(bundle);
  const param = input.normalized_bundle.operations[1].params[1];
  const siblings = { description: "Ignored", pattern: "^x", default: "x", enum: ["x"] };
  Object.assign(param, siblings);
  input.raw_capture!.tools[1] = {
    name: "searchKnowledgeBase",
    inputSchema: {
      $schema: "https://json-schema.org/draft-07/schema#",
      properties: { query: { $ref: "#/definitions/query", ...siblings, allOf: [{ $ref: "#/missing" }] } },
      definitions: { query: { description: "Target" } },
    },
  };
  const { schema, metadata, warnings } = buildSchemaFromDiscoveryBundle({ bundle: input });
  assert.deepEqual(warnings, []);
  assert.deepEqual(metadata.operations[1].params_schema?.properties.query, { description: "Target" });
  assert.deepEqual(schema.operations.read[0].params?.query, { type: "string", required: true, description: "Target" });
});

test("Draft-04 references preserve boolean bounds and tuple limits from the target only", () => {
  const definitions = {
    row: {
      type: "array", items: [{ type: "number", minimum: 0, exclusiveMinimum: true, maximum: 2, exclusiveMaximum: false }],
      additionalItems: false,
    },
  };
  const { metadata, warnings } = buildWith({ value: { $ref: "#/definitions/row", minItems: 2 } }, {}, ["value"], {
    $schema: "http://json-schema.org/draft-04/schema#", definitions,
  });
  assert.deepEqual(warnings, []);
  const validate = new Ajv2020({ strictTuples: false }).compile(metadata.operations[0].params_schema!);
  assert.equal(validate({ value: [] }), true);
  assert.equal(validate({ value: [0] }), false);
  assert.equal(validate({ value: [2] }), true);
  assert.equal(validate({ value: [3] }), false);
  assert.equal(validate({ value: [1, 2] }), false);
});

test("incompatible dialect keywords in active targets fail closed", () => {
  for (const [draft, target] of [
    ["draft-04", { exclusiveMaximum: 2 }],
    ["draft-04", { contains: { type: "number" } }],
    ["draft-04", { items: true }],
    ["draft-06", { minimum: 0, exclusiveMinimum: true }],
    ["draft-06", { if: true, then: false }],
    ["draft-07", { unevaluatedProperties: false }],
    ["draft-07", { dependentRequired: { name: ["id"] } }],
    ["draft/2019-09", { prefixItems: [false] }],
    ["draft/2020-12", { dependencies: { name: ["id"] } }],
    ["draft/2020-12", { items: [false] }],
    ["draft/2020-12", { $schema: "https://example.org/custom", type: "array" }],
  ] as const) {
    const output = buildWith({ value: { $ref: "#/definitions/target" } }, {}, [], {
      $schema: `http://json-schema.org/${draft}/schema#`, definitions: { target },
    });
    assert.equal(output.metadata.operations[0].params_schema, undefined, draft);
    assert.equal(output.warnings[0].code, "PARAMS_SCHEMA_OMITTED", draft);
  }
});

test("unknown dialects omit the fragment instead of guessing how to handle $ref siblings", () => {
  for (const $schema of ["https://example.org/draft-07/schema#", "https://json-schema.org/draft-07/schema#extra", null]) {
    const output = buildWith({ value: { $ref: "#/$defs/list", minItems: 2 } }, { list: { type: "array" } }, [], { $schema });
    assert.equal(output.metadata.operations[0].params_schema, undefined);
    assert.equal(output.warnings.length, 1);
    assert.equal(output.warnings[0].code, "PARAMS_SCHEMA_OMITTED");
    assert.equal(output.warnings[0].field, "inputSchema.$schema");
  }
});

function checkRefSiblings(target: object, siblings: object, cases: [unknown, boolean][], $schema?: string) {
  const $defs = { target };
  const properties = { value: { $ref: "#/$defs/target", ...siblings } };
  const root = $schema ? { $schema } : {};
  const { metadata, warnings } = buildWith(properties, $defs, ["value"], root);
  assert.deepEqual(warnings, []);
  const fragment = metadata.operations[0].params_schema;
  assert.ok(fragment);
  const validator = new Ajv2020({ strictTypes: false, strictTuples: false });
  const source = $schema === "https://json-schema.org/draft/2019-09/schema"
    ? new Ajv2019({ strictTypes: false, strictTuples: false }) : validator;
  const upstream = source.compile({ ...root, type: "object", properties, $defs });
  const projected = validator.compile(fragment);
  for (const [value, expected] of cases) {
    assert.equal(upstream({ value }), expected, `upstream ${JSON.stringify(value)}`);
    assert.equal(projected({ value }), expected, `projected ${JSON.stringify(value)}`);
  }
}

test("modern and implicit dialects enforce $ref siblings and share evaluated items and properties", () => {
  const draft2019 = "https://json-schema.org/draft/2019-09/schema";
  for (const $schema of [draft2019, "https://json-schema.org/draft/2020-12/schema", undefined]) {
    const tuple = [{ type: "string" }, { type: "integer" }];
    const row = $schema === draft2019 ? { items: tuple } : { prefixItems: tuple };
    checkRefSiblings({ type: "array", ...row }, { minItems: 2, unevaluatedItems: false }, [
      [[], false], [["a", 1], true], [["a", 1, 2], false], [["a", "b"], false],
    ], $schema);
    checkRefSiblings({ type: "object", properties: { name: { type: "string" } } }, { unevaluatedProperties: false }, [
      [{ name: "a" }, true], [{ name: "a", extra: 1 }, false],
    ], $schema);
  }
});

test("unevaluatedProperties sees properties evaluated by both $ref and its siblings", () => {
  const named = { type: "object", properties: { name: { type: "string" } } };
  checkRefSiblings(named, { unevaluatedProperties: false }, [
    [{ name: "x" }, true],
    [{ name: "x", extra: 1 }, false],
    [{ name: 1 }, false],
  ]);
  checkRefSiblings(named, { properties: { id: { type: "integer" } }, unevaluatedProperties: false }, [
    [{ name: "x", id: 1 }, true],
    [{ name: "x", id: "bad" }, false],
    [{ name: "x", id: 1, extra: 1 }, false],
  ]);
});

test("unevaluatedItems sees prefix items evaluated by both $ref and its siblings", () => {
  const row = { type: "array", prefixItems: [{ type: "string" }] };
  checkRefSiblings(row, { unevaluatedItems: false }, [
    [["x"], true],
    [["x", 1], false],
    [[1], false],
  ]);
  checkRefSiblings(row, { prefixItems: [true, { type: "integer" }], minItems: 2, unevaluatedItems: false }, [
    [["x", 1], true],
    [["x"], false],
    [[1, 1], false],
    [["x", "bad"], false],
    [["x", 1, 2], false],
  ]);
});

const draft2019Root = { $schema: "https://json-schema.org/draft/2019-09/schema" };
const stringPair = [{ type: "string" }, { type: "string" }];
const longString = { type: "string", minLength: 3 };

test("Draft 2019-09 tuples with contains and unevaluatedItems omit the fragment and keep flat params", () => {
  const { schema, metadata, warnings } = buildWith({
    label: { type: "string" },
    row: { type: "array", items: stringPair, contains: longString, unevaluatedItems: false },
  }, {}, ["row"], draft2019Root);
  assert.equal(metadata.operations[0].params_schema, undefined);
  assert.deepEqual(schema.operations.read[0].params, {
    label: { type: "string" }, row: { type: "array", required: true },
  });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "PARAMS_SCHEMA_OMITTED");
  assert.equal(warnings[0].field, "row");
  assert.match(warnings[0].message, /contains.*unevaluatedItems/);
});

test("Draft 2019-09 unevaluatedItems detects contains through references and applicators", () => {
  const ref = { $ref: "#/$defs/target" };
  const definitions = { target: { contains: longString } };
  for (const branch of [ref, { allOf: [{ anyOf: [ref] }] }, { if: true, then: { contains: false } }]) {
    const row = { type: "array", unevaluatedItems: false, ...branch };
    const { metadata, warnings } = buildWith({ row }, definitions, ["row"], draft2019Root);
    assert.equal(metadata.operations[0].params_schema, undefined);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].code, "PARAMS_SCHEMA_OMITTED");
    assert.equal(warnings[0].field, "row");
    assert.match(warnings[0].message, /contains.*unevaluatedItems/);
  }
});

test("Draft 2019-09 keeps independent array constraints and only applies adjacent contains bounds", () => {
  const row = { type: "array", items: stringPair, unevaluatedItems: false, minContains: 1, maxContains: 1 };
  const tags = { type: "array", contains: longString, minContains: 1, maxContains: 1 };
  const { metadata, warnings } = buildWith({ row, tags }, { unused: tags }, ["row", "tags"], draft2019Root);
  assert.deepEqual(warnings, []);
  const validate = new Ajv2020({ strictTuples: false }).compile(metadata.operations[0].params_schema!);
  assert.equal(validate({ row: ["a", "b"], tags: ["abc"] }), true);
  assert.equal(validate({ row: ["a", "b", "ccc"], tags: ["abc"] }), false);
  assert.equal(validate({ row: [], tags: ["a"] }), false);
  assert.equal(validate({ row: [], tags: ["abc", "def"] }), false);
});

test("Draft 2020-12 and undeclared tuples preserve contains alongside unevaluatedItems", () => {
  const row = { type: "array", prefixItems: stringPair, contains: longString, unevaluatedItems: false };
  const validator = new Ajv2020({ strictTuples: false });
  const upstream = validator.compile(row);
  assert.equal(upstream(["a", "b", "ccc"]), true);
  for (const root of [{ $schema: "https://json-schema.org/draft/2020-12/schema" }, {}]) {
    const { metadata, warnings } = buildWith({ row }, {}, ["row"], root);
    assert.deepEqual(warnings, []);
    const fragment = metadata.operations[0].params_schema!;
    assert.deepEqual(fragment.properties.row, row);
    const projected = validator.compile(fragment);
    for (const value of [["a", "b", "ccc"], ["abc", "b"], ["a", "b"], [1, "abc"]]) {
      assert.equal(projected({ row: value }), upstream(value), JSON.stringify(value));
    }
  }
});

test("unevaluated constraints inside a $ref target cannot see the caller's annotations", () => {
  const target = {
    properties: { name: { type: "string" } }, unevaluatedProperties: false,
    prefixItems: [{ type: "string" }], unevaluatedItems: false,
  };
  checkRefSiblings(target, {
    properties: { id: { type: "integer" } }, unevaluatedProperties: false,
    prefixItems: [true, { type: "integer" }], unevaluatedItems: false,
  }, [
    [{ name: "x" }, true],
    [{ name: "x", id: 1 }, false],
    [["x"], true],
    [["x", 1], false],
  ]);
});

test("local references decode URI fragments before JSON Pointer escapes", () => {
  const { metadata } = buildWith(
    { values: { type: "array", items: { $ref: "#/$defs/My%20Type" } } },
    { "My Type": { $ref: "#/$defs/a%7E1b%7E0c" }, "a/b~c": { type: "integer" } },
  );
  assert.deepEqual(metadata.operations[0].params_schema?.properties.values, { type: "array", items: { type: "integer" } });
});

test("encoded slashes separate JSON Pointer tokens even when a literal key matches", () => {
  const definitions = {
    group: { $defs: { value: { type: "integer" } } },
    "group/$defs/value": { type: "string" },
  };
  for (const $ref of ["#/$defs/group%2F$defs%2Fvalue", "#%2F$defs/group/$defs/value"]) {
    const { metadata, warnings } = buildWith({ values: { type: "array", items: { $ref } } }, definitions);
    assert.deepEqual(warnings, [], $ref);
    assert.deepEqual(metadata.operations[0].params_schema?.properties.values, { type: "array", items: { type: "integer" } }, $ref);
  }
});

test("local references unescape each JSON Pointer token exactly once", () => {
  const definitions = {
    "a/b": { type: "string" }, "a~b": { type: "integer" }, "a~1b": { type: "boolean" }, name: { type: "number" },
  };
  for (const [$ref, items] of [
    ["#/$defs/a~1b", definitions["a/b"]],
    ["#/$defs/a~0b", definitions["a~b"]],
    ["#/$defs/a~01b", definitions["a~1b"]],
    ["#/%24defs/name", definitions.name],
  ] as const) {
    const { metadata, warnings } = buildWith({ values: { type: "array", items: { $ref } } }, definitions);
    assert.deepEqual(warnings, [], $ref);
    assert.deepEqual(metadata.operations[0].params_schema?.properties.values, { type: "array", items }, $ref);
  }
});

test("invalid local pointers omit the schema even when the literal token exists", () => {
  const definitions = { "%ZZ": true, "a~2b": true, "a~": true };
  for (const $ref of ["#/$defs/%ZZ", "#/$defs/a~2b", "#/$defs/a~", "#/$defs/a%7E2b", "#%24defs"]) {
    const { metadata, warnings } = buildWith({ values: { type: "array", items: { $ref } } }, definitions);
    assert.equal(metadata.operations[0].params_schema, undefined, $ref);
    assert.equal(warnings[0].code, "PARAMS_SCHEMA_OMITTED", $ref);
  }
});

test("draft-2019-09 recursive array items omit the whole fragment and keep flat parameters", () => {
  const { schema, metadata, warnings } = buildWith({
    label: { type: "string" },
    children: { type: "array", items: { $recursiveRef: "#" } },
  }, {}, ["label"], { $schema: "https://json-schema.org/draft/2019-09/schema", $recursiveAnchor: true });
  assert.equal(metadata.operations[0].params_schema, undefined);
  assert.deepEqual(schema.operations.read[0].params, {
    label: { type: "string", required: true }, children: { type: "array" },
  });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "PARAMS_SCHEMA_OMITTED");
  assert.equal(warnings[0].tool, "searchKnowledgeBase");
  assert.equal(warnings[0].field, "children");
  assert.match(warnings[0].message, /\$recursiveRef/);
});

test("unsupported keywords in referenced subschemas cannot silently disappear", () => {
  const unsupported = {
    $dynamicRef: "#node", $recursiveRef: "#", $id: "child.json", id: "child.json",
    $anchor: "node", $dynamicAnchor: "node", $recursiveAnchor: true, $vocabulary: { "urn:custom": true },
    contentSchema: { type: "number" }, disallow: "null", divisibleBy: 2, extends: { type: "string" },
    requires: "other", required: true, exclusiveMinimum: true, exclusiveMaximum: false,
    nullable: true, discriminator: { propertyName: "kind" }, customAssertion: true,
  };
  for (const [key, value] of Object.entries(unsupported)) {
    const { metadata, warnings } = buildWith({
      data: { type: "object", properties: { child: { $ref: "#/$defs/node" } } },
    }, { node: { [key]: value } });
    assert.equal(metadata.operations[0].params_schema, undefined, key);
    assert.equal(warnings.length, 1, key);
    assert.equal(warnings[0].code, "PARAMS_SCHEMA_OMITTED", key);
    assert.equal(warnings[0].field, "data", key);
    assert.ok(warnings[0].message.includes(key), key);
  }
});

test("local pointers cannot skip over a change of schema base URI", () => {
  for (const key of ["$id", "id"]) {
    const { metadata, warnings } = buildWith({
      values: { type: "array", items: { $ref: "#/$defs/resource/properties/value" } },
    }, {
      resource: {
        [key]: "child.json", $defs: { item: { type: "integer" } },
        properties: { value: { $ref: "#/$defs/item" } },
      },
      item: true,
    });
    assert.equal(metadata.operations[0].params_schema, undefined, key);
    assert.equal(warnings[0].code, "PARAMS_SCHEMA_OMITTED");
  }
});

test("annotations, unused definitions and property names are not validation keywords", () => {
  const unused = { $recursiveRef: "#" };
  const { metadata, warnings } = buildWith({
    data: {
      type: "object", $schema: "https://json-schema.org/draft/2020-12/schema", $comment: "metadata",
      $defs: { unused }, definitions: { unused }, deprecated: true, readOnly: true, writeOnly: false,
      examples: [unused], "x-custom": unused, contentEncoding: "base64", contentMediaType: "application/json",
      example: { id: 1 }, xml: { name: "data" }, externalDocs: { url: "https://example.org" },
      properties: { id: { $ref: "#/$defs/id" }, $recursiveRef: { type: "boolean" } }, required: ["id"],
    },
  }, { id: { type: "integer" } });
  assert.deepEqual(warnings, []);
  const validate = ajv.compile(metadata.operations[0].params_schema!);
  assert.equal(validate({ data: { id: 1, $recursiveRef: true } }), true);
  assert.equal(validate({ data: { id: "1" } }), false);
});

test("draft-04 boolean exclusive bounds translate to numeric bounds without changing the endpoints", () => {
  for (const exclusive of [true, false]) {
    const { metadata, warnings } = buildWith({
      values: { type: "array", items: {
        type: "number", exclusiveMinimum: exclusive, minimum: 0, maximum: 2, exclusiveMaximum: exclusive,
      } },
    });
    assert.deepEqual(warnings, []);
    const validate = ajv.compile(metadata.operations[0].params_schema!);
    assert.equal(validate({ values: [0] }), !exclusive);
    assert.equal(validate({ values: [2] }), !exclusive);
    assert.equal(validate({ values: [1] }), true);
    assert.equal(validate({ values: [-1] }), false);
    assert.equal(validate({ values: [3] }), false);
  }
});

test("constraints outside flat parameters trigger a fragment on their own", () => {
  const { metadata } = buildWith({ ids: { type: "array", contains: { type: "integer", exclusiveMinimum: 0 } } });
  const ids = ajv.compile(metadata.operations[0].params_schema!);
  assert.equal(ids({ ids: [0] }), false);
  assert.equal(ids({ ids: [0, 1] }), true);

  const codes = buildWith({ code: { type: "integer", enum: [1, 2] } });
  const code = ajv.compile(codes.metadata.operations[0].params_schema!);
  assert.equal(code({ code: 1 }), true);
  assert.equal(code({ code: 3 }), false);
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

test("an inline recursive reference cannot hide behind the absence of a raw capture", () => {
  const inline = structuredClone(bundle);
  delete inline.raw_capture;
  const [assets, query] = inline.normalized_bundle.operations[1].params;
  Object.assign(assets, { type: "array", items: { type: "string" } });
  Object.assign(query, { $recursiveRef: "#" });
  const { metadata, warnings } = buildSchemaFromDiscoveryBundle({ bundle: inline });
  assert.equal(metadata.operations[1].params_schema, undefined);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "PARAMS_SCHEMA_OMITTED");
  assert.equal(warnings[0].field, "query");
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

async function startAdapter(t: TestContext, output: SchemaBuildOutput) {
  const root = await mkdtemp(path.join(tmpdir(), "mcpaql-nested-"));
  t.after(() => rm(root, { force: true, recursive: true }));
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
  return async (name?: string) => {
    const result = await client.callTool({
      name: "mcp_aql_read", arguments: { operation: "introspect", params: { query: "operations", name } },
    });
    return JSON.parse((result.content as Array<{ text: string }>)[0].text).data;
  };
}

test("generated adapter exposes the persisted schema only on named introspection", async (t) => {
  const output = await buildSchemaFromBundle({ bundlePath: path.join(import.meta.dirname, "fixtures/nested-parameters.json") });
  const introspect = await startAdapter(t, output);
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

test("named introspection keeps closed objects compatible with adapter controls and respects omissions", async (t) => {
  const input = structuredClone(bundle);
  input.normalized_bundle.operations.push({
    ...input.normalized_bundle.operations[1], source_tool_name: "list_projects", operation_name: "list_projects",
    maps_to: "tool:list_projects", params: [],
  });
  input.raw_capture!.tools[2] = {
    name: "browser_file_upload", inputSchema: { ...fixture.raw_capture.tools[2].inputSchema, minProperties: 1 },
  };
  const output = buildSchemaFromDiscoveryBundle({
    bundle: input,
    overrides: {
      tenancy: { header: "X-Project", noun: "project", list_operation: "list_projects", id_field: "id", name_field: "name" },
      result_shaping: { drop_duplicate_text: true },
    },
  });
  const introspect = await startAdapter(t, output);
  const { operation } = await introspect("search_knowledge_base");
  const validate = ajv.compile(operation.params_schema);
  assert.equal(validate({ query: "q", project_id: "p", _full_result: true }), true);
  assert.equal(validate({ query: "q", project_id: 1 }), false);
  assert.equal(validate({ query: "q", _full_result: "yes" }), false);
  assert.equal(validate({ query: "q", extra: true }), false);
  assert.equal((await introspect("browser_file_upload")).operation.params_schema, undefined);
});
