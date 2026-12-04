// Fails if a browser-safe package or app is not covered by biome's Node.js
// import rule. See scripts/lib/browser-safe.mjs for what counts as browser-safe.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findUnguardedPackages, isBrowserSafe } from "./lib/browser-safe.mjs";
import { PROJECT_ROOTS } from "./lib/references.mjs";

/** @import { ProjectConfig } from "./lib/browser-safe.mjs" */

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * @param {string} path A path relative to the repo root.
 * @returns {unknown}
 */
const readJson = (path) => JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8"));

/** @returns {ProjectConfig[]} */
function listProjects() {
  /** @type {ProjectConfig[]} */
  const projects = [];
  for (const root of PROJECT_ROOTS) {
    if (!existsSync(join(REPO_ROOT, root))) {
      continue;
    }
    for (const entry of readdirSync(join(REPO_ROOT, root), { withFileTypes: true })) {
      const dir = `${root}/${entry.name}`;
      if (entry.isDirectory() && existsSync(join(REPO_ROOT, dir, "tsconfig.json"))) {
        projects.push({ dir, tsconfig: readJson(`${dir}/tsconfig.json`) });
      }
    }
  }
  return projects;
}

try {
  const projects = listProjects();
  const unguarded = findUnguardedPackages(projects, readJson("biome.json"));
  if (unguarded.length > 0) {
    console.error("Browser-safe check failed:");
    for (const finding of unguarded) {
      console.error(`  ${finding}`);
    }
    process.exit(1);
  }
  const safe = projects.filter(({ tsconfig }) => isBrowserSafe(tsconfig)).map(({ dir }) => dir);
  console.log(`Browser-safe check passed: ${safe.length} browser-safe (${safe.join(", ")}).`);
} catch (error) {
  console.error(`Browser-safe check failed: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
