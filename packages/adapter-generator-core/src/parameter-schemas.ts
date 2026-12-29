import type { AdapterSchemaOperation, DiscoveryOperation, DiscoveryParam, SchemaBuildOutput } from "./types.js";

type Schema = Record<string, unknown>;
type ParamsSchema = SchemaBuildOutput["metadata"]["operations"][number]["params_schema"];
type AdapterParam = NonNullable<AdapterSchemaOperation["params"]>[string];

const JSON_TYPES = new Set(["object", "array", "string", "integer", "number", "boolean", "null"]);
const FLAT_FIELDS = ["description", "default", "minimum", "maximum", "pattern", "format"] as const;
const FLAT_KEYWORDS = new Set<string>(["type", "enum", ...FLAT_FIELDS]);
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
function parameterType(schema: Schema | boolean, fallback: string): string {
  if (typeof schema === "boolean") return fallback;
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

const DRAFTS = new Map([
  ["draft-04", 4], ["draft-06", 6], ["draft-07", 7], ["draft/2019-09", 2019], ["draft/2020-12", 2020],
]);

const FIRST_DRAFT = new Map([
  ["const", 6], ["contains", 6], ["propertyNames", 6],
  ["if", 7], ["then", 7], ["else", 7],
  ["dependentRequired", 2019], ["dependentSchemas", 2019], ["minContains", 2019], ["maxContains", 2019],
  ["unevaluatedProperties", 2019], ["unevaluatedItems", 2019], ["prefixItems", 2020],
]);

// Undeclared captures may mix legacy syntax with modern $ref semantics. An
// explicit but unknown dialect gives us no such contract.
function schemaDraft(uri: unknown): number | undefined {
  const match = typeof uri === "string" && /^https?:\/\/json-schema\.org\/(.+)\/schema#?$/.exec(uri);
  return match ? DRAFTS.get(match[1]) : undefined;
}

function isLegacyReference(value: unknown, draft: number | undefined): boolean {
  return draft !== undefined && draft < 2019 && isObject(value) && Object.hasOwn(value, "$ref");
}

function isUniqueStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((name) => typeof name === "string")
    && new Set(value).size === value.length;
}

// Resolve local JSON Pointers against this tool only. Inlining keeps the resulting
// fragment independent of the original property names and the tool's $defs.
function resolveReference(root: Schema, ref: unknown): unknown {
  if (typeof ref !== "string" || !ref.startsWith("#")) throw new SchemaError("non-local or unsupported reference");
  // RFC 6901 §6: encoded slashes delimit tokens, while ~1 represents a slash within a token.
  let pointer: string;
  try {
    pointer = decodeURIComponent(ref.slice(1));
  } catch {
    throw new SchemaError("malformed reference encoding");
  }
  if (pointer === "") return root;
  if (!pointer.startsWith("/")) throw new SchemaError("unsupported reference fragment");

  let target: unknown = root;
  for (const part of pointer.slice(1).split("/")) {
    // A pointer can jump straight to a subschema inside an embedded resource,
    // bypassing projection of the parent that changed the base URI.
    if (target !== root && isObject(target) && (typeof target.$id === "string" || typeof target.id === "string")) {
      throw new SchemaError("reference crosses a nested schema identifier");
    }
    if (/~(?![01])/.test(part)) throw new SchemaError("invalid JSON Pointer escape");
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(target) && /^(0|[1-9]\d*)$/.test(key)) target = target[Number(key)];
    else if (isObject(target) && Object.hasOwn(target, key)) target = target[key];
    else throw new SchemaError("unresolved reference");
  }
  return target;
}

