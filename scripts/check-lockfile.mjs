// Fails if package-lock.json breaks a rule in scripts/lib/lockfile.mjs.
// Pass a path to check a different lockfile. CI runs this before `npm ci`.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { findLockfileViolations } from "./lib/lockfile.mjs";

const DEFAULT_LOCKFILE = fileURLToPath(new URL("../package-lock.json", import.meta.url));

try {
  const lockfilePath = process.argv[2] ?? DEFAULT_LOCKFILE;
  const lockfile = JSON.parse(readFileSync(lockfilePath, "utf8"));
  const violations = findLockfileViolations(lockfile);
  if (violations.length > 0) {
    console.error(`Lockfile check failed for ${lockfilePath}:`);
    for (const violation of violations) {
      console.error(`  ${violation}`);
    }
    process.exit(1);
  }
  const count = Object.keys(lockfile.packages).length - 1;
  console.log(`Lockfile check passed: ${count} entries.`);
} catch (error) {
  console.error(`Lockfile check failed: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
