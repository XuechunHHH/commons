// Counts the repo's tests by running them, for the video's evidence beat, and
// the terminal agents `commons run` knows. Writes video/tests.json.
//
//   npx tsc -b && node video/test_count.mjs

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KNOWN_AGENTS } from "../apps/daemon/dist/acp/launch.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const dir = mkdtempSync(join(tmpdir(), "commons-tests-"));
try {
  const report = join(dir, "vitest.json");
  try {
    execFileSync("npx", ["vitest", "run", "--reporter=json", `--outputFile=${report}`], {
      cwd: ROOT,
      stdio: "ignore",
    });
  } catch {
    // A failing test exits non-zero; the report still says how many passed and failed.
  }
  const r = JSON.parse(readFileSync(report, "utf8"));
  const out = {
    measuredAt: new Date().toISOString(),
    passed: r.numPassedTests,
    failed: r.numFailedTests,
    skipped: r.numPendingTests + r.numTodoTests,
    files: r.numTotalTestSuites,
    agents: KNOWN_AGENTS.map((agent) => agent.name),
  };
  writeFileSync(join(HERE, "tests.json"), `${JSON.stringify(out, null, 2)}\n`);
  console.log(
    `${out.passed} tests passed, ${out.failed} failed, ${out.agents.length} known agents`,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
