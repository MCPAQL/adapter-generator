// Minimal stdio MCP upstream for generated-adapter tests. It keeps per-process
// state so tests can tell a reused child from a fresh one.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

let calls = 0;
const server = new McpServer({ name: "stdio-fixture", version: "1.0.0" });

server.registerTool("echo", { inputSchema: { message: z.string() } }, async ({ message }) => ({
  content: [{ type: "text", text: message }],
  structuredContent: { message },
}));

server.registerTool("count", {}, async () => {
  calls += 1;
  return { content: [{ type: "text", text: String(calls) }], structuredContent: { calls, pid: process.pid } };
});

server.registerTool("env_keys", {}, async () => ({
  content: [{ type: "text", text: "env" }],
  structuredContent: {
    keys: Object.keys(process.env).sort(),
    secret: process.env.FIXTURE_SECRET ?? null,
  },
}));

let aborted = 0;

// Sleeps ms, optionally sending a progress notification every progress_every_ms.
server.registerTool(
  "slow",
  { inputSchema: { ms: z.number(), progress_every_ms: z.number().optional() } },
  async ({ ms, progress_every_ms }, extra) => {
    const token = extra._meta?.progressToken;
    const started = Date.now();
    let step = 0;
    while (Date.now() - started < ms) {
      if (extra.signal.aborted) {
        aborted += 1;
        throw new Error("aborted");
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(progress_every_ms ?? 25, 25)));
      if (progress_every_ms && token !== undefined && Date.now() - started >= (step + 1) * progress_every_ms) {
        step += 1;
        await extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: step, message: `step ${step}` } });
      }
    }
    return { content: [{ type: "text", text: "done" }], structuredContent: { steps: step } };
  },
);

server.registerTool("aborted_count", {}, async () => ({
  content: [{ type: "text", text: String(aborted) }],
  structuredContent: { aborted },
}));

// Returns an Evidence-shaped record of about `size` characters, the same data as text and
// structuredContent, plus the argument names it received.
server.registerTool(
  "big",
  // _full_result is declared so the test can see if the adapter ever forwards it.
  { inputSchema: { size: z.number(), id: z.unknown().optional(), fill: z.string().optional(), _full_result: z.boolean().optional() } },
  async (args) => {
    const record = {
      evidence_id: Object.hasOwn(args, "id") ? args.id : "ev_fixture",
      limitations: ["fixture"],
      normalized_result: { coverage: { status: "complete" }, payload: (args.fill ?? "x").repeat(args.size) },
      received: Object.keys(args).sort(),
    };
    return { content: [{ type: "text", text: JSON.stringify(record) }], structuredContent: record };
  },
);

server.registerTool("plain", {}, async () => ({ content: [{ type: "text", text: "text only" }] }));

server.registerTool("view", { inputSchema: { source: z.object({ evidence_id: z.string() }) } }, async ({ source }) => ({
  content: [{ type: "text", text: source.evidence_id }],
  structuredContent: { viewed: source.evidence_id },
}));

server.registerTool("view_number", { inputSchema: { id: z.number(), label: z.string() } }, async ({ id, label }) => ({
  content: [],
  structuredContent: { viewed: id, label },
}));

server.registerTool("increment", {}, async () => {
  const structuredContent = { calls: ++calls, updated: true };
  return {
    content: [
      { type: "text", text: JSON.stringify(structuredContent) },
      { type: "text", text: JSON.stringify({ updated: true, calls }, null, 2) },
      { type: "text", text: "Saved." },
    ],
    structuredContent,
  };
});

server.registerTool("crash", {}, async () => {
  setImmediate(() => process.exit(3));
  return new Promise(() => {});
});

// Optional slow start, for tests that stop the adapter while the child is still starting.
// The pid file lets them check the child is reaped; EPIPE is ignored so only the adapter's
// cleanup, not a failed write, can end the child.
if (process.env.FIXTURE_PID_FILE) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(process.env.FIXTURE_PID_FILE, String(process.pid));
}
if (process.env.FIXTURE_START_DELAY_MS) {
  process.stdout.on("error", () => {});
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.FIXTURE_START_DELAY_MS)));
}

await server.connect(new StdioServerTransport());
