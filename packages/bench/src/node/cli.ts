// npm run bench -w packages/bench -- --events 100000
// Writes results/node-<events>.json. --projects adds node-all-projects.json and
// --concurrency adds node-concurrency.json.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  concurrencyRun,
  DEFAULT_LIMIT_MINUTES,
  DEFAULT_SEED,
  projectsRun,
  RESULTS_DIR,
  storeRun,
  writeResult,
} from "./node-bench.js";

const { values } = parseArgs({
  options: {
    events: { type: "string", multiple: true, default: [] },
    concurrency: { type: "boolean", default: false },
    projects: { type: "boolean", default: false },
    writes: { type: "string", default: "10000" },
    "project-count": { type: "string", default: "20" },
    "project-events": { type: "string", default: "10000" },
    seed: { type: "string", default: String(DEFAULT_SEED) },
    out: { type: "string", default: RESULTS_DIR },
    "limit-minutes": { type: "string", default: String(DEFAULT_LIMIT_MINUTES) },
    keep: { type: "boolean", default: false },
    "compare-directory": { type: "boolean", default: false },
  },
});

function positiveInteger(name: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`--${name} must be a positive integer, got ${value}`);
  }
  return parsed;
}

const seed = positiveInteger("seed", values.seed);
const limitMs = positiveInteger("limit-minutes", values["limit-minutes"]) * 60_000;
const workDir = mkdtempSync(join(tmpdir(), "commons-bench-"));

try {
  for (const events of values.events.map((value) => positiveInteger("events", value))) {
    const result = await storeRun({
      workDir,
      events,
      seed,
      limitMs,
      compareDirectory: values["compare-directory"],
    });
    console.log(`wrote ${writeResult(values.out, `node-${events}.json`, result)}`);
  }
  if (values.projects) {
    const result = await projectsRun({
      workDir,
      projects: positiveInteger("project-count", values["project-count"]),
      projectEvents: positiveInteger("project-events", values["project-events"]),
      seed,
      limitMs,
    });
    console.log(`wrote ${writeResult(values.out, "node-all-projects.json", result)}`);
  }
  if (values.concurrency) {
    const result = await concurrencyRun({
      workDir,
      writes: positiveInteger("writes", values.writes),
      limitMs,
    });
    console.log(`wrote ${writeResult(values.out, "node-concurrency.json", result)}`);
  }
} finally {
  if (values.keep) {
    console.log(`kept the stores in ${workDir}`);
  } else {
    rmSync(workDir, { recursive: true, force: true });
  }
}
