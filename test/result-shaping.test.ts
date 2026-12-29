import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

import {
  buildSchemaFromDiscoveryBundle,
  generateAdapterPackage,
  type AdapterResultShaping,
  type DiscoveryBundle,
  type DiscoveryOperation,
} from "@mcpaql/adapter-generator-core";
import { RESULT_SHAPING_RUNTIME } from "../packages/adapter-generator-core/src/result-shaping-runtime.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const fixturePath = path.join(import.meta.dirname, "fixtures/stdio-upstream.mjs");

function operation(name: string, params: Record<string, string> = {}): DiscoveryOperation {
  return {
    source_tool_name: name,
    operation_name: name,
    description: name,
    endpoint: "READ",
    endpoint_confidence: "high",
    danger_level: "safe",
    needs_review: false,
    review_reasons: [],
    params: Object.entries(params).map(([param, type]) => ({
      name: param, original_name: param, type, required: name !== "big" || param === "size", source_path: param,
    })),
    maps_to: `tool:${name}`,
  };
}

const bundle: DiscoveryBundle = {
  schema_version: "1.0.0-draft",
  source: {
    name: "shaping-fixture",
    server_url: "stdio://shaping-fixture",
    auth: { type: "none" },
    capture_config_redacted: { transport: { type: "stdio", command: process.execPath, args: [fixturePath] } },
  },
  normalized_bundle: {
    operations: [
      operation("big", { size: "number", id: "any", fill: "string" }),
      operation("view", { source: "object" }),
      operation("view_number", { id: "number", label: "string" }),
      operation("plain"),
      { ...operation("increment"), endpoint: "UPDATE" },
      { ...operation("env_keys"), danger_level: "dangerous" },
    ],
    warnings: [],
  },
};

const shaping: AdapterResultShaping = {
  max_result_chars: 1000,
  drop_duplicate_text: true,
  handles: [{
    operations: ["big"],
    id_path: "evidence_id",
    keep_paths: ["evidence_id", "limitations", "normalized_result.coverage"],
    continuation: { operation: "view", params: { source: { evidence_id: "${handle}" } } },
  }],
};

async function connect(t: { after: (fn: () => unknown) => void }, resultShaping?: AdapterResultShaping, env: Record<string, string> = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcpaql-shaping-adapter-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = buildSchemaFromDiscoveryBundle({ bundle, overrides: resultShaping ? { result_shaping: resultShaping } : undefined });
  for (const file of generateAdapterPackage({ schema: output.schema, provenance: output.metadata }).files) {
    await mkdir(path.dirname(path.join(dir, file.path)), { recursive: true });
    await writeFile(path.join(dir, file.path), file.content);
  }
  await symlink(path.join(repoRoot, "node_modules"), path.join(dir, "node_modules"), "dir");
  const client = new Client({ name: "shaping-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/server.ts"],
    cwd: dir,
    env: { ...getDefaultEnvironment(), ...env },
    stderr: "ignore",
  }));
  t.after(() => client.close());
  const raw = (args: Record<string, unknown>, name = "mcp_aql_read") => client.callTool({ name, arguments: args });
  const call = async (args: Record<string, unknown>, name?: string) => parse(await raw(args, name));
  return Object.assign(call, { raw });
}

function parse(response: Awaited<ReturnType<Client["callTool"]>>) {
  return JSON.parse((response.content as Array<{ text: string }>)[0].text);
}

// Exercise the generated helpers directly so access counts are observable without
// transport serialization (which would also read getters).
const { uniqueContent, withHandle } = new Function("schema",
  ts.transpile(RESULT_SHAPING_RUNTIME, { target: ts.ScriptTarget.ES2022 }) + "\nreturn { uniqueContent, withHandle };",
)({});

test("structured content is canonicalized at most once, and only for parseable text", () => {
  let reads = 0;
  const structured = { get a() { reads += 1; return [1, { x: true }]; }, b: null };
  const other = [{ type: "image" }, { type: "text", text: "not JSON" }];
  assert.deepEqual(uniqueContent(other, structured), other);
  assert.equal(reads, 0);
  const different = { type: "text", text: '{"a":1}' };
  const duplicate = { type: "text", text: '{"b":null,"a":[1,{"x":true}]}' };
  assert.deepEqual(uniqueContent([different, duplicate, ...other, duplicate, duplicate], structured), [different, ...other]);
  assert.equal(reads, 1);
  assert.deepEqual(uniqueContent([duplicate], structured), []);
  assert.equal(reads, 2);
});

