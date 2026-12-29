import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { generateAdapterPackage, type AdapterSchemaDocument } from "@mcpaql/adapter-generator-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Loaded only in the adapter child. Observe both execution paths without making an
// HTTP request or invoking osascript, including on the correctly routed control call.
const executionSpies = `
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";

Client.prototype.connect = async () => { appendFileSync("calls", "connect "); };
Client.prototype.callTool = async () => {
  appendFileSync("calls", "http");
  return { content: [] };
};
childProcess.execFile = (_file, _args, _options, callback) => {
  appendFileSync("calls", "native-applescript");
  callback(null, { stdout: "true" });
};
syncBuiltinESMExports();
`;

for (const transport of ["http", "native-applescript"] as const) {
  test(`${transport} rejects a wrong endpoint before executing the operation`, async (t) => {
    const native = transport === "native-applescript";
    const schema: AdapterSchemaDocument = {
      name: "endpoint-fixture",
      type: "adapter",
      version: "1.0.0",
      description: "Endpoint fixture",
      target: {
        transport,
        protocol: "custom",
        serialization: "json",
        base_url: native ? "native-applescript://Fixture" : "https://example.invalid/mcp",
        application: native ? "Fixture" : undefined,
      },
      operations: {
        read: [{
          name: "list_items",
          maps_to: native ? "native-applescript:command:listItems" : "tool:list_items",
          description: "List items",
        }],
        update: [{
          name: "edit_item",
          maps_to: native ? "native-applescript:command:editItem" : "tool:edit_item",
          description: "Edit item",
        }],
      },
    };
    const dir = await mkdtemp(path.join(tmpdir(), "mcpaql-endpoint-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const file of generateAdapterPackage({ schema }).files) {
      const target = path.join(dir, file.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.content);
    }
    await symlink(path.resolve(import.meta.dirname, "../node_modules"), path.join(dir, "node_modules"), "dir");
    await writeFile(path.join(dir, "spies.mjs"), executionSpies);
    const calls = path.join(dir, "calls");
    await writeFile(calls, "");
    const client = new Client({ name: "endpoint-test", version: "1.0.0" });
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "--import", "./spies.mjs", "src/server.ts"],
      cwd: dir,
    }));
    const edit = async (name: string) => {
      const result = await client.callTool({ name, arguments: { operation: "edit_item" } });
      return JSON.parse((result.content as Array<{ text: string }>)[0].text);
    };

    assert.deepEqual(await edit("mcp_aql_read"), {
      success: false,
      error: {
        code: "VALIDATION_ENDPOINT_MISMATCH",
        message: "Operation 'edit_item' must be called via mcp_aql_update, not mcp_aql_read",
        details: { operation: "edit_item", expected_endpoint: "UPDATE", actual_endpoint: "READ" },
      },
    });
    assert.equal(await readFile(calls, "utf8"), "");
    assert.equal((await edit("mcp_aql_update")).success, true);
    assert.equal(await readFile(calls, "utf8"), native ? "native-applescript" : "connect http");
  });
}
