import path from "node:path";

import {
  generateAdapterPackage as generateAdapterPackageContents,
  type AdapterPackageConfig,
  type AdapterSchemaDocument,
  type TemplateOverridesDocument,
} from "@mcpaql/adapter-generator-core";

import { readJsonFile, writeTextFile } from "./shared.js";

export async function generateAdapterPackage(options: {
  schemaPath: string;
  provenancePath?: string;
  templatesPath?: string;
  packagePath?: string;
  allowedEnvVars?: readonly string[];
  outDir: string;
}): Promise<{ envVars: string[] }> {
  const schema = await readJsonFile<AdapterSchemaDocument>(options.schemaPath);
  const provenance = options.provenancePath
    ? await readJsonFile<Record<string, unknown>>(options.provenancePath)
    : undefined;
  const templates = options.templatesPath
    ? await readJsonFile<TemplateOverridesDocument>(options.templatesPath)
    : undefined;
  const packageConfig = options.packagePath
    ? await readJsonFile<AdapterPackageConfig>(options.packagePath)
    : undefined;
  // Preserve supplied provenance verbatim. Always check the current schema before writing files.
  const adapterPackage = generateAdapterPackageContents({
    schema, provenance, templates, packageConfig, allowedEnvVars: options.allowedEnvVars,
  });

  for (const file of adapterPackage.files) {
    await writeTextFile(path.join(options.outDir, file.path), file.content);
  }
  return { envVars: adapterPackage.envVars };
}
