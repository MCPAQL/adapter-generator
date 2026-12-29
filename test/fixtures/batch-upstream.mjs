import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "batch-upstream", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  appendFileSync("calls", params.name + "\n");
  return { content: [], structuredContent: params.arguments };
});

if (process.argv[2] === "stdio") {
  await server.connect(new StdioServerTransport());
} else {
  // Preloaded in the HTTP adapter process. Route the SDK's requests in memory without opening a port.
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
  await server.connect(transport);
  globalThis.fetch = (input, init) => transport.handleRequest(new Request(input, init));
}