// Copy schema keywords, not the whole captured tool. Bound total work as well as
// depth since repeated references can expand exponentially even without cycles.
function schemaProjector(root: Schema, draft: number | undefined) {
  let nodes = 0;
  function project(value: unknown, depth = 0, underUnevaluatedItems = false): Schema | boolean {
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES) throw new SchemaError("schema depth or size limit exceeded");
    if (typeof value === "boolean") {
      if (draft === 4) throw new SchemaError("invalid Draft-04 boolean schema");
      return value;
    }
    if (!isObject(value)) throw new SchemaError("invalid schema");
    // Draft 2020-12 counts contains matches as evaluated. Carry the 2019-09
    // restriction through every projected subschema, including $ref targets.
    const inScope = underUnevaluatedItems || (draft === 2019 && Object.hasOwn(value, "unevaluatedItems"));
    if (inScope && Object.hasOwn(value, "contains")) {
      throw new SchemaError("cannot preserve Draft 2019-09 'contains' with 'unevaluatedItems'");
    }
    const child = (entry: unknown) => project(entry, depth + 1, inScope);
    // In Draft-04 through Draft-07 the entire object is a reference. Do not
    // even traverse ignored siblings, including annotations and other refs.
    if (isLegacyReference(value, draft)) return child(resolveReference(root, value.$ref));
    if (value.$schema !== undefined && schemaDraft(value.$schema) !== (draft ?? 2020)) {
      throw new SchemaError("unsupported nested $schema dialect");
    }
    const result: Schema = {};
    let dependentRequired: Map<string, string[]> | undefined;
    let dependentSchemas: Map<string, Schema | boolean> | undefined;
    for (const [key, entry] of Object.entries(value)) {
      // Avoid turning a keyword outside the declared vocabulary into a new
      // assertion when the fragment is interpreted as Draft 2020-12.
      if (draft !== undefined && (draft < (FIRST_DRAFT.get(key) ?? 0) || (key === "dependencies" && draft >= 2019))) {
        throw new SchemaError(`unsupported '${key}' for declared $schema`);
      }
      switch (key) {
        case "properties": case "patternProperties":
          if (!isObject(entry)) throw new SchemaError("invalid property map");
          result[key] = Object.fromEntries(Object.entries(entry).map(([name, schema]) => [name, child(schema)]));
          break;
        case "dependencies": case "dependentRequired": case "dependentSchemas":
          // Draft-07 combines both kinds. Accumulate constraints in either keyword order.
          if (!isObject(entry)) throw new SchemaError("invalid dependency map");
          for (const [name, dep] of Object.entries(entry)) {
            if (key === "dependentRequired" || (key === "dependencies" && Array.isArray(dep))) {
              if (!isUniqueStringArray(dep)) throw new SchemaError("invalid property dependency");
              dependentRequired ??= new Map();
              const existing = dependentRequired.get(name);
              dependentRequired.set(name, existing ? [...new Set([...existing, ...dep])] : dep);
            } else {
              dependentSchemas ??= new Map();
              const existing = dependentSchemas.get(name);
              const projected = child(dep);
              dependentSchemas.set(name, existing === undefined ? projected : { allOf: [existing, projected] });
            }
          }
          break;
        case "items":
          if (Array.isArray(entry)) {
            if (draft === 2020 || !entry.length || Object.hasOwn(value, "prefixItems")) {
              throw new SchemaError("invalid tuple items");
            }
            result.prefixItems = entry.map(child);
          } else {
            result.items = child(entry);
          }
          break;
        case "additionalItems":
          // Draft-07 only applies additionalItems after a tuple.
          if (Array.isArray(value.items)) result.items = typeof entry === "boolean" ? entry : child(entry);
          break;
        case "additionalProperties":
          // Draft-04 allows booleans for these two keywords only.
          result[key] = typeof entry === "boolean" ? entry : child(entry);
          break;
        case "contains": case "propertyNames":
        case "not": case "if": case "then": case "else": case "unevaluatedProperties": case "unevaluatedItems":
          result[key] = child(entry);
          break;
        case "anyOf": case "oneOf": case "allOf": case "prefixItems":
          if (!Array.isArray(entry)) throw new SchemaError("invalid schema array");
          result[key] = entry.map(child);
          break;
        case "exclusiveMinimum": case "exclusiveMaximum": {
          // Draft-04 uses a boolean modifier on the corresponding inclusive bound.
          if (typeof entry === "number" && draft !== 4) {
            result[key] = entry;
            break;
          }
          const bound = value[key === "exclusiveMinimum" ? "minimum" : "maximum"];
          if ((draft !== undefined && draft !== 4) || typeof entry !== "boolean" || typeof bound !== "number") {
            throw new SchemaError(`invalid ${key}`);
          }
          if (entry) result[key] = bound;
          break;
        }
        case "required":
          if (!isUniqueStringArray(entry)) throw new SchemaError("invalid required properties");
          result.required = entry;
          break;
        case "minContains": case "maxContains":
          // Both drafts ignore non-adjacent bounds, but strict Ajv rejects them.
          if (draft !== 2019 || Object.hasOwn(value, "contains")) result[key] = entry;
          break;
        case "type": case "title": case "description": case "default": case "enum": case "const":
        case "minimum": case "maximum": case "multipleOf":
        case "minLength": case "maxLength": case "pattern": case "format":
        case "minItems": case "maxItems": case "uniqueItems":
        case "minProperties": case "maxProperties":
          result[key] = entry;
          break;
        case "$ref": // Resolved below, together with sibling constraints.
        case "$defs": case "definitions": // Only project definitions reached by a reference.
        case "$schema": case "$comment": case "examples": case "deprecated": case "readOnly": case "writeOnly":
        case "contentEncoding": case "contentMediaType": case "example": case "externalDocs": case "xml":
          break;
        case "$dynamicRef": case "$recursiveRef":
          throw new SchemaError(`unsupported reference '${key}'`);
        default:
          // Only discard known annotations and vendor extensions. Other keywords
          // may change reference scope or impose constraints we cannot reproduce.
          if (!key.startsWith("x-")) throw new SchemaError(`unsupported schema keyword '${key}'`);
      }
    }
    if (dependentRequired) result.dependentRequired = Object.fromEntries(dependentRequired);
    if (dependentSchemas) result.dependentSchemas = Object.fromEntries(dependentSchemas);
    if (value.$ref === undefined) return result;
    const target = child(resolveReference(root, value.$ref));
    if (Object.keys(result).length === 0) return target;
    // Leave the type visible for references annotated with e.g. a description.
    if (isObject(target) && Object.keys(result).every((key) =>
      key === "description" || key === "title" || key === "default")) {
      return { ...target, ...result };
    }
    // Only the enclosing schema can see annotations from both allOf branches.
    // Keep any unevaluated keywords inside the reference target scoped to it.
    const { unevaluatedProperties, unevaluatedItems, ...siblings } = result;
    const combined: Schema = { allOf: Object.keys(siblings).length ? [target, siblings] : [target] };
    if (unevaluatedProperties !== undefined) combined.unevaluatedProperties = unevaluatedProperties;
    if (unevaluatedItems !== undefined) combined.unevaluatedItems = unevaluatedItems;
    return combined;
  }
  return project;
}

