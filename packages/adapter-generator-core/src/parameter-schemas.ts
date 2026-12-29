import type { AdapterSchemaOperation, DiscoveryOperation, DiscoveryParam, SchemaBuildOutput } from "./types.js";

type Schema = Record<string, unknown>;
type ParamsSchema = SchemaBuildOutput["metadata"]["operations"][number]["params_schema"];
type AdapterParam = NonNullable<AdapterSchemaOperation["params"]>[string];

const JSON_TYPES = new Set(["object", "array", "string", "integer", "number", "boolean", "null"]);
const MAX_DEPTH = 32;
const MAX_NODES = 4096;

function isObject(value: unknown): value is Schema {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Discovery deliberately treats raw tools as opaque, including non-MCP captures.
export function indexInputSchemas(tools?: unknown[]): Map<string, Schema> {
  const inputs = new Map<string, Schema>();
  for (const tool of tools ?? []) {
    if (isObject(tool) && typeof tool.name === "string" && isObject(tool.inputSchema)) {
      inputs.set(tool.name, tool.inputSchema);
    }
  }
  return inputs;
}

// An adapter parameter has one type. Never guess between multiple non-null alternatives.
function parameterType(schema: Schema, fallback: string): string {
  const alternatives = schema.anyOf ?? schema.oneOf;
  const type = schema.type ?? (Array.isArray(alternatives) && alternatives.length === 2
    ? alternatives.map((branch) => isObject(branch) ? branch.type : undefined)
    : undefined);
  if (Array.isArray(type) && type.length === 2 && type.includes("null")) {
    const member = type.find((value) => value !== "null");
    if (JSON_TYPES.has(member)) return member;
  }
  return typeof type === "string" && JSON_TYPES.has(type) ? type : fallback;
}

class SchemaError extends Error {}

// Resolve local JSON Pointers against this tool only. Inlining keeps the resulting
// fragment independent of the original property names and the tool's $defs.
function resolveReference(root: Schema, ref: unknown): unknown {
  if (ref === "#") return root;
  if (typeof ref !== "string" || !ref.startsWith("#/")) throw new SchemaError("non-local or unsupported reference");
  let target: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(target) && /^(0|[1-9]\d*)$/.test(key)) target = target[Number(key)];
    else if (isObject(target) && Object.hasOwn(target, key)) target = target[key];
    else throw new SchemaError("unresolved reference");
  }
  return target;
}

// Copy schema keywords, not the whole captured tool. Bound total work as well as
// depth since repeated references can expand exponentially even without cycles.
function schemaProjector(root: Schema) {
  let nodes = 0;
  function project(value: unknown, depth = 0): Schema | boolean {
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES) throw new SchemaError("schema depth or size limit exceeded");
    if (typeof value === "boolean") return value;
    if (!isObject(value)) throw new SchemaError("invalid schema");
    const child = (entry: unknown) => project(entry, depth + 1);
    const result: Schema = {};
    for (const [key, entry] of Object.entries(value)) {
      switch (key) {
        case "properties": case "patternProperties": case "dependentSchemas":
          if (!isObject(entry)) throw new SchemaError("invalid property map");
          result[key] = Object.fromEntries(Object.entries(entry).map(([name, schema]) => [name, child(schema)]));
          break;
        case "items": case "additionalProperties": case "contains": case "propertyNames":
        case "not": case "if": case "then": case "else": case "unevaluatedProperties": case "unevaluatedItems":
          result[key] = child(entry);
          break;
        case "anyOf": case "oneOf": case "allOf": case "prefixItems":
          if (!Array.isArray(entry)) throw new SchemaError("invalid schema array");
          result[key] = entry.map(child);
          break;
        case "type": case "title": case "description": case "default": case "enum": case "const":
        case "minimum": case "maximum": case "exclusiveMinimum": case "exclusiveMaximum": case "multipleOf":
        case "minLength": case "maxLength": case "pattern": case "format":
        case "minItems": case "maxItems": case "uniqueItems": case "minContains": case "maxContains":
        case "required": case "minProperties": case "maxProperties": case "dependentRequired":
          result[key] = entry;
          break;
        case "$dynamicRef":
          throw new SchemaError("unsupported dynamic reference");
      }
    }
    if (value.$ref === undefined) return result;
    const target = child(resolveReference(root, value.$ref));
    if (Object.keys(result).length === 0) return target;
    // Leave the type visible for references annotated with e.g. a description.
    // Keep sibling validation constraints in a separate schema.
    if (isObject(target) && Object.keys(result).every((key) =>
      key === "description" || key === "title" || key === "default")) {
      return { ...target, ...result };
    }
    return { allOf: [target, result] };
  }
  return project;
}