test("whole handle slots retain their type in nested arrays and objects, embedded tokens are literal text", () => {
  const template = { nested: ["${handle}", { id: "${handle}" }], label: "id=${handle}/${handle}", other: 3 };
  for (const id of [0, -42, false, true, Number.MAX_SAFE_INTEGER, 9007199254740993n, "00042", "9007199254740993", "$&$${handle}", [1], { k: 2 }]) {
    const label = typeof id === "object" ? JSON.stringify(id) : String(id);
    assert.deepEqual(withHandle(template, id), { nested: [id, { id }], label: `id=${label}/${label}`, other: 3 });
  }
});

test("without result_shaping, results pass through unchanged and _full_result is an ordinary param", async (t) => {
  // The budget override is ignored, and must not break startup, when shaping is off.
  const call = await connect(t, undefined, { MCPAQL_RESULT_BUDGET_CHARS: "5000" });
  const result = await call({ operation: "big", params: { size: 5000, _full_result: true } });
  assert.equal(result.data.content.length, 1);
  assert.equal(result.data.structured_content.normalized_result.payload.length, 5000);
  assert.deepEqual(result.data.structured_content.received, ["_full_result", "size"]);
  assert.equal(result._meta, undefined);
});

test("an oversized result with a handle rule becomes a summary plus a working continuation", async (t) => {
  const call = await connect(t, shaping);
  const result = await call({ operation: "big", params: { size: 5000 } });
  assert.equal(result.success, true);
  assert.equal(result.data.handle, "ev_fixture");
  assert.deepEqual(result.data.content, []);
  assert.deepEqual(result.data.structured_content, {
    evidence_id: "ev_fixture",
    limitations: ["fixture"],
    normalized_result: { coverage: { status: "complete" } },
  });
  assert.deepEqual(result.data.continuation, { tool: "mcp_aql_read", operation: "view", params: { source: { evidence_id: "ev_fixture" } } });
  assert.ok(result._meta.shaped.original_chars > 10_000);
  assert.ok(result._meta.shaped.returned_chars < 1000);
  assert.ok(result._meta.shaped.omitted.length >= 2);
  assert.match(result._meta.shaped.full_result, /READ.*_full_result: true/);

  const { tool: _tool, ...continuation } = result.data.continuation;
  const followed = await call(continuation);
  assert.deepEqual(followed.data.structured_content, { viewed: "ev_fixture" });
});

test("numeric continuations work against an upstream with number validation", async (t) => {
  const call = await connect(t, {
    ...shaping,
    handles: [{
      ...shaping.handles![0],
      continuation: { operation: "view_number", params: { id: "${handle}", label: "view/${handle}" } },
    }],
  });
  for (const id of [42, 0, -17, Number.MAX_SAFE_INTEGER]) {
    const result = await call({ operation: "big", params: { size: 5000, id } });
    assert.equal(result.data.handle, id);
    const { tool, ...continuation } = result.data.continuation;
    assert.deepEqual((await call(continuation, tool)).data.structured_content, { viewed: id, label: `view/${id}` });
  }
});

test("other JSON handles survive transport, and null or empty handles never produce continuations", async (t) => {
  const call = await connect(t, shaping);
  for (const id of [false, true, "9007199254740993123456", { key: [0, false] }, ["one", 2]]) {
    const result = await call({ operation: "big", params: { size: 5000, id } });
    assert.deepEqual(result.data.handle, id);
    assert.deepEqual(result.data.continuation.params.source.evidence_id, id);
  }
  for (const id of [null, ""]) {
    const result = await call({ operation: "big", params: { size: 5000, id } });
    assert.equal(result.data.continuation, undefined);
    assert.equal(result._meta.shaped.full_result, undefined);
    assert.match(result._meta.shaped.budget_exceeded.reason, /no handle/);
  }
});