function hasDetails(schema: Schema): boolean {
  // Any constraint beyond the flat adapter fields needs projection, including
  // standalone applicators such as contains and unsupported inline keywords.
  return Array.isArray(schema.type)
    || (Array.isArray(schema.enum) && schema.enum.some((value) => typeof value !== "string"))
    || Object.keys(schema).some((key) => !FLAT_KEYWORDS.has(key));
}

function parameterSource(raw: unknown, param: DiscoveryParam): Schema | boolean | undefined {
  if (isObject(raw) && Object.hasOwn(raw, param.original_name)) {
    const schema = raw[param.original_name];
    if (isObject(schema) || typeof schema === "boolean") return schema;
  }
  // Strip discovery metadata and the containing object's required flag before
  // interpreting the remaining inline fields as schema keywords.
  const { name, original_name, source_path, required, ...inline } = param;
  return hasDetails(inline) ? inline : undefined;
}

// Only the outer object is re-keyed. Its constraints can refer to multiple
// original names, so projecting individual properties cannot preserve them.
const UNSUPPORTED_ROOT_CONSTRAINTS = [
  "dependencies", "dependentRequired", "dependentSchemas", "anyOf", "oneOf", "allOf",
  "not", "if", "then", "else", "minProperties", "maxProperties", "patternProperties",
  "propertyNames", "unevaluatedProperties", "$ref", "$dynamicRef", "$recursiveRef", "enum", "const",
];

