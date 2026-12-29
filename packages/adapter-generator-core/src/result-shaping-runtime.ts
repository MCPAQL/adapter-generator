/** Shared by generated HTTP and stdio proxies. Keep the measurement and the wire format together. */
export const RESULT_SHAPING_RUNTIME = `
function textResult(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

type ResultHandleRule = {
  operations: string[];
  id_path: string;
  keep_paths: string[];
  continuation: { operation: string; params: Record<string, unknown> };
};
type ResultShaping = { max_result_chars?: number; drop_duplicate_text?: boolean; handles?: ResultHandleRule[] };
type ProxiedResult = { source_tool: string; content: unknown; structured_content: unknown; is_error: boolean };

const RESULT_SHAPING = (schema as unknown as { result_shaping?: ResultShaping }).result_shaping;

// Read only when shaping is configured; its own parser, independent of the timer settings.
function resultBudgetChars(): number {
  if (!RESULT_SHAPING) return 0;
  const raw = process.env.MCPAQL_RESULT_BUDGET_CHARS?.trim();
  if (!raw) return RESULT_SHAPING.max_result_chars ?? 0;
  if (!/^\\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error("MCPAQL_RESULT_BUDGET_CHARS must be a non-negative integer number of characters (0 disables).");
  }
  return Number(raw);
}
const RESULT_BUDGET_CHARS = resultBudgetChars();

function valueAtPath(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of path.split(".")) {
    if (!current || typeof current !== "object" || Array.isArray(current) || !Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

// Null-prototype containers: a kept path can never reach Object.prototype.
function pickPaths(value: unknown, paths: string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = Object.create(null);
  for (const path of paths) {
    const found = valueAtPath(value, path);
    if (found === undefined) continue;
    const segments = path.split(".");
    let target = picked;
    for (const segment of segments.slice(0, -1)) {
      if (!Object.hasOwn(target, segment)) target[segment] = Object.create(null);
      target = target[segment] as Record<string, unknown>;
    }
    target[segments[segments.length - 1]] = found;
  }
  return picked;
}

function withHandle(value: unknown, handle: unknown): unknown {
  const token = "\${handle}";
  if (value === token) return handle;
  if (typeof value === "string") {
    // A replacement callback keeps dollar sequences in the id literal.
    return value.replaceAll(token, () => typeof handle === "object" ? JSON.stringify(handle) : String(handle));
  }
  if (Array.isArray(value)) return value.map((entry) => withHandle(entry, handle));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, withHandle(entry, handle)]));
  }
  return value;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return \`[\${value.map(canonicalJson).join(",")}]\`;
  if (value && typeof value === "object") {
    return \`{\${Object.keys(value).sort().map((key) => \`\${JSON.stringify(key)}:\${canonicalJson((value as Record<string, unknown>)[key])}\`).join(",")}}\`;
  }
  return JSON.stringify(value) ?? "null";
}

// Only parseable JSON text can be a duplicate. Canonicalize the shared value lazily,
// once for all blocks in this result, including when the first comparison fails.
function uniqueContent(content: unknown[], structured: unknown): unknown[] {
  let canonicalStructured: string | undefined;
  return content.filter((block) => {
    const { type, text } = block as { type?: string; text?: unknown };
    if (type !== "text" || typeof text !== "string") return true;
    try {
      const candidate = canonicalJson(JSON.parse(text));
      canonicalStructured ??= canonicalJson(structured);
      return candidate !== canonicalStructured;
    } catch {
      return true;
    }
  });
}

type Success = { success: true; data: ProxiedResult; _meta?: Record<string, unknown> };
type Candidate = { result: Success; rule: ResultHandleRule; chars: number; originalChars?: number; omitted: string[] };

function shapedResult(result: Success, data: ProxiedResult, originalChars: number, omitted: string[], summary = false): Success {
  const shaped = {
    original_chars: originalChars,
    returned_chars: JSON.stringify(data).length,
    omitted,
    ...(summary ? { full_result: "Repeat this READ with params._full_result: true for the unshaped result." } : {}),
  };
  return { success: true, data, _meta: { ...result._meta, shaped } };
}

function summarize({ result, rule, originalChars, omitted }: Candidate): Success | undefined {
  const data = result.data;
  const handle = valueAtPath(data.structured_content, rule.id_path);
  if (handle === null || handle === undefined || handle === "") return undefined;
  const summary = {
    ...data,
    content: [],
    structured_content: pickPaths(data.structured_content, rule.keep_paths),
    handle,
    continuation: {
      tool: TOOL_NAME_BY_ENDPOINT.READ,
      operation: rule.continuation.operation,
      params: withHandle(rule.continuation.params, handle),
    },
  };
  return shapedResult(result, summary, originalChars ?? JSON.stringify(data).length,
    [...omitted, "content", "structured_content except " + rule.keep_paths.join(", ")], true);
}

// The result is itself JSON inside an MCP text block. Measure both layers, including
// metadata, escaping and the content wrapper. JSON-RPC transport framing is external.
function responseChars(payload: unknown): number {
  return JSON.stringify(textResult(payload)).length;
}

function budgetError(message: string) {
  const error = { code: "RESULT_BUDGET_EXCEEDED", message };
  const result = { success: false, error };
  // Even the shortest valid MCP error has a finite minimum size.
  if (responseChars(result) > RESULT_BUDGET_CHARS) error.message = "Result too large.";
  return result;
}

function shapeResult(
  operation: string, data: ProxiedResult, fullResult: boolean, batch?: BatchBudget, meta?: Record<string, unknown>,
) {
  let result: Success = { success: true, data, ...(meta ? { _meta: meta } : {}) };
  if (!RESULT_SHAPING) return result;
  if (fullResult) {
    if (batch) batch.hasFullResult = true;
    return result;
  }

  const omitted: string[] = [];
  let originalChars: number | undefined;
  if (RESULT_SHAPING.drop_duplicate_text && data.structured_content != null && Array.isArray(data.content)) {
    const content = uniqueContent(data.content, data.structured_content);
    if (content.length !== data.content.length) {
      omitted.push("content text blocks that repeat structured_content exactly");
      originalChars = JSON.stringify(data).length;
      result = shapedResult(result, { ...data, content }, originalChars, omitted);
    }
  }

  if (!RESULT_BUDGET_CHARS || TOOL_BY_OPERATION.get(operation)?.endpoint !== "READ") return result;
  const rule = RESULT_SHAPING.handles?.find((item) => item.operations.includes(operation));
  if (!rule) return result;

  const chars = responseChars(result);
  const candidate = { result, rule, chars, originalChars, omitted };
  if (chars <= RESULT_BUDGET_CHARS) {
    // It fits alone, but the batch may need this space later.
    batch?.candidates.push(candidate);
    return result;
  }

  // Release oversized payloads as we go instead of accumulating an unbounded batch.
  const summary = summarize(candidate);
  if (summary) {
    const summaryChars = responseChars(summary);
    if (!batch && summaryChars > RESULT_BUDGET_CHARS) {
      return budgetError("READ summary exceeds the result budget. Use params._full_result: true or increase MCPAQL_RESULT_BUDGET_CHARS.");
    }
    // In a batch with an explicit opt-out we might have to return over budget.
    // Don't add a continuation or a retry hint if it saves nothing.
    return summaryChars < chars ? summary : result;
  }
  const budget_exceeded = { chars, budget: RESULT_BUDGET_CHARS, reason: "no handle at " + rule.id_path + ". Full result returned." };
  const shaped = { ...(result._meta?.shaped as object), omitted, budget_exceeded };
  return { ...result, _meta: { ...result._meta, shaped } };
}

// One instance per budgeted READ batch. Each candidate references a result slot
// in this response, so replacing its data leaves the ordering and counts intact.
class BatchBudget {
  readonly candidates: Candidate[] = [];
  hasFullResult = false;

  render(payload: { results: unknown[]; summary: { failed: number }; halted_at?: unknown }): CallToolResult {
    // The empty array already includes both brackets. Add one comma between entries
    // and just the escaped contribution of each entry, without building a giant string.
    const frame = responseChars(null) - "null".length;
    let chars = responseChars({ ...payload, results: [] }) + Math.max(0, payload.results.length - 1);
    for (const entry of payload.results) chars += responseChars(entry) - frame;
    if (chars <= RESULT_BUDGET_CHARS) return textResult(payload);

    // The surrounding JSON is identical for each replacement, so the difference
    // in serialized sizes is exact. Take the fewest summaries that will fit.
    const replacements = this.candidates.flatMap((candidate) => {
      const summary = summarize(candidate);
      if (!summary) return [];
      const saved = candidate.chars - responseChars(summary);
      return saved > 0 ? [{ result: candidate.result, summary, saved }] : [];
    });
    for (const { result, summary, saved } of replacements.sort((a, b) => b.saved - a.saved)) {
      Object.assign(result, summary);
      chars -= saved;
      if (chars <= RESULT_BUDGET_CHARS) return textResult(payload);
    }

    // Never hide an explicit opt-out, failures or the approval/pending-operation record.
    if (this.hasFullResult || payload.summary.failed || payload.halted_at) return textResult(payload);
    return textResult(budgetError("READ batch exceeds the result budget. Request fewer operations or increase MCPAQL_RESULT_BUDGET_CHARS."));
  }
}
`;
