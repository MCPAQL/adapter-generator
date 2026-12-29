/**
 * Tests for template overrides in native-applescript adapter generation
 * (port of the template-overrides feature into adapter-generator-core,
 * hardened per mcpaql-adapter#32 / adapter-generator#42).
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import {
  generateAdapterPackage,
  type AdapterSchemaDocument,
  type TemplateOverridesDocument,
} from "../packages/adapter-generator-core/src/index.js";

function nativeSchema(): AdapterSchemaDocument {
  return {
    name: "mail-test",
    version: "0.1.0",
    description: "Generated MCP-AQL adapter for Mail test",
    target: {
      base_url: "native-applescript://Mail",
      transport: "native-applescript",
      protocol: "mcp-aql",
      serialization: "json",
      application: "Mail",
    },
    operations: {
      read: [
        {
          name: "list_messages",
          maps_to: "native-applescript:command:listMessages",
          description: "List messages",
          params: { account_name: { type: "text", required: true } },
        },
      ],
    },
  } as unknown as AdapterSchemaDocument;
}

function templatesDoc(): TemplateOverridesDocument {
  return {
    schema_version: "1.0.0-draft",
    templates: {
      list_messages: {
        language: "JavaScript",
        script: "const a = {{account_name}}; const c = {{cursor}};",
        params: {
          account_name: { type: "text" },
          cursor: { type: "integer", default: 0 },
        },
      },
      recent_messages: {
        language: "JavaScript",
        script: "const d = {{days}};",
        params: { days: { type: "integer" } },
        endpoint: "READ",
        description: "Recent messages",
      },
    },
  };
}

function fileContent(pkg: ReturnType<typeof generateAdapterPackage>, path: string): string {
  const file = pkg.files.find((f) => f.path === path);
  assert.ok(file, `expected generated file ${path}`);
  return file!.content;
}

test("templates.json is emitted and matches the input templates", () => {
  const pkg = generateAdapterPackage({ schema: nativeSchema(), templates: templatesDoc() });
  const emitted = JSON.parse(fileContent(pkg, "src/templates.json"));
  assert.deepEqual(Object.keys(emitted).sort(), ["list_messages", "recent_messages"]);
  assert.equal(emitted.list_messages.params.cursor.default, 0);
});

test("template params are merged into matching schema operations for introspection", () => {
  const pkg = generateAdapterPackage({ schema: nativeSchema(), templates: templatesDoc() });
  const schema = JSON.parse(fileContent(pkg, "src/schema.json"));
  const op = schema.operations.read.find((o: { name: string }) => o.name === "list_messages");
  assert.deepEqual(op.params.cursor, { type: "integer", required: false, default: 0 });
  assert.deepEqual(op.params.account_name, { type: "text", required: true });
});

test("template-only operations are injected under their declared endpoint", () => {
  const pkg = generateAdapterPackage({ schema: nativeSchema(), templates: templatesDoc() });
  const schema = JSON.parse(fileContent(pkg, "src/schema.json"));
  const op = schema.operations.read.find((o: { name: string }) => o.name === "recent_messages");
  assert.ok(op, "recent_messages must be injected");
  assert.equal(op.maps_to, "native-applescript:template:recent_messages");
  assert.deepEqual(op.params.days, { type: "integer", required: true });
});

test("emitted server carries the hardened template runtime", () => {
  const pkg = generateAdapterPackage({ schema: nativeSchema(), templates: templatesDoc() });
  const server = fileContent(pkg, "src/server.ts");
  for (const marker of [
    'import rawTemplates from "./templates.json"',
    "VALIDATION_MISSING_PARAM",
    "VALIDATION_INVALID_PARAM_TYPE",
    "VALIDATION_UNRESOLVED_PARAM",
    "TRANSPORT_NATIVE_TIMEOUT",
    "MCPAQL_NATIVE_TIMEOUT_MS",
    "stderr was empty",
    "nativeErrorResult",
  ]) {
    assert.ok(server.includes(marker), `emitted server missing: ${marker}`);
  }
  // The unresolved-placeholder regex must survive template-literal escaping.
  assert.ok(server.includes("result.matchAll(/\\{\\{(\\w+)\\}\\}/g)"), "unresolved-param regex must be intact");
});

const dollarPatterns = ["$&", "$$", "$`", "$'", "price $$100 $& $' $`"];

test("interpolateTemplate preserves literal dollar patterns at every occurrence", () => {
  const pkg = generateAdapterPackage({ schema: nativeSchema(), templates: templatesDoc() });
  const server = fileContent(pkg, "src/server.ts");
  const helpers = server.match(/^(?:function (?:sanitizeForJxa|interpolateTemplate)|class NativeExecutionError)\b[\s\S]*?^}/gm);
  assert.ok(helpers);
  const js = ts.transpile(helpers.join("\n"), { target: ts.ScriptTarget.ES2022 });
  const interpolate = new Function(`${js}\nreturn interpolateTemplate;`)();
  const entry = { script: "[{{value}},{{value}}]", params: { value: { type: "text" } } };
  for (const text of dollarPatterns) {
    for (const value of [text, JSON.stringify({ text }), { text }, [text]]) {
      const script = interpolate("echo", entry, { value });
      assert.equal(script, JSON.stringify([value, value]));
    }
  }
});

test("generated native adapter round-trips dollar patterns in text and JSON through JXA", async (t) => {
  const templates = templatesDoc();
  templates.templates.list_messages = {
    language: "JavaScript",
    script: "JSON.stringify([{{text}}, {{json}}, JSON.parse({{json}})])",
    params: { text: { type: "text" }, json: { type: "text" } },
  };
  const dir = await mkdtemp(path.join(tmpdir(), "mcpaql-jxa-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of generateAdapterPackage({ schema: nativeSchema(), templates }).files) {
    const target = path.join(dir, file.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.content);
  }
  await symlink(path.resolve(import.meta.dirname, "../node_modules"), path.join(dir, "node_modules"), "dir");
  // Execute the actual script passed to osascript, including parsing it, on any platform.
  await writeFile(path.join(dir, "jxa.mjs"), `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { runInNewContext } from "node:vm";
    childProcess.execFile = (_file, args, _options, callback) => {
      callback(null, { stdout: runInNewContext(args.at(-1)) });
    };
    syncBuiltinESMExports();
  `);
  const client = new Client({ name: "jxa-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "--import", "./jxa.mjs", "src/server.ts"],
    cwd: dir,
  }));
  for (const text of dollarPatterns) {
    const payload = { messages: [{ text }] };
    const json = JSON.stringify(payload);
    const result = await client.callTool({
      name: "mcp_aql_read",
      arguments: { operation: "list_messages", params: { text, json } },
    });
    const response = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    assert.deepEqual(response, { success: true, data: [text, json, payload] }, text);
  }
});

test("without templates the emitted server is template-free and errors stay hardened", () => {
  const pkg = generateAdapterPackage({ schema: nativeSchema() });
  const server = fileContent(pkg, "src/server.ts");
  assert.ok(!server.includes("rawTemplates"), "no templates import without templates");
  assert.ok(!pkg.files.some((f) => f.path === "src/templates.json"));
  assert.ok(server.includes("stderr was empty"), "error surfacing is unconditional");
  assert.ok(server.includes("TRANSPORT_NATIVE_TIMEOUT"));
});

test("template-only operation without endpoint is refused", () => {
  const doc = templatesDoc();
  delete (doc.templates.recent_messages as { endpoint?: string }).endpoint;
  assert.throws(
    () => generateAdapterPackage({ schema: nativeSchema(), templates: doc }),
    /requires a valid CRUDE endpoint/,
  );
});

test("templates on a non-native transport are refused", () => {
  const schema = nativeSchema();
  (schema.target as { transport: string }).transport = "http";
  assert.throws(
    () => generateAdapterPackage({ schema, templates: templatesDoc() }),
    /only supported for native-applescript/,
  );
});

test("invalid template param type is refused at generation time", () => {
  const doc = templatesDoc();
  (doc.templates.list_messages.params!.cursor as { type: string }).type = "banana";
  assert.throws(
    () => generateAdapterPackage({ schema: nativeSchema(), templates: doc }),
    /invalid type 'banana'/,
  );
});

test("emitted dispatch resolves templates by own property only", () => {
  const pkg = generateAdapterPackage({ schema: nativeSchema(), templates: templatesDoc() });
  const server = fileContent(pkg, "src/server.ts");
  assert.ok(
    server.includes("Object.prototype.hasOwnProperty.call(templates, operationName)"),
    "an operation named 'constructor' must not resolve to an inherited function",
  );
});

test("a default that does not match the declared type is refused at generation time", () => {
  const doc = templatesDoc();
  (doc.templates.list_messages.params!.cursor as { default: unknown }).default = "zero";
  assert.throws(
    () => generateAdapterPackage({ schema: nativeSchema(), templates: doc }),
    /default "zero" does not match/,
  );
  (doc.templates.list_messages.params!.cursor as { default: unknown }).default = null;
  assert.throws(
    () => generateAdapterPackage({ schema: nativeSchema(), templates: doc }),
    /does not match/,
  );
});
