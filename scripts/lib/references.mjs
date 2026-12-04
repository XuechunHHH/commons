// Every tsconfig file in a package or app folder must be listed in the root
// tsconfig.json references, so `tsc -b` builds and checks it.

export const PROJECT_ROOTS = ["packages", "apps"];

// A reference path names either a folder (meaning its tsconfig.json) or a file.
export function normalizeReference(path) {
  const trimmed = path.replace(/^\.\//, "").replace(/\/$/, "");
  return trimmed.endsWith(".json") ? trimmed : `${trimmed}/tsconfig.json`;
}

export function findMissingReferences(referencePaths, tsconfigPaths) {
  const referenced = new Set(referencePaths.map(normalizeReference));
  return tsconfigPaths.filter((path) => !referenced.has(path)).sort();
}