test("small results only lose the duplicate text, and say so", async (t) => {
  const call = await connect(t, shaping);
  const result = await call({ operation: "big", params: { size: 10 } });
  assert.deepEqual(result.data.content, []);
  assert.equal(result.data.structured_content.normalized_result.payload.length, 10);
  assert.match(result._meta.shaped.omitted[0], /repeat structured_content exactly/);
  assert.equal(result._meta.shaped.full_result, undefined);
  // Text that says something else than the structured content is kept.
  const view = await call({ operation: "view", params: { source: { evidence_id: "ev_x" } } });
  assert.equal(view.data.content[0].text, "ev_x");
  assert.equal(view._meta, undefined);
  // A result with no structuredContent keeps its text.
  const plain = await call({ operation: "plain" });
  assert.equal(plain.data.content[0].text, "text only");
  assert.equal(plain._meta, undefined);
});

test("duplicate-only shaping never suggests repeating a side effect", async (t) => {
  const call = await connect(t, shaping);
  const result = await call({ operation: "increment" }, "mcp_aql_update");
  assert.deepEqual(result.data.structured_content, { calls: 1, updated: true });
  assert.deepEqual(result.data.content, [{ type: "text", text: "Saved." }]);
  assert.match(result._meta.shaped.omitted[0], /repeat structured_content exactly/);
  assert.ok(!Object.hasOwn(result._meta.shaped, "full_result"));
  assert.doesNotMatch(JSON.stringify(result), /repeat the call/i);
  const batch = await call({ operations: Array(4).fill({ operation: "increment" }) }, "mcp_aql_update");
  assert.equal(batch.results[3].result.data.structured_content.calls, 5);
  assert.doesNotMatch(JSON.stringify(batch), /full_result/);
});

test("params._full_result returns the unshaped result and never reaches the upstream", async (t) => {
  const call = await connect(t, shaping);
  const result = await call({ operation: "big", params: { size: 5000, _full_result: true } });
  assert.equal(result.data.content.length, 1);
  assert.equal(result.data.structured_content.normalized_result.payload.length, 5000);
  assert.deepEqual(result.data.structured_content.received, ["size"]);
  assert.equal(result._meta, undefined);
});

test("a non-zero MCPAQL_RESULT_BUDGET_CHARS overrides the schema budget", async (t) => {
  const call = await connect(t, shaping, { MCPAQL_RESULT_BUDGET_CHARS: "50000" });
  const result = await call({ operation: "big", params: { size: 5000 } });
  assert.equal(result.data.handle, undefined);
  assert.equal(result.data.structured_content.normalized_result.payload.length, 5000);
});

test("over budget without a usable handle, the full result returns with a reason", async (t) => {
  const call = await connect(t, { ...shaping, handles: [{ ...shaping.handles![0], id_path: "nope", keep_paths: ["nope"] }] });
  const result = await call({ operation: "big", params: { size: 5000 } });
  assert.equal(result.data.structured_content.normalized_result.payload.length, 5000);
  assert.match(result._meta.shaped.budget_exceeded.reason, /no handle at nope/);
});

test("an explicit full batch entry bypasses shaping without opting out its siblings", async (t) => {
  const call = await connect(t, shaping);
  const batch = await call({ operations: [
    { operation: "big", params: { size: 5000 } },
    { operation: "big", params: { size: 5000, _full_result: true } },
  ] });
  assert.equal(batch.results[0].result.data.handle, "ev_fixture");
  assert.equal(batch.results[1].result.data.structured_content.normalized_result.payload.length, 5000);
});

test("the single-result budget counts the escaped MCP envelope and accepts an exact fit", async (t) => {
  const args = { operation: "big", params: { size: 200, fill: '"\\\n' } };
  const unbounded = await connect(t, shaping, { MCPAQL_RESULT_BUDGET_CHARS: "0" });
  const expected = await unbounded.raw(args);
  const chars = JSON.stringify(expected).length;
  assert.ok(JSON.stringify(parse(expected)).length < chars - 1);
  const exact = await connect(t, { ...shaping, max_result_chars: chars });
  assert.deepEqual(await exact.raw(args), expected);

  const smaller = await connect(t, { ...shaping, max_result_chars: chars - 1 });
  const response = await smaller.raw(args);
  assert.equal(parse(response).data.handle, "ev_fixture");
  assert.ok(JSON.stringify(response).length <= chars - 1);
});