function unsupportedRootKeyword(input: Schema, params: DiscoveryParam[]): string | undefined {
  const keyword = UNSUPPORTED_ROOT_CONSTRAINTS.find((key) => Object.hasOwn(input, key));
  if (keyword) return keyword;
  if (input.type !== undefined && input.type !== "object") return "type";
  if (input.required !== undefined) {
    const required = new Set(params.filter((param) => param.required).map((param) => param.original_name));
    if (!isUniqueStringArray(input.required) || input.required.some((name) => !required.has(name))) return "required";
  }
  if (Object.hasOwn(input, "additionalProperties") && typeof input.additionalProperties !== "boolean") {
    return "additionalProperties";
  }
  if (input.additionalProperties === false) {
    const properties = input.properties;
    if (params.some((param) => !isObject(properties) || !Object.hasOwn(properties, param.original_name))) {
      return "additionalProperties";
    }
  }
  return undefined;
}

export function buildOperationParams(
  operation: DiscoveryOperation,
  inputSchema: Schema | undefined,
  warnings: SchemaBuildOutput["warnings"],
): { params: AdapterSchemaOperation["params"]; paramsSchema?: ParamsSchema } {
  const draft = schemaDraft(inputSchema?.$schema);
  const project = schemaProjector(inputSchema ?? {}, draft);
  const params: Array<[string, AdapterParam]> = [];
  const properties: Array<[string, Schema | boolean]> = [];
  const required: string[] = [];
  const closed = inputSchema?.additionalProperties === false;
  let includeSchema = closed;
  let omission: { field: string; reason: string } | undefined;
  if (inputSchema?.$schema !== undefined && draft === undefined) {
    omission = { field: "inputSchema.$schema", reason: "unsupported $schema dialect" };
  }
  for (const param of operation.params) {
    const source = parameterSource(inputSchema?.properties, param);
    let schema: Schema | boolean = {};
    if (source !== undefined && !omission) {
      try {
        schema = project(source);
      } catch (error) {
        if (!(error instanceof SchemaError)) throw error;
        // A partial fragment would silently accept values that the upstream rejects.
        omission = { field: param.name, reason: error.message };
      }
    }
    const fallback = typeof param.type === "string" ? param.type : "object";
    const legacyRef = isLegacyReference(source, draft);
    const type = parameterType(omission && source !== undefined && !legacyRef ? source : schema, fallback);
    const flat: AdapterParam = { type };
    if (param.required) {
      flat.required = true;
      required.push(param.name);
    }
    // Normalization may have copied ignored $ref siblings into the flat
    // parameter. Use only the target's fields, without inferring extra constraints.
    const fields = legacyRef ? (typeof schema === "boolean" ? {} : schema) : param;
    if (typeof schema === "boolean" || legacyRef) {
      includeSchema = true;
    } else {
      includeSchema ||= hasDetails(schema);
      if (!schema.type && !schema.anyOf && !schema.oneOf && !schema.allOf && JSON_TYPES.has(type)) schema.type = type;
    }
    for (const key of FLAT_FIELDS) {
      const value = fields[key];
      if (value === undefined) continue;
      Object.assign(flat, { [key]: value });
      if (typeof schema !== "boolean") schema[key] = value;
    }
    // The adapter spec only permits string enums. The raw schema can also contain null.
    if (Array.isArray(fields.enum) && fields.enum.length) {
      if (typeof schema !== "boolean") schema.enum ??= fields.enum;
      const strings = fields.enum.filter((value) => typeof value === "string");
      if (strings.length) flat.enum = strings;
    }
    params.push([param.name, flat]);
    properties.push([param.name, schema]);
  }
  // Still project the parameters above for flat type inference, including local references.
  const keyword = inputSchema && unsupportedRootKeyword(inputSchema, operation.params);
  if (keyword) omission = { field: `inputSchema.${keyword}`, reason: `cannot preserve root '${keyword}'` };
  if (omission) {
    warnings.push({
      code: "PARAMS_SCHEMA_OMITTED", severity: "warning", tool: operation.source_tool_name, field: omission.field,
      message: `Omitted params_schema for '${operation.operation_name}': ${omission.reason}.`,
    });
  }
  return {
    params: params.length ? Object.fromEntries(params) : undefined,
    paramsSchema: includeSchema && !omission ? {
      type: "object",
      properties: Object.fromEntries(properties),
      ...(required.length ? { required } : {}),
      ...(closed ? { additionalProperties: false } : {}),
    } : undefined,
  };
}
