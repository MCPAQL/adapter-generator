import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { AdapterSchemaDocument } from "@mcpaql/adapter-generator-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { generateAdapterPackage } from "../src/generator.js";

const upstream = path.join(import.meta.dirname, "fixtures/batch-upstream.mjs");
const guarded = [
  { name: "destructive_omitted", danger_level: "destructive", reason: "is destructive" },
  { name: "destructive_false", danger_level: "destructive", requires_confirmation: false, reason: "is destructive" },
  { name: "dangerous_op", danger_level: "dangerous", reason: "is dangerous" },
  { name: "confirmation_only", danger_level: "safe", requires_confirmation: true, reason: "requires confirmation" },
] as const;

for (const transport of ["http", "stdio"] as const) {
  test(`${transport} batches enforce separate calls for supplied schemas`, async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "mcpaql-batch-approval-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const schema: AdapterSchemaDocument = {
      name: "batch-approval",
      type: "adapter",
      version: "1.0.0",
      description: "Batch approval fixture",
      target: {
        transport,
        protocol: "custom",
        serialization: "json",
        base_url: transport === "http" ? "https://example.invalid/mcp" : "stdio://batch-upstream",
        stdio: transport === "stdio" ? { command: process.execPath, args: [upstream, "stdio"] } : undefined,
      },
      operations: {
        read: [],
        update: [
          { name: "safe_before", maps_to: "tool:safe_before", description: "Before", danger_level: "safe" },
          ...guarded.map(({ reason, ...op }) => ({ ...op, maps_to: `tool:${op.name}`, description: op.name })),
          { name: "safe_after", maps_to: "tool:safe_after", description: "After", danger_level: "safe" },
        ],
      },
    };

    // Supply JSON directly so the discovery builder cannot infer requires_confirmation.
    const schemaPath = path.join(dir, "input.json");
    await writeFile(schemaPath, JSON.stringify(schema));
    await generateAdapterPackage({ schemaPath, outDir: dir });
    await symlink(path.resolve(import.meta.dirname, "../node_modules"), path.join(dir, "node_modules"), "dir");
    const client = new Client({ name: "batch-approval-test", version: "1.0.0" });
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", ...(transport === "http" ? ["--import", upstream] : []), "src/server.ts"],
      cwd: dir,
    }));
    const update = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "mcp_aql_update", arguments: args });
      return JSON.parse((result.content as Array<{ text: string }>)[0].text);
    };

    const calls = path.join(dir, "calls");
    const before = { operation: "safe_before", params: { id: 1 } };
    const after = { operation: "safe_after", params: { id: 3 } };
    await t.test("safe operations run in order", async () => {
      const batch = await update({ operations: [before, after] });
      assert.deepEqual(batch.summary, { total: 2, succeeded: 2, failed: 0 });
      assert.equal(await readFile(calls, "utf8"), "safe_before\nsafe_after\n");
    });

    for (const { name, reason } of guarded) {
      await t.test(name, async () => {
        await writeFile(calls, "");
        const guardedCall = { operation: name, params: { id: 2 } };
        const batch = await update({ operations: [before, guardedCall, after] });

        assert.equal(await readFile(calls, "utf8"), "safe_before\n");
        assert.deepEqual(batch, {
          success: true,
          data: null,
          results: [{
            index: 0,
            operation: "safe_before",
            result: {
              success: true,
              data: { source_tool: "safe_before", content: [], structured_content: { id: 1 }, is_error: false },
            },
          }],
          halted_at: {
            index: 1,
            operation: name,
            result: {
              success: false,
              error: {
                code: "VALIDATION_SINGLE_CALL_REQUIRED",
                message: `Operation '${name}' ${reason}, so it must be called on its own, not in a batch.`,
              },
            },
          },
          pending_operations: [{ index: 2, ...after }],
          summary: { total: 3, succeeded: 1, failed: 0, halted: 1, pending: 1 },
        });

        assert.equal((await update(guardedCall)).success, true);
        assert.equal(await readFile(calls, "utf8"), `safe_before\n${name}\n`);
      });
    }
  });
}
