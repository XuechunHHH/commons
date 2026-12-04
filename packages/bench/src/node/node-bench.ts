// The Node.js runs: store size and speed, the all-projects page, and two
// writers. Each measurement runs in its own child process.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "@relate/relate";
import type { ProjectSummary } from "../gen/generator.js";
import { type Machine, machine, packageVersion } from "./machine.js";
import { type ChildOutcome, runChild } from "./run-child.js";
import type { WriteProgress } from "./tasks.js";

export const DEFAULT_SEED = 20261204;

export const RESULTS_DIR = fileURLToPath(new URL("../../results", import.meta.url));

/** A run that takes longer than this is recorded as a timeout (LLD-01). */
export const DEFAULT_LIMIT_MINUTES = 20;

export interface Versions {
  relate: string;
  relateWasm: string;
}

export function versions(): Versions {
  return {
    relate: packageVersion("@relate/relate"),
    relateWasm: packageVersion("@relate/relate-wasm"),
  };
}

interface Envelope {
  lld: "LLD-01";
  measuredAt: string;
  machine: Machine;
  versions: Versions;
}

export function envelope(): Envelope {
  return {
    lld: "LLD-01",
    measuredAt: new Date().toISOString(),
    machine: machine(),
    versions: versions(),
  };
}

export function writeResult(outDir: string, name: string, result: object): string {
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, name);
  writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`);
  return path;
}

function readProgress(path: string): WriteProgress[] {
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as WriteProgress);
}

function summaryOf(outcome: ChildOutcome): ProjectSummary | undefined {
  if (outcome.status !== "ok") {
    return undefined;
  }
  const result = outcome.result as { summary?: ProjectSummary };
  return result.summary;
}

/** Question 1 and 2: write a project of `events`, then reopen it and time the queries. */
export async function storeRun(options: {
  workDir: string;
  events: number;
  seed: number;
  limitMs: number;
  /** Also write the same project as a directory store, to compare sizes. */
  compareDirectory: boolean;
}) {
  const path = join(options.workDir, `project-${options.events}.rl`);
  console.log(`store: writing ${options.events} events`);
  const progressPath = join(options.workDir, `project-${options.events}.progress.jsonl`);
  const write = await runChild(
    { kind: "write", path, seed: options.seed, events: options.events, progressPath },
    { limitMs: options.limitMs },
  );
  console.log(`store: write ${write.status} in ${write.elapsedMs} ms`);
  const writeProgress = readProgress(progressPath);
  const summary = summaryOf(write);
  let open: ChildOutcome | { status: "skipped"; reason: string } = {
    status: "skipped",
    reason: "the write did not finish",
  };
  if (summary !== undefined) {
    console.log("store: reopening and running queries");
    open = await runChild({ kind: "open", path, summary }, { limitMs: options.limitMs });
    console.log(`store: open ${open.status} in ${open.elapsedMs} ms`);
  }
  let directoryWrite: ChildOutcome | { status: "skipped" } = { status: "skipped" };
  if (options.compareDirectory) {
    console.log("store: writing the same project as a directory store");
    directoryWrite = await runChild(
      {
        kind: "write",
        path: join(options.workDir, `project-${options.events}-directory`),
        seed: options.seed,
        events: options.events,
      },
      { limitMs: options.limitMs },
    );
  }
  return {
    ...envelope(),
    events: options.events,
    seed: options.seed,
    write,
    writeProgress,
    open,
    directoryWrite,
  };
}

/** Question 2: the all-projects page over `projects` stores. */
export async function projectsRun(options: {
  workDir: string;
  projects: number;
  projectEvents: number;
  seed: number;
  limitMs: number;
}) {
  const paths: string[] = [];
  const writes: ChildOutcome[] = [];
  for (let i = 0; i < options.projects; i++) {
    const path = join(options.workDir, `all-projects-${i}.rl`);
    paths.push(path);
    writes.push(
      await runChild(
        { kind: "write", path, seed: options.seed + i, events: options.projectEvents },
        { limitMs: options.limitMs },
      ),
    );
  }
  console.log(`projects: wrote ${options.projects} stores of ${options.projectEvents} events`);
  const failedWrites = writes.filter((outcome) => outcome.status !== "ok");
  const page =
    failedWrites.length === 0
      ? await runChild({ kind: "projects", paths }, { limitMs: options.limitMs })
      : { status: "skipped", reason: `${failedWrites.length} store writes failed`, failedWrites };
  return {
    ...envelope(),
    projects: options.projects,
    eventsPerProject: options.projectEvents,
    page,
  };
}

/** The time a refused writer keeps retrying its open before giving up. */
export const LEASE_RETRY_MS = 120_000;

/** Question 3: do two writers on one store lose writes? */
export async function concurrencyRun(options: {
  workDir: string;
  writes: number;
  limitMs: number;
}) {
  console.log(`concurrency: two connections, ${options.writes} writes each`);
  const connections = await runChild(
    { kind: "connections", path: join(options.workDir, "connections.rl"), writes: options.writes },
    { limitMs: options.limitMs },
  );

  console.log(`concurrency: two processes, ${options.writes} writes each`);
  const path = join(options.workDir, "processes.rl");
  const writers = await Promise.all(
    [0, 1].map((writer) =>
      runChild(
        { kind: "writer", path, writer, writes: options.writes, retryOpenMs: LEASE_RETRY_MS },
        { limitMs: options.limitMs },
      ),
    ),
  );
  // Both children have exited, so their leases are gone.
  const database = Database.open(path, { readOnly: true });
  const found = Number(
    database.connect().query("MATCH (p:Probe) RETURN count(p) AS n").rows[0]?.n ?? Number.NaN,
  );
  return {
    ...envelope(),
    writesPerWriter: options.writes,
    twoConnectionsOneProcess: connections,
    twoProcesses: {
      writers,
      nodesFound: found,
      lostWrites: 2 * options.writes - found,
    },
  };
}
