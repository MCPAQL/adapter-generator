import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";

import { generateAdapterPackage, type AdapterSchemaDocument } from "@mcpaql/adapter-generator-core";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

type ToolCall = { name: string; arguments: Record<string, unknown> };

// Run the emitted server with isolated SDK doubles. Holding connect open lets us
// inspect every transport before a handshake succeeds, fails, or races shutdown.
async function adapter(scoped: boolean, options: {
  connect?: () => Promise<void>;
  list?: (args: Record<string, unknown>) => object;
  items?: object;
  shaping?: AdapterSchemaDocument["result_shaping"];
  mappings?: Record<string, string>;
} = {}) {
  const schema: AdapterSchemaDocument = {
    name: "http-fixture", type: "adapter", version: "1.0.0", description: "HTTP fixture",
    target: { transport: "http", protocol: "custom", serialization: "json", base_url: "https://example.invalid/mcp" },
    result_shaping: options.shaping,
    tenancy: scoped ? {
      header: "X-Project", noun: "project", list_operation: "list_projects", list_path: "projects",
      id_field: "id", name_field: "name", default_field: "default",
    } : undefined,
    operations: { read: [
      { name: "list_projects", maps_to: "tool:projects", description: "Projects" },
      { name: "list_items", maps_to: "tool:items", description: "Items" },
    ] },
  };
  const provenance = { operations: [{ operation_name: "list_projects", param_mappings: options.mappings }] };
  const source = generateAdapterPackage({ schema, provenance }).files.find((file) => file.path === "src/server.ts")!.content;
  const transports: Transport[] = [];
  const clients: Client[] = [];
  class Transport {
    closes = 0;
    project?: string;
    constructor(_url: URL, init: { requestInit: { headers?: Record<string, string> } }) {
      this.project = init.requestInit.headers?.["X-Project"];
      transports.push(this);
    }
    async close() { this.closes++; }
  }
  class Client {
    onclose?: () => void;
    transport!: Transport;
    constructor() { clients.push(this); }
    async connect(transport: Transport) {
      this.transport = transport;
      await options.connect?.();
    }
    async callTool(call: ToolCall) {
      if (call.name === "projects") {
        assert.equal(this.transport.project, undefined);
        return options.list!(call.arguments);
      }
      assert.equal(call.name, "items");
      return { content: [], structuredContent: options.items ?? { project: this.transport.project } };
    }
  }
  const modules: Record<string, unknown> = {
    "./schema.json": { default: schema },
    "./provenance.json": { default: provenance },
    "@modelcontextprotocol/sdk/client/index.js": { Client },
    "@modelcontextprotocol/sdk/client/streamableHttp.js": { StreamableHTTPClientTransport: Transport },
    "@modelcontextprotocol/sdk/server/index.js": { Server: class { setRequestHandler() {} async connect() {} } },
    "@modelcontextprotocol/sdk/server/stdio.js": { StdioServerTransport: class {} },
    "@modelcontextprotocol/sdk/types.js": {},
  };
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS });
  const load = new Function("require", "exports", "process", `return (async () => {
    ${js}
    return { connect: ${scoped ? "getTenantClient" : "getUpstreamClient"}, call: proxyOperation, close: closeUpstreamTransport };
  })();`);
  const runtime: {
    connect: (id?: string) => Promise<Client>;
    call: (operation: string, params: Record<string, unknown>) => Promise<any>;
    close: () => Promise<void>;
  } = await load((name: string) => modules[name], {}, { env: {}, on() {}, stdin: { on() {} } });
  return { ...runtime, transports, clients };
}

