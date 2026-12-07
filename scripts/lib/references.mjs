// Rules for the project references. Every tsconfig file in a package or app
// folder, and the scripts tsconfig, must be listed in the root tsconfig.json
// references, so `tsc -b` builds and checks it. A package's workspace
// dependencies in package.json (`@commons/*`, and any other workspace
// package, such as the CLI's `@commons-memory/cli`) must match the workspace
// packages that its tsconfig files reference.

import { posix } from "node:path";

export const PROJECT_ROOTS = ["packages", "apps"];
export const SCRIPTS_TSCONFIG = "scripts/tsconfig.json";
export const WORKSPACE_SCOPE = "@commons/";
export const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

/**
 * A package or app folder, read from disk.
 * @typedef {object} WorkspacePackage
 * @property {string} dir The folder, relative to the repo root, such as `packages/core`.
 * @property {string} name The `name` in its package.json.
 * @property {Record<string, unknown>} manifest Its parsed package.json.
 * @property {{ file: string, references: string[] }[]} tsconfigs Each tsconfig file in
 *   the folder, relative to the repo root, with the `path` of each of its references.
 */

/**
 * A reference path names either a folder (meaning its tsconfig.json) or a file.
 * @param {string} path
 * @returns {string}
 */
export function normalizeReference(path) {
  const trimmed = path.replace(/^\.\//, "").replace(/\/$/, "");
  return trimmed.endsWith(".json") ? trimmed : `${trimmed}/tsconfig.json`;
}

/**
 * @param {string[]} referencePaths
 * @param {string[]} tsconfigPaths
 * @returns {string[]}
 */
export function findMissingReferences(referencePaths, tsconfigPaths) {
  const referenced = new Set(referencePaths.map(normalizeReference));
  return tsconfigPaths.filter((path) => !referenced.has(path)).sort();
}

/**
 * The workspace names in every dependency field of a package.json: every
 * `@commons/*` name, and every name in `workspaceNames`.
 * @param {Record<string, unknown>} manifest
 * @param {ReadonlySet<string>} [workspaceNames]
 * @returns {string[]}
 */
export function workspaceDependencies(manifest, workspaceNames = new Set()) {
  const names = new Set();
  for (const field of DEPENDENCY_FIELDS) {
    const deps = manifest[field];
    if (typeof deps === "object" && deps !== null) {
      for (const name of Object.keys(deps)) {
        if (name.startsWith(WORKSPACE_SCOPE) || workspaceNames.has(name)) {
          names.add(name);
        }
      }
    }
  }
  return [...names].sort();
}

/**
 * Lists each mismatch between a package's workspace dependencies and the
 * other workspace packages that its tsconfig files reference. A reference
 * inside the package itself, such as a test config referencing the build
 * config, is not a dependency.
 * @param {WorkspacePackage[]} packages
 * @returns {string[]}
 */
export function findDependencyMismatches(packages) {
  const nameByDir = new Map(packages.map((pkg) => [pkg.dir, pkg.name]));
  const workspaceNames = new Set(packages.map((pkg) => pkg.name));
  const findings = [];
  for (const pkg of packages) {
    const referenced = new Set();
    for (const { file, references } of pkg.tsconfigs) {
      for (const reference of references) {
        const target = normalizeReference(posix.join(posix.dirname(file), reference));
        const targetDir = posix.dirname(target);
        if (targetDir === pkg.dir) {
          continue;
        }
        const name = nameByDir.get(targetDir);
        if (name === undefined) {
          findings.push(`${file} references ${target}, which is not a workspace package`);
        } else {
          referenced.add(name);
        }
      }
    }
    const declared = new Set(workspaceDependencies(pkg.manifest, workspaceNames));
    for (const name of [...declared].sort()) {
      if (!referenced.has(name)) {
        findings.push(
          `${pkg.dir}/package.json depends on ${name}, but no tsconfig in ${pkg.dir} references it`,
        );
      }
    }
    for (const name of [...referenced].sort()) {
      if (!declared.has(name)) {
        findings.push(
          `${pkg.dir} references ${name} in a tsconfig, but its package.json does not depend on it`,
        );
      }
    }
  }
  return findings;
}
