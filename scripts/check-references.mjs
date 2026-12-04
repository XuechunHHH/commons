// Fails if a tsconfig file under packages/*/ or apps/*/ is missing from the
// root tsconfig.json references.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findMissingReferences, PROJECT_ROOTS } from "./lib/references.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSCONFIG_PATTERN = /^tsconfig(\.[\w-]+)?\.json$/;

function listProjectTsconfigs() {
  const found = [];
  for (const root of PROJECT_ROOTS) {
    const rootDir = join(REPO_ROOT, root);
    if (!existsSync(rootDir)) {
      continue;
    }
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      for (const file of readdirSync(join(rootDir, entry.name))) {
        if (TSCONFIG_PATTERN.test(file)) {
          found.push(`${root}/${entry.name}/${file}`);
        }
      }
    }
  }
  return found;
}

try {
  const rootConfig = JSON.parse(readFileSync(join(REPO_ROOT, "tsconfig.json"), "utf8"));
  const referencePaths = (rootConfig.references ?? []).map((reference) => reference.path);
  const tsconfigs = listProjectTsconfigs();
  const missing = findMissingReferences(referencePaths, tsconfigs);
  if (missing.length > 0) {
    console.error("These tsconfig files are missing from the root tsconfig.json references:");
    for (const path of missing) {
      console.error(`  ${path}`);
    }
    process.exit(1);
  }
  console.log(`References check passed: ${tsconfigs.length} tsconfig files referenced.`);
} catch (error) {
  console.error(`References check failed: ${error.message}`);
  process.exit(1);
}