for (const scoped of [false, true]) {
  const mode = scoped ? "tenant" : "plain HTTP";
  const id = scoped ? "alpha" : undefined;

  test(`${mode} concurrent first calls share one client and transport per key`, async () => {
    const handshake = gate();
    const started = gate();
    let attempts = 0;
    const runtime = await adapter(scoped, { connect: () => {
      attempts++;
      started.release();
      return handshake.wait;
    } });
    const calls = Array.from({ length: 4 }, () => runtime.connect(id));
    await started.wait;
    assert.equal(attempts, 1);
    assert.equal(runtime.clients.length, 1);
    assert.equal(runtime.transports.length, 1);
    assert.equal(runtime.transports[0].project, id);
    handshake.release();
    const clients = await Promise.all(calls);
    for (const client of clients) assert.equal(client, runtime.clients[0]);
    assert.equal(await runtime.connect(id), clients[0]);
    if (scoped) {
      const [other, unscoped, again] = await Promise.all([runtime.connect("beta"), runtime.connect(), runtime.connect()]);
      assert.equal(other.transport.project, "beta");
      assert.equal(unscoped.transport.project, undefined);
      assert.equal(unscoped, again);
    }
    await runtime.close();
    assert.deepEqual(runtime.transports.map((t) => t.closes), scoped ? [1, 1, 1] : [1]);
  });

  test(`${mode} failed initialization closes once and the next call retries`, async () => {
    let attempts = 0;
    const runtime = await adapter(scoped, { connect: async () => {
      if (++attempts === 1) throw new Error("handshake failed");
    } });
    await Promise.all([runtime.connect(id), runtime.connect(id)].map((call) => assert.rejects(call, /handshake failed/)));
    assert.deepEqual(runtime.transports.map((t) => t.closes), [1]);
    const retry = await runtime.connect(id);
    assert.equal(retry, runtime.clients[1]);
    assert.equal(await runtime.connect(id), retry);
    assert.equal(attempts, 2);
    await runtime.close();
    assert.deepEqual(runtime.transports.map((t) => t.closes), [1, 1]);
  });

  test(`${mode} shutdown closes a pending transport and rejects late success`, async () => {
    const handshake = gate();
    const started = gate();
    const runtime = await adapter(scoped, { connect: () => {
      started.release();
      return handshake.wait;
    } });
    const pending = runtime.connect(id);
    await started.wait;
    const closing = runtime.close();
    assert.equal(runtime.transports[0].closes, 1);
    handshake.release();
    await assert.rejects(pending, /closed|shutting down/i);
    await closing;
    await assert.rejects(runtime.connect(id), /shutting down/i);
    assert.deepEqual(runtime.transports.map((t) => t.closes), [1]);
  });
}

test("a tenant connection closed during initialization cannot evict its replacement", async () => {
  const started = gate();
  const handshake = gate();
  let attempts = 0;
  const runtime = await adapter(true, { connect: async () => {
    if (++attempts !== 1) return;
    started.release();
    await handshake.wait;
    throw new Error("connection lost");
  } });
  const pending = runtime.connect("alpha");
  await started.wait;
  const first = runtime.clients[0];
  // The SDK can close the transport before its connect promise rejects.
  await first.transport.close();
  first.onclose?.();
  const next = await runtime.connect("alpha");
  assert.notEqual(first, next);
  handshake.release();
  await assert.rejects(pending, /connection lost/);
  assert.equal(await runtime.connect("alpha"), next);
  await runtime.close();
  assert.deepEqual(runtime.transports.map((t) => t.closes), [1, 1]);
});

test("tenant discovery follows three pages, maps cursors and selects a later default", async () => {
  const calls: object[] = [];
  const pages = [
    { structuredContent: { projects: [{ id: 1, name: "One" }], nextCursor: "two" } },
    { structuredContent: { projects: [{ id: 2, name: "Two" }] }, nextCursor: "three" },
    { structuredContent: { projects: [{ id: 3, name: "Three", default: true }] } },
  ];
  const runtime = await adapter(true, { mappings: { cursor: "pageToken" }, list: (args) => {
    calls.push(args);
    return pages[calls.length - 1];
  } });
  const result = await runtime.call("get_active_project", {});
  assert.deepEqual(result.data.active, { id: "3", name: "Three", source: "default" });
  assert.deepEqual(result.data.available.map((t: { id: string }) => t.id), ["1", "2", "3"]);
  const selected = await runtime.call("list_items", { project_id: "two" });
  assert.equal(selected.data.structured_content.project, "2");
  assert.deepEqual(calls, [{}, { pageToken: "two" }, { pageToken: "three" }]);
  await runtime.close();
  assert.deepEqual(runtime.transports.map((t) => t.closes), [1, 1]);
});

