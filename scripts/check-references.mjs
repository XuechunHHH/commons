// Fails if a tsconfig file under packages/*/ or apps/*/, or scripts/tsconfig.json,
// is missing from the root tsconfig.json references, or if a package's
// `@commons/*` dependencies do not match the workspace packages its tsconfig
// files reference. See scripts/lib/references.mjs.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findDependencyMismatches,
  findMissingReferences,
  PROJECT_ROOTS,
  SCRIPTS_TSCONFIG,
} from "./lib/references.mjs";

/** @import { WorkspacePackage } from "./lib/references.mjs" */

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSCONFIG_PATTERN = /^tsconfig(\.[\w-]+)?\.json$/;

/**
 * @param {string} path A path relative to the repo root.
 * @returns {any}
 */
const readJson = (path) => JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8"));

/**
 * @param {string} file A tsconfig path relative to the repo root.
 * @returns {string[]}
 */
function readReferencePaths(file) {
  /** @type {{ references?: { path: string }[] }} */
  const config = readJson(file);
  return (config.references ?? []).map((reference) => reference.path);
}

/** @returns {{ tsconfigs: string[], packages: WorkspacePackage[] }} */
function listProjects() {
  /** @type {string[]} */
  const tsconfigs = [];
  /** @type {WorkspacePackage[]} */
  const packages = [];
  for (const root of PROJECT_ROOTS) {
    const rootDir = join(REPO_ROOT, root);
    if (!existsSync(rootDir)) {
      continue;
    }
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const dir = `${root}/${entry.name}`;
      const files = readdirSync(join(REPO_ROOT, dir))
        .filter((file) => TSCONFIG_PATTERN.test(file))
        .map((file) => `${dir}/${file}`);
      tsconfigs.push(...files);
      if (existsSync(join(REPO_ROOT, dir, "package.json"))) {
        const manifest = readJson(`${dir}/package.json`);
        packages.push({
          dir,
          name: manifest.name,
          manifest,
          tsconfigs: files.map((file) => ({ file, references: readReferencePaths(file) })),
        });
      }
    }
  }
  tsconfigs.push(SCRIPTS_TSCONFIG);
  return { tsconfigs, packages };
}

try {
  const { tsconfigs, packages } = listProjects();
  const missing = findMissingReferences(readReferencePaths("tsconfig.json"), tsconfigs);
  const mismatches = findDependencyMismatches(packages);
  if (missing.length > 0) {
    console.error("These tsconfig files are missing from the root tsconfig.json references:");
    for (const path of missing) {
      console.error(`  ${path}`);
    }
  }
  if (mismatches.length > 0) {
    console.error("These workspace dependencies and tsconfig references do not match:");
    for (const mismatch of mismatches) {
      console.error(`  ${mismatch}`);
    }
  }
  if (missing.length > 0 || mismatches.length > 0) {
    process.exit(1);
  }
  console.log(
    `References check passed: ${tsconfigs.length} tsconfig files referenced, ${packages.length} packages match their dependencies.`,
  );
} catch (error) {
  console.error(`References check failed: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
