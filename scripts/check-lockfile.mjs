// Fails if a lockfile breaks a rule in scripts/lib/lockfile.mjs. With no
// arguments it checks package-lock.json, the deploy tools' lockfile in
// deploy/, and every pinned agent adapter lockfile under apps/*/adapters.
// Pass paths to check other lockfiles. CI runs this before `npm ci`.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findLockfileViolations } from "./lib/lockfile.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The lockfiles checked by default: the repo's, the deploy tools' (deploy/), then each adapter's. */
function defaultLockfiles() {
  const paths = [join(ROOT, "package-lock.json")];
  const deploy = join(ROOT, "deploy", "package-lock.json");
  if (existsSync(deploy)) {
    paths.push(deploy);
  }
  for (const app of readdirSync(join(ROOT, "apps"))) {
    const adapters = join(ROOT, "apps", app, "adapters");
    if (!existsSync(adapters)) {
      continue;
    }
    for (const adapter of readdirSync(adapters).sort()) {
      const path = join(adapters, adapter, "package-lock.json");
      if (existsSync(path)) {
        paths.push(path);
      }
    }
  }
  return paths;
}

let failed = false;
for (const lockfilePath of process.argv.length > 2 ? process.argv.slice(2) : defaultLockfiles()) {
  try {
    const lockfile = JSON.parse(readFileSync(lockfilePath, "utf8"));
    const violations = findLockfileViolations(lockfile);
    if (violations.length > 0) {
      failed = true;
      console.error(`Lockfile check failed for ${lockfilePath}:`);
      for (const violation of violations) {
        console.error(`  ${violation}`);
      }
      continue;
    }
    const count = Object.keys(lockfile.packages).length - 1;
    console.log(`Lockfile check passed: ${count} entries in ${lockfilePath.replace(ROOT, "")}.`);
  } catch (error) {
    failed = true;
    console.error(
      `Lockfile check failed for ${lockfilePath}: ${error instanceof Error ? error.message : error}`,
    );
  }
}
process.exit(failed ? 1 : 0);