test("a summary that cannot fit returns a bounded error, including when keep_paths retain a large field", async (t) => {
  const call = await connect(t, {
    ...shaping,
    handles: [{ ...shaping.handles![0], keep_paths: ["evidence_id", "normalized_result"] }],
  });
  const response = await call.raw({ operation: "big", params: { size: 5000 } });
  assert.equal(parse(response).error.code, "RESULT_BUDGET_EXCEEDED");
  assert.match(parse(response).error.message, /_full_result/);
  assert.ok(JSON.stringify(response).length <= shaping.max_result_chars!);
});

test("a batch shares one explicit budget, retaining smaller results and the original order", async (t) => {
  const budget = 2600;
  const call = await connect(t, shaping, { MCPAQL_RESULT_BUDGET_CHARS: String(budget) });
  const small = { operation: "big", params: { size: 900 } };
  const large = { operation: "big", params: { size: 1500 } };
  assert.equal((await call(large)).data.handle, undefined);
  for (const operations of [[small, large], [large, small]]) {
    const response = await call.raw({ operations });
    const batch = parse(response);
    assert.ok(JSON.stringify(response).length <= budget);
    assert.deepEqual(batch.summary, { total: 2, succeeded: 2, failed: 0 });
    assert.equal(batch.results[operations.indexOf(large)].result.data.handle, "ev_fixture");
    const retained = batch.results[operations.indexOf(small)].result;
    assert.equal(retained.data.structured_content.normalized_result.payload.length, 900);
    assert.equal(retained._meta.shaped.full_result, undefined);
  }
});

test("batch framing counts down to the last character, including entries without a handle rule", async (t) => {
  const args = { operations: [
    { operation: "plain" },
    { operation: "big", params: { size: 1200, id: 'ev_"\\' } },
  ] };
  const unbounded = await connect(t, shaping, { MCPAQL_RESULT_BUDGET_CHARS: "0" });
  const expected = await unbounded.raw(args);
  const chars = JSON.stringify(expected).length;
  const exact = await connect(t, { ...shaping, max_result_chars: chars });
  assert.deepEqual(await exact.raw(args), expected);
  const smaller = await connect(t, { ...shaping, max_result_chars: chars - 1 });
  const response = await smaller.raw(args);
  assert.ok(JSON.stringify(response).length <= chars - 1);
  const batch = parse(response);
  assert.deepEqual(batch.results[0], parse(expected).results[0]);
  assert.equal(batch.results[1].result.data.handle, args.operations[1].params!.id);
});

test("25 individually in-budget reads fit one serialized response with usable continuations", async (t) => {
  const budget = 22000;
  const call = await connect(t, { ...shaping, max_result_chars: budget });
  const operations = Array.from({ length: 25 }, (_, index) => ({
    operation: "big", params: { size: 2500, id: `ev_"${index}` },
  }));
  const response = await call.raw({ operations });
  const batch = parse(response);
  assert.ok(JSON.stringify(response).length <= budget);
  assert.deepEqual(batch.summary, { total: 25, succeeded: 25, failed: 0 });
  assert.equal(batch.results.length, 25);
  let summaries = 0;
  for (const [index, { result }] of batch.results.entries()) {
    assert.equal(result.data.structured_content.evidence_id, operations[index].params.id);
    if (result.data.continuation) {
      summaries += 1;
      assert.equal(result.data.continuation.params.source.evidence_id, operations[index].params.id);
    }
  }
  assert.ok(summaries > 0);
});

test("a READ batch too small even for summaries returns a bounded, actionable failure", async (t) => {
  const call = await connect(t, shaping);
  const response = await call.raw({ operations: Array(25).fill({ operation: "big", params: { size: 5000 } }) });
  assert.ok(JSON.stringify(response).length <= shaping.max_result_chars!);
  const result = parse(response);
  assert.equal(result.success, false);
  assert.equal(result.error.code, "RESULT_BUDGET_EXCEEDED");
  assert.match(result.error.message, /fewer operations/);
});