test("escaped tenant metadata counts toward the budget and survives READ shaping", async (t) => {
  const budget = 1150;
  const name = '"'.repeat(75);
  const runtime = await adapter(true, {
    list: () => ({ structuredContent: { projects: [{ id: "alpha", name }] } }),
    items: { id: 42, payload: "x".repeat(800) },
    shaping: {
      max_result_chars: budget,
      handles: [{
        operations: ["list_items"], id_path: "id", keep_paths: ["id"],
        continuation: { operation: "list_items", params: { id: "${handle}" } },
      }],
    },
  });
  t.after(runtime.close);
  const chars = (payload: unknown) => JSON.stringify({ content: [{ type: "text", text: JSON.stringify(payload) }] }).length;
  const full = await runtime.call("list_items", { _full_result: true });
  assert.ok(chars({ success: true, data: full.data }) < budget);
  assert.ok(chars(full) > budget);
  const result = await runtime.call("list_items", {});
  assert.ok(chars(result) <= budget);
  assert.deepEqual(result._meta.project, { id: "alpha", name, source: "only" });
  assert.equal(result.data.continuation.params.id, 42);
  assert.match(result._meta.shaped.full_result, /_full_result/);
});

test("tenant discovery detects cursor cycles without caching a partial list", async () => {
  const calls: object[] = [];
  const runtime = await adapter(true, { list: (args) => {
    calls.push(args);
    const nextCursor = ["a", "b", "a", undefined][calls.length - 1];
    return { structuredContent: { projects: [{ id: calls.length }], nextCursor } };
  } });
  const failure = await runtime.call("list_items", {});
  assert.equal(failure.error.code, "TENANCY_PAGINATION_ERROR");
  assert.deepEqual(calls, [{}, { cursor: "a" }, { cursor: "b" }]);
  const retry = await runtime.call("list_items", {});
  assert.equal(retry.data.structured_content.project, "4");
  assert.deepEqual(calls[3], {});
  await runtime.close();
});

test("concurrent scoped calls share discovery and a failed refresh preserves the complete list", async () => {
  const calls: object[] = [];
  const runtime = await adapter(true, { list: (args) => {
    calls.push(args);
    if (calls.length === 1) return { structuredContent: { projects: [{ id: "original" }] } };
    if (calls.length === 2) return { structuredContent: { projects: [{ id: "partial" }], next_cursor: "more" } };
    return { isError: true, content: [] };
  } });
  const results = await Promise.all(Array.from({ length: 4 }, () => runtime.call("list_items", {})));
  for (const result of results) assert.equal(result.data.structured_content.project, "original");
  assert.deepEqual(calls, [{}]);
  assert.deepEqual(runtime.transports.map((t) => t.project), [undefined, "original"]);
  const refresh = await runtime.call("get_active_project", {});
  assert.equal(refresh.error.code, "UPSTREAM_TOOL_ERROR");
  const selected = await runtime.call("list_items", { project_id: "original" });
  assert.equal(selected.data.structured_content.project, "original");
  assert.deepEqual(calls, [{}, {}, { cursor: "more" }]);
  await runtime.close();
  assert.deepEqual(runtime.transports.map((t) => t.closes), [1, 1]);
});

test("tenant discovery bounds an upstream that always returns a new cursor", async () => {
  let pages = 0;
  const runtime = await adapter(true, { list: () => {
    assert.ok(++pages <= 100, "page limit exceeded");
    return { structuredContent: { projects: null, nextCursor: String(pages) } };
  } });
  const failure = await runtime.call("get_active_project", {});
  assert.equal(failure.error.code, "TENANCY_PAGINATION_ERROR");
  assert.equal(pages, 100);
  await runtime.close();
});
