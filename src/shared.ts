import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs as parseNodeArgs } from "node:util";

export async function readJsonFile<T>(filePath: string): Promise<T> {
  const content = await readFile(filePath, "utf8");
  return JSON.parse(content) as T;
}

export async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export async function writeTextFile(filePath: string, value: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, value, "utf8");
}

export function parseArgs(argv: string[]) {
  // Reject unknown or missing flags so a mistyped allowlist cannot silently disable validation.
  const { values } = parseNodeArgs({
    args: argv,
    options: {
      input: { type: "string" },
      out: { type: "string" },
      overrides: { type: "string" },
      provenance: { type: "string" },
      templates: { type: "string" },
      package: { type: "string" },
      "allowed-env-vars": { type: "string", multiple: true },
    },
  });
  const lists = values["allowed-env-vars"];
  if (lists && lists.length > 1) {
    throw new Error("Supply --allowed-env-vars once with a comma-separated list.");
  }
  const list = lists?.[0];
  return { ...values, allowedEnvVars: list === "" ? [] : list?.split(",").map((rule) => rule.trim()) };
}