test("over-budget READ batches preserve failures, approval gates and pending operations", async (t) => {
  const call = await connect(t, shaping);
  const big = { operation: "big", params: { size: 5000 } };
  const batch = await call({ operations: [big, { operation: "unknown" }, { operation: "env_keys" }, big] });
  assert.equal(batch.results[0].result.data.handle, "ev_fixture");
  assert.equal(batch.results[1].result.error.code, "NOT_FOUND_OPERATION");
  assert.equal(batch.halted_at.result.error.code, "VALIDATION_SINGLE_CALL_REQUIRED");
  assert.deepEqual(batch.pending_operations, [{ index: 3, ...big }]);
  assert.deepEqual(batch.summary, { total: 4, succeeded: 1, failed: 1, halted: 1, pending: 1 });
});

test("generated README explains the shared serialized budget and escape hatch", () => {
  const { schema } = buildSchemaFromDiscoveryBundle({ bundle, overrides: { result_shaping: shaping } });
  const readme = generateAdapterPackage({ schema }).files.find((file) => file.path === "README.md")!.content;
  assert.match(readme, /1000 characters per response/);
  assert.match(readme, /escaped text, metadata and batch framing/);
  assert.match(readme, /READ batch shares one budget/);
  assert.match(readme, /RESULT_BUDGET_EXCEEDED/);
  assert.match(readme, /params\._full_result: true/);
});

test("MCPAQL_RESULT_BUDGET_CHARS=0 turns the budget off", async (t) => {
  const call = await connect(t, shaping, { MCPAQL_RESULT_BUDGET_CHARS: "0" });
  const result = await call({ operation: "big", params: { size: 5000 } });
  assert.equal(result.data.handle, undefined);
  assert.equal(result.data.structured_content.normalized_result.payload.length, 5000);
  const batch = await call({ operations: Array(2).fill({ operation: "big", params: { size: 5000 } }) });
  assert.equal(batch.results[1].result.data.structured_content.normalized_result.payload.length, 5000);
  assert.deepEqual(batch.results[1].result.data.content, []);
});

test("result_shaping is validated against the adapter's operations", () => {
  const build = (resultShaping: unknown) => () =>
    buildSchemaFromDiscoveryBundle({ bundle, overrides: { result_shaping: resultShaping as AdapterResultShaping } });
  const rule = shaping.handles![0];
  assert.doesNotThrow(build({ max_result_chars: 1000, handles: [{
    ...rule, continuation: { operation: "view", params: { source: { evidence_id: "ev_${handle}" } } },
  }] }));
  assert.throws(build({ max_result_chars: 10, handles: [{ ...rule, operations: ["missing"] }] }), /names operation 'missing'/);
  assert.throws(build({ max_result_chars: 10, handles: [{ ...rule, continuation: { operation: "missing", params: {} } }] }), /must be a READ operation/);
  assert.throws(build({ max_result_chars: 10, handles: [{ ...rule, continuation: { operation: "view", params: {} } }] }), /must pass the handle/);
  assert.throws(build({ max_result_chars: 10, handles: [{ ...rule, keep_paths: ["limitations"] }] }), /must include id_path/);
  assert.throws(build({ max_result_chars: -1 }), /non-negative integer/);
  assert.throws(build({ drop_duplicate_text: "yes" }), /must be a boolean/);
  assert.throws(build({ handles: {} }), /handles must be an array/);
  assert.throws(build({ handles: [rule] }), /max_result_chars must be positive/);
  assert.throws(build({ max_result_chars: 10, handles: [{ ...rule, keep_paths: ["evidence_id", "__proto__.x"] }] }), /without empty, __proto__/);
  assert.throws(build({ max_result_chars: 10, handles: [{ ...rule, id_path: "constructor" }] }), /without empty, __proto__/);
  const withReserved: DiscoveryBundle = {
    ...bundle,
    normalized_bundle: { ...bundle.normalized_bundle, operations: [...bundle.normalized_bundle.operations, operation("echo", { _full_result: "boolean" })] },
  };
  assert.throws(
    () => buildSchemaFromDiscoveryBundle({ bundle: withReserved, overrides: { result_shaping: { drop_duplicate_text: true } } }),
    /declares a '_full_result' parameter/,
  );
  assert.deepEqual(buildSchemaFromDiscoveryBundle({ bundle, overrides: { result_shaping: shaping } }).schema.result_shaping, shaping);
});