function hasDetails(schema: Schema): boolean {
  return Array.isArray(schema.type) || ["items", "properties", "additionalProperties", "anyOf", "oneOf", "allOf"]
    .some((key) => schema[key] !== undefined);
}

function parameterSource(raw: unknown, param: DiscoveryParam): Schema | undefined {
  if (isObject(raw) && Object.hasOwn(raw, param.original_name)) {
    const schema = raw[param.original_name];
    if (isObject(schema)) return schema;
  }
  // For inline schemas the normalized required flag describes the containing
  // object. Only an array of nested property names belongs on the value schema.
  const { required, ...inline } = param;
  return hasDetails(inline) ? inline : undefined;
}

export function buildOperationParams(
  operation: DiscoveryOperation,
  inputSchema: Schema | undefined,
  warnings: SchemaBuildOutput["warnings"],
): { params: AdapterSchemaOperation["params"]; paramsSchema?: ParamsSchema } {
  if (!operation.params.length) return { params: undefined };
  const project = schemaProjector(inputSchema ?? {});
  const params: Array<[string, AdapterParam]> = [];
  const properties: Array<[string, Schema]> = [];
  const required: string[] = [];
  let includeSchema = false;
  let failed = false;
  for (const param of operation.params) {
    const source = parameterSource(inputSchema?.properties, param);
    let schema: Schema = {};
    if (source && !failed) {
      try {
        const projected = project(source);
        if (isObject(projected)) schema = projected;
      } catch (error) {
        if (!(error instanceof SchemaError)) throw error;
        // A partial fragment would silently accept values that the upstream rejects.
        failed = true;
        warnings.push({
          code: "PARAMS_SCHEMA_OMITTED", severity: "warning", tool: operation.source_tool_name, field: param.name,
          message: `Omitted params_schema for '${operation.operation_name}': ${error.message}.`,
        });
      }
    }
    const fallback = typeof param.type === "string" ? param.type : "object";
    const type = parameterType(failed && source ? source : schema, fallback);
    const flat: AdapterParam = { type };
    if (param.required) {
      flat.required = true;
      required.push(param.name);
    }
    includeSchema ||= hasDetails(schema);
    if (!schema.type && !schema.anyOf && !schema.oneOf && !schema.allOf && JSON_TYPES.has(type)) schema.type = type;
    for (const key of ["description", "default", "minimum", "maximum", "pattern", "format"] as const) {
      const value = param[key];
      if (value === undefined) continue;
      Object.assign(flat, { [key]: value });
      schema[key] = value;
    }
    // The adapter spec only permits string enums. The raw schema can also contain null.
    if (param.enum?.length) {
      schema.enum ??= param.enum;
      const strings = param.enum.filter((value) => typeof value === "string");
      if (strings.length) flat.enum = strings;
    }
    params.push([param.name, flat]);
    properties.push([param.name, schema]);
  }
  return {
    params: Object.fromEntries(params),
    paramsSchema: includeSchema && !failed ? {
      type: "object",
      properties: Object.fromEntries(properties),
      ...(required.length ? { required } : {}),
    } : undefined,
  };
}
