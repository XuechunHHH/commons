// Rules for package-lock.json. Every installed package must come from the
// public npm registry with a sha512 integrity hash, and every workspace link
// must point at a folder under packages/ or apps/ in this repo.

export const PUBLIC_REGISTRY = "https://registry.npmjs.org/";
export const MIN_LOCKFILE_VERSION = 2;
export const INTEGRITY_PREFIX = "sha512-";
export const WORKSPACE_ROOTS = ["packages/", "apps/"];

/** @param {string} key */
const isInstalledPackage = (key) =>
  key.startsWith("node_modules/") || key.includes("/node_modules/");

/**
 * @param {unknown} resolved
 * @returns {string | undefined}
 */
export function findLinkViolation(resolved) {
  if (typeof resolved !== "string") {
    return "is a link without a string resolved";
  }
  if (resolved.startsWith("/") || resolved.includes(":") || resolved.includes("\\")) {
    return `links to ${resolved}, which is not a relative path`;
  }
  if (resolved.split("/").includes("..")) {
    return `links to ${resolved}, which has a .. segment`;
  }
  if (!WORKSPACE_ROOTS.some((root) => resolved.startsWith(root))) {
    return `links to ${resolved}, which is outside ${WORKSPACE_ROOTS.join(" and ")}`;
  }
  return undefined;
}

/**
 * @param {any} lockfile A parsed package-lock.json, not yet validated.
 * @returns {string[]}
 */
export function findLockfileViolations(lockfile) {
  if (typeof lockfile !== "object" || lockfile === null || Array.isArray(lockfile)) {
    return ["the lockfile is not a JSON object"];
  }
  /** @type {string[]} */
  const violations = [];
  const version = lockfile.lockfileVersion;
  if (typeof version !== "number" || version < MIN_LOCKFILE_VERSION) {
    violations.push(
      `lockfileVersion is ${version}, and it must be ${MIN_LOCKFILE_VERSION} or later`,
    );
  }
  const packages = lockfile.packages;
  if (typeof packages !== "object" || packages === null || Array.isArray(packages)) {
    violations.push("the packages field is missing");
    return violations;
  }
  const entries = Object.entries(packages);
  if (entries.length === 0) {
    violations.push("the packages field is empty");
    return violations;
  }
  for (const [key, entry] of entries) {
    if (key === "") {
      continue;
    }
    if (typeof entry !== "object" || entry === null) {
      violations.push(`${key}: the entry is not an object`);
      continue;
    }
    const hasResolved = Object.hasOwn(entry, "resolved");
    if (hasResolved && typeof entry.resolved !== "string") {
      violations.push(`${key}: resolved is not a string`);
      continue;
    }
    if (entry.link === true) {
      const linkViolation = findLinkViolation(entry.resolved);
      if (linkViolation !== undefined) {
        violations.push(`${key}: ${linkViolation}`);
      }
      continue;
    }
    if (hasResolved && !entry.resolved.startsWith(PUBLIC_REGISTRY)) {
      // Do not print the URL: a private registry host would land in public CI logs.
      violations.push(`${key}: resolves from outside ${PUBLIC_REGISTRY}`);
    }
    if (isInstalledPackage(key)) {
      if (!hasResolved) {
        violations.push(`${key}: has no resolved URL`);
      }
      if (typeof entry.integrity !== "string" || !entry.integrity.startsWith(INTEGRITY_PREFIX)) {
        violations.push(`${key}: has no ${INTEGRITY_PREFIX} integrity hash`);
      }
    }
  }
  return violations;
}
