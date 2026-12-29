# MCP-AQL Adapter Generator

CLI and reusable generation logic for MCP-AQL adapter packages.

## Packages

- `@mcpaql/adapter-generator` provides the Node.js CLI commands:
  - `mcpaql-schema-build --input <discovery-bundle.json> --out <directory> [--overrides <overrides.json>] [--allowed-env-vars <list>]`
  - `mcpaql-generate-adapter --input <adapter-schema.json> --out <package-directory> [--provenance <adapter-provenance.json>] [--allowed-env-vars <list>]`
- `@mcpaql/adapter-generator-core` provides the browser/Worker-safe core logic used by the CLI.

Generated adapters require Node.js 20.10.0 or newer for JSON import attributes.

## Core API

Worker consumers should import the core package directly:

```ts
import {
  buildSchemaFromDiscoveryBundle,
  generateAdapterPackage,
} from "@mcpaql/adapter-generator-core";
```

`buildSchemaFromDiscoveryBundle({ bundle, overrides, generatedAt, allowedEnvVars })` accepts an in-memory discovery bundle and optional overrides, then returns the same `SchemaBuildOutput` shape written by the CLI.

`generateAdapterPackage({ schema, provenance, generatedAt, allowedEnvVars })` accepts an in-memory adapter schema and optional provenance object, then returns:

```ts
{
  packageName: string;
  envVars: string[];
  files: Array<{ path: string; content: string }>;
}
```

The core package does not import Node-only APIs such as `fs`, `path`, or `child_process`. The root CLI package is responsible for reading inputs from disk and writing returned file payloads to the output directory.

## Nested parameter schemas

The builder matches each normalized parameter to its original name in `raw_capture.tools[].inputSchema`. For a nullable array, for example, the adapter parameter has `type: "array"`. Its `required` flag still describes whether the caller must supply the key.

The adapter schema only allows flat parameter definitions. Pass `--provenance <build-dir>/adapter-provenance.json` when generating the package, or use `generateAdapterPackage({ schema: output.schema, provenance: output.metadata })` in the core API. Named introspection then returns the operation's JSON Schema in `data.operation.params_schema`, including nullability, nested object constraints and array items. Array parameters also expose `items` in the existing `parameters` list. Older bundles and packages generated without provenance keep the flat definitions.

Named introspection preserves `additionalProperties: false` on the parameter object and includes any enabled adapter controls, such as the tenant selector. If a root constraint such as `dependencies`, `oneOf` or a schema-valued `additionalProperties` cannot be preserved under the adapter's parameter names, the builder omits the whole fragment and reports `PARAMS_SCHEMA_OMITTED`.

The builder resolves local JSON Pointers within each tool. It omits the fragment for external, unresolved, cyclic, dynamic or recursive references, nested identifiers or anchors, and unsupported schema keywords. Known annotations and `x-*` extensions are safe to include. The builder only checks definitions reached by a reference.

Nesting beyond 32 levels and more than 4,096 schema nodes in one operation also trigger omission. The generated adapter continues forwarding calls to the upstream for validation.

## Reviewing upstream environment access

Before running an unfamiliar adapter, review `target.base_url` or the stdio command and the `env_vars` list printed by both CLIs. The schema builder also records these names in `schema-build-report.json` and `adapter-provenance.json`. The generator checks the current schema even when you supply older provenance.

The list covers exact `${env:NAME}` references in HTTP headers and stdio `env` values, plus `auth.token_env`, `tenancy.default_env` and stdio `env_passthrough`. A string like `prefix-${env:NAME}` stays literal. The generator never resolves the references. The generated adapter reads them at connection or spawn time and rejects new names until you regenerate it.

For untrusted inputs, set an operator allowlist on both steps. Include every upstream variable, including the bearer token if configured.

```sh
mcpaql-schema-build --input bundle.json --out schema --allowed-env-vars 'API_TOKEN,PROJECT_*'
mcpaql-generate-adapter --input schema/adapter-schema.json --out adapter --allowed-env-vars 'API_TOKEN,PROJECT_*'
```

Both core functions accept the equivalent `allowedEnvVars: ["API_TOKEN", "PROJECT_*"]`. A schema can further restrict access with `auth.allowed_env_vars`, copied from `source.auth.allowed_env_vars` during schema build. Use `"type": "none"` for an allowlist without bearer auth. Names and prefixes are case-sensitive. Only a trailing `*` after a nonempty prefix is supported. An empty list (`--allowed-env-vars ''`) forbids all schema-selected reads.

Without an operator list, ordinary variable names remain available. Common credentials such as `AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN` and `OPENAI_API_KEY` require an exact operator entry, even if the schema or a prefix permits them. This safeguard covers a limited set of names. Use an explicit list for other secrets and review any executable or template before running it.

## Tenant-scoped upstreams

Some MCP servers pick the tenant (project, workspace, team) from a request header that is fixed when the server is configured. The model cannot see which tenant it is in or change it. Declare `tenancy` in the overrides file and the generated adapter handles tenants at runtime instead:

```json
{
  "tenancy": {
    "header": "X-Project-Id",
    "noun": "project",
    "list_operation": "list_projects",
    "list_path": "data",
    "id_field": "project_id",
    "name_field": "name",
    "default_field": "default",
    "default_env": "CHIEF_PROJECT",
    "unscoped_operations": ["create_project", "update_project", "list_project_members", "create_project_invitation", "delete_project_invitation"]
  }
}
```

The generated adapter then:

- adds `get_active_<noun>` (READ), which returns the active tenant, how it was chosen, and every tenant the credential can reach
- adds `set_active_<noun>` (UPDATE), which switches the active tenant for the session by id or case-insensitive name
- adds an optional `<noun>_id` parameter (id or name) to every scoped operation, for one call against another tenant
- reports the tenant each scoped call ran against in `_meta.<noun>`
- sends `list_operation` and `unscoped_operations` without the tenant header
- picks the starting tenant from `default_env` if set, otherwise the tenant flagged by `default_field`, otherwise the only tenant
- drops any captured static tenant header and keeps one upstream connection per tenant

Tenant discovery starts with `{}` and passes each `nextCursor` to the next request as `cursor`, using the list operation's parameter mappings. It reads `nextCursor` from the structured content or the tool result and also accepts `next_cursor` in structured content. An invalid or repeated cursor, or a continuation after 100 pages, returns `TENANCY_PAGINATION_ERROR`. Only a complete list replaces the cached tenants.

Schema build fails if the upstream is not HTTP, `list_operation` is not a READ operation or has required parameters, an operation that declares `<noun>_id` is not listed as unscoped, an unscoped operation is unknown, `noun` is not lowercase snake_case, or a generated operation name collides with an existing one. See `examples/generated/chief-mcp-projects` for a worked example.

## Result shaping

HTTP and stdio adapters can shape successful upstream results. Enable it in the schema overrides for READ operations whose upstream retains the result and supports a follow-up call.

```json
{
  "result_shaping": {
    "max_result_chars": 32000,
    "drop_duplicate_text": true,
    "handles": [{
      "operations": ["analyze"],
      "id_path": "evidence_id",
      "keep_paths": ["evidence_id", "limitations"],
      "continuation": { "operation": "view", "params": { "id": "${handle}" } }
    }]
  }
}
```

A whole `${handle}` value preserves the ID's JSON type, including inside nested objects and arrays. Embedded tokens such as `item/${handle}` produce text. Use strings for integer IDs beyond JavaScript's safe integer range. Missing, null and empty-string IDs cannot form a continuation.

The adapter removes text blocks that parse to the same JSON as the structured result when `drop_duplicate_text` is on. It lists omissions in `_meta.shaped` and includes a `full_result` hint only for a READ summary that omits unique data. The `original_chars` and `returned_chars` diagnostics describe the serialized `data` field.

**One budget covers the entire response.** The adapter measures `JSON.stringify(callToolResult).length` in UTF-16 units, including escaped text, metadata, the MCP content wrapper and batch framing. The transport adds JSON-RPC framing separately. `MCPAQL_RESULT_BUDGET_CHARS` overrides `max_result_chars`. Zero disables the budget and leaves duplicate removal independent.

- A single READ with a handle rule uses a summary and continuation if the response exceeds the budget. A missing or unusable handle preserves the full data and reports `_meta.shaped.budget_exceeded`. Operations without a rule keep their data.
- A READ batch shares the budget across all entries. The adapter summarizes oversized entries first, then chooses the largest remaining savings until the response fits. It preserves order and keeps smaller results intact when possible.
- If a READ summary or completed READ batch still cannot fit, the adapter returns `RESULT_BUDGET_EXCEEDED`. Use a smaller batch or raise the budget. A budget smaller than the minimum error envelope cannot be honored.
- Set `params._full_result: true` to bypass shaping for one operation. The adapter strips this flag before calling upstream. Explicit full results, failures, approval and pending-operation records, and non-READ responses are preserved even when they put the response over budget.

## Publishable packages

Generated adapters are private workspace packages by default. Pass `--package <package-config.json>` to `generate-cli` (or `packageConfig` to `generateAdapterPackage`) to emit one that can be published to npm and run with `npx`:

```json
{
  "name": "@mcpaql/chief-mcp",
  "version": "0.1.0",
  "license": "AGPL-3.0-only",
  "repository": { "url": "git+https://github.com/MCPAQL/examples.git", "directory": "generated/chief-mcp/adapter" }
}
```

The package then gets a `bin` entry (named after the unscoped package name unless `bin` is set), `files: ["dist", "README.md"]`, public `publishConfig`, a `prepublishOnly` build, and a shebang on `src/server.ts`. `version` defaults to the schema version. The generated README gains an Install section with the MCP client config and a `claude mcp add` line, listing the env vars the adapter reads.
