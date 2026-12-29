import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import type { AdapterSchemaDocument, AdapterSchemaOperation } from "@mcpaql/adapter-generator-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { generateAdapterPackage } from "../src/generator.js";

function operation(name: string, danger_level?: AdapterSchemaOperation["danger_level"], requires_confirmation?: boolean) {
  return { name, maps_to: `tool:${name}`, description: name, danger_level, requires_confirmation };
}

async function connect(
  t: TestContext,
  transport: AdapterSchemaDocument["target"]["transport"],
  operations: AdapterSchemaDocument["operations"],
) {
  const dir = await mkdtemp(path.join(tmpdir(), "mcpaql-safety-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const schema: AdapterSchemaDocument = {
    name: "safety-fixture",
    type: "adapter",
    version: "1.0.0",
    description: "Operation safety fixture",
    target: {
      transport,
      protocol: "custom",
      serialization: "json",
      base_url: "https://example.invalid/mcp",
      stdio: transport === "stdio" ? { command: "unused" } : undefined,
      application: transport === "native-applescript" ? "Fixture" : undefined,
    },
    operations,
  };
  // Bypass discovery so omitted and explicit false flags reach the generated server unchanged.
  const schemaPath = path.join(dir, "input.json");
  await writeFile(schemaPath, JSON.stringify(schema));
  await generateAdapterPackage({ schemaPath, outDir: dir });
  await symlink(path.resolve(import.meta.dirname, "../node_modules"), path.join(dir, "node_modules"), "dir");
  const client = new Client({ name: "safety-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/server.ts"],
    cwd: dir,
  }));

  const { tools } = await client.listTools();
  const annotations = (endpoint: string) => tools.find((tool) => tool.name === `mcp_aql_${endpoint}`)?.annotations;
  const details = async (name: string) => {
    const result = await client.callTool({
      name: "mcp_aql_read",
      arguments: { operation: "introspect", params: { query: "operations", name } },
    });
    const response = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    assert.equal(response.success, true, name);
    return response.data.operation;
  };
  return { annotations, details };
}

for (const transport of ["http", "stdio", "native-applescript"] as const) {
  test(`${transport} reports risk per operation and advertises the highest risk on each tool`, async (t) => {
    const { annotations, details } = await connect(t, transport, {
      read: [operation("get_chat", "safe")],
      update: [operation("rename_chat", "reversible"), operation("set_chat_visibility", "dangerous")],
      create: [operation("replace_omitted", "destructive"), operation("replace_false", "destructive", false)],
      delete: [operation("delete_chat")],
      execute: [operation("run_job")],
    });

    for (const [name, level] of [
      ["set_chat_visibility", "dangerous"],
      ["replace_omitted", "destructive"],
      ["replace_false", "destructive"],
    ]) {
      const op = await details(name);
      assert.equal(op.danger_level, level, name);
      assert.equal(op.requires_confirmation, true, name);
      assert.deepEqual(op.permissions, { readOnly: false, destructive: true }, name);
    }
    const rename = await details("rename_chat");
    assert.equal(rename.danger_level, "reversible");
    assert.equal(rename.requires_confirmation, false);
    assert.deepEqual(rename.permissions, { readOnly: false, destructive: false });

    for (const name of ["delete_chat", "run_job"]) {
      const op = await details(name);
      assert.equal(Object.hasOwn(op, "danger_level"), false);
      assert.equal(op.requires_confirmation, false);
      assert.deepEqual(op.permissions, { readOnly: false, destructive: true });
    }
    for (const endpoint of ["update", "create", "delete", "execute"]) {
      assert.deepEqual(annotations(endpoint), { readOnlyHint: false, destructiveHint: true }, endpoint);
    }
    assert.deepEqual(annotations("read"), { readOnlyHint: true, destructiveHint: false });
    for (const name of ["get_chat", "introspect"]) {
      const op = await details(name);
      assert.equal(op.requires_confirmation, false);
      assert.deepEqual(op.permissions, { readOnly: true, destructive: false });
    }
  });

  test(`${transport} keeps safe UPDATEs non-destructive even with explicit confirmation`, async (t) => {
    const { annotations, details } = await connect(t, transport, {
      read: [operation("get_chat", "safe")],
      update: [operation("edit_chat", "safe", false), operation("notify_members", "safe", true)],
    });
    assert.deepEqual(annotations("update"), { readOnlyHint: false, destructiveHint: false });
    for (const name of ["edit_chat", "notify_members"]) {
      const op = await details(name);
      assert.equal(op.danger_level, "safe");
      assert.equal(op.requires_confirmation, name === "notify_members");
      assert.deepEqual(op.permissions, { readOnly: false, destructive: false });
    }
  });
}
