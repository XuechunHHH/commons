// The measurements that run in a child process, so each one starts with a
// clean heap and its memory and crashes are its own.

import { appendFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Connection, RelateError } from "@relate/relate";
import { PROJECT_OVERVIEW } from "../gen/cypher.js";
import type { ProjectSummary } from "../gen/generator.js";
import { round, timeRepeated } from "../gen/timing.js";
import { countGraph, type GraphStore, runQueries, writeProject } from "../gen/workload.js";
import { rssMiB } from "./machine.js";
import { openStore } from "./relate-store.js";

export type Task =
  | { kind: "write"; path: string; seed: number; events: number; progressPath?: string }
  | { kind: "open"; path: string; summary: ProjectSummary }
  | { kind: "projects"; paths: string[] }
  | { kind: "connections"; path: string; writes: number }
  | { kind: "writer"; path: string; writer: number; writes: number; retryOpenMs: number };

export function errorCode(error: unknown): string {
  if (error instanceof RelateError) {
    return error.code ?? `RelateError(${error.stage ?? "unknown"})`;
  }
  return error instanceof Error ? error.name : "unknown";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Bytes on disk of a single-file store, or of every file in a directory store. */
export function storeBytes(path: string): number {
  const stats = statSync(path);
  if (!stats.isDirectory()) {
    return stats.size;
  }
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .reduce((sum, entry) => sum + statSync(join(entry.parentPath, entry.name)).size, 0);
}

/** How often a write appends a progress line, so a timed-out run still shows how far it got. */
export const PROGRESS_EVERY_EVENTS = 50_000;

export interface WriteProgress {
  written: number;
  elapsedMs: number;
  statementMs: number;
  commitMs: number;
  rssMiB: number;
  storeBytes: number;
}

function write(task: Extract<Task, { kind: "write" }>) {
  const opened = openStore(task.path);
  let peakRssMiB = rssMiB();
  const start = performance.now();
  const result = writeProject(opened.store, {
    seed: task.seed,
    events: task.events,
    onProgress: ({ written, statementMs, commitMs }) => {
      const rss = rssMiB();
      peakRssMiB = Math.max(peakRssMiB, rss);
      // Written synchronously, because the write loop never yields to the event loop.
      if (task.progressPath !== undefined && written % PROGRESS_EVERY_EVENTS === 0) {
        const line: WriteProgress = {
          written,
          elapsedMs: Math.round(performance.now() - start),
          statementMs: Math.round(statementMs),
          commitMs: Math.round(commitMs),
          rssMiB: rss,
          storeBytes: storeBytes(task.path),
        };
        appendFileSync(task.progressPath, `${JSON.stringify(line)}\n`);
      }
    },
  });
  const checkpointStart = performance.now();
  opened.database.checkpoint();
  const checkpointMs = performance.now() - checkpointStart;
  peakRssMiB = Math.max(peakRssMiB, rssMiB());
  return {
    ...result,
    checkpointMs: round(checkpointMs),
    peakRssMiB,
    storeBytes: storeBytes(task.path),
    graph: countGraph(opened.store),
  };
}

function open(task: Extract<Task, { kind: "open" }>) {
  const rssBeforeMiB = rssMiB();
  const opened = openStore(task.path);
  const rssAfterOpenMiB = rssMiB();
  const graph = countGraph(opened.store);
  const queries = runQueries(opened.store, task.summary);
  return {
    openMs: round(opened.openMs),
    rssBeforeMiB,
    rssAfterOpenMiB,
    rssAfterQueriesMiB: rssMiB(),
    graph,
    queries,
  };
}

function projects(task: Extract<Task, { kind: "projects" }>) {
  const rssBeforeMiB = rssMiB();
  const start = performance.now();
  const stores = task.paths.map((path) => openStore(path, { readOnly: true }));
  const openAllMs = performance.now() - start;
  const rssAfterOpenMiB = rssMiB();
  let rows: Record<string, unknown>[] = [];
  const page = timeRepeated(() => {
    rows = stores.map((opened) => opened.store.run(PROJECT_OVERVIEW)[0] ?? {});
  });
  return {
    stores: stores.length,
    openAllMs: round(openAllMs),
    slowestOpenMs: round(Math.max(...stores.map((opened) => opened.openMs))),
    rssBeforeMiB,
    rssAfterOpenMiB,
    page,
    firstProject: rows[0] ?? null,
  };
}

const PROBE_CREATE = "CREATE (:Probe {writer: $writer, n: $n})";
const MAX_RETRIES = 5;

interface WriterTally {
  attempted: number;
  acknowledged: number;
  retries: number;
  errors: Record<string, number>;
}

function newTally(): WriterTally {
  return { attempted: 0, acknowledged: 0, retries: 0, errors: {} };
}

function countError(tally: WriterTally, error: unknown): void {
  const code = errorCode(error);
  tally.errors[code] = (tally.errors[code] ?? 0) + 1;
}

/** Two connections on one database in one process, writing at the same time. */
async function connections(task: Extract<Task, { kind: "connections" }>) {
  const opened = openStore(task.path);
  const second = opened.database.connect();
  const connectionsList = [opened.connection, second];
  const tallies = connectionsList.map(() => newTally());

  // Each connection runs its statements on koffi's worker thread, so the two
  // loops overlap inside the engine.
  const start = performance.now();
  await Promise.all(
    connectionsList.map(async (connection, writer) => {
      const tally = tallies[writer] ?? newTally();
      for (let n = 0; n < task.writes; n++) {
        tally.attempted++;
        for (let attempt = 0; ; attempt++) {
          try {
            await connection.queryAsync(PROBE_CREATE, { writer, n });
            tally.acknowledged++;
            break;
          } catch (error) {
            countError(tally, error);
            if (error instanceof RelateError && error.retryable && attempt < MAX_RETRIES) {
              tally.retries++;
              continue;
            }
            break;
          }
        }
      }
    }),
  );
  const elapsedMs = performance.now() - start;
  const found = Number(
    opened.store.run({ cypher: "MATCH (p:Probe) RETURN count(p) AS n", params: {} })[0]?.n,
  );
  const distinct = Number(
    opened.store.run({
      cypher: "MATCH (p:Probe) RETURN count(DISTINCT [p.writer, p.n]) AS n",
      params: {},
    })[0]?.n,
  );

  // The same two connections, but each write in an explicit transaction that
  // overlaps the other connection's transaction.
  const interleaved = connectionsList.map(() => newTally());
  for (let n = 0; n < task.writes; n++) {
    for (const [writer, connection] of connectionsList.entries()) {
      (interleaved[writer] ?? newTally()).attempted++;
      connection.begin();
      connection.query(PROBE_CREATE, { writer: writer + 2, n });
    }
    for (const [writer, connection] of connectionsList.entries()) {
      const tally = interleaved[writer] ?? newTally();
      try {
        connection.commit();
        tally.acknowledged++;
      } catch (error) {
        countError(tally, error);
        connection.rollback();
      }
    }
  }
  const interleavedFound = Number(
    opened.store.run({
      cypher: "MATCH (p:Probe) WHERE p.writer >= 2 RETURN count(p) AS n",
      params: {},
    })[0]?.n,
  );
  return {
    autoCommitAsync: {
      writers: 2,
      writesPerWriter: task.writes,
      elapsedMs: round(elapsedMs),
      tallies,
      nodesFound: found,
      distinctFound: distinct,
      lostWrites: 2 * task.writes - found,
    },
    overlappingTransactions: {
      writers: 2,
      writesPerWriter: task.writes,
      tallies: interleaved,
      nodesFound: interleavedFound,
      lostWrites: 2 * task.writes - interleavedFound,
    },
    sameNodeUpdates: sameNodeUpdates(opened.store, connectionsList, task.writes),
  };
}

/**
 * Both connections read one counter, then both write it back plus one, in
 * overlapping transactions: the lost-update case. A refused commit retries.
 */
function sameNodeUpdates(
  store: GraphStore,
  connectionsList: readonly Connection[],
  rounds: number,
) {
  store.run({ cypher: "CREATE (:Counter {id: 'shared', n: 0})", params: {} });
  const read = "MATCH (c:Counter {id: 'shared'}) RETURN c.n AS n";
  const write = "MATCH (c:Counter {id: 'shared'}) SET c.n = $n";
  const errors: Record<string, number> = {};
  let conflicts = 0;
  let retries = 0;
  let gaveUp = 0;
  const pending = new Set(connectionsList);
  for (let round = 0; round < rounds; round++) {
    for (const connection of connectionsList) {
      pending.add(connection);
    }
    for (let attempt = 0; pending.size > 0; attempt++) {
      // Every pending connection reads before any of them writes.
      const seen = new Map<Connection, number>();
      for (const connection of pending) {
        connection.begin();
        seen.set(connection, Number(connection.query(read).rows[0]?.n));
      }
      for (const connection of [...pending]) {
        try {
          connection.query(write, { n: (seen.get(connection) ?? Number.NaN) + 1 });
          connection.commit();
          pending.delete(connection);
        } catch (error) {
          const code = errorCode(error);
          errors[code] = (errors[code] ?? 0) + 1;
          conflicts++;
          rollbackQuietly(connection);
          if (!(error instanceof RelateError && error.retryable) || attempt >= MAX_RETRIES) {
            gaveUp++;
            pending.delete(connection);
          } else {
            retries++;
          }
        }
      }
    }
  }
  const final = Number(store.run({ cypher: read, params: {} })[0]?.n);
  return {
    rounds,
    expected: rounds * connectionsList.length,
    final,
    conflicts,
    retries,
    gaveUp,
    errors,
    lostUpdates: rounds * connectionsList.length - gaveUp - final,
  };
}

function rollbackQuietly(connection: Connection): void {
  try {
    connection.rollback();
  } catch {
    // A failed commit may already have ended the transaction.
  }
}

/** One of two processes writing to the same store file. */
async function writer(task: Extract<Task, { kind: "writer" }>) {
  const refusals: Record<string, number> = {};
  let firstRefusal: string | null = null;
  const start = performance.now();
  let opened: ReturnType<typeof openStore> | undefined;
  while (opened === undefined) {
    try {
      opened = openStore(task.path);
    } catch (error) {
      const code = errorCode(error);
      refusals[code] = (refusals[code] ?? 0) + 1;
      firstRefusal ??= errorMessage(error);
      if (performance.now() - start > task.retryOpenMs) {
        return { writer: task.writer, opened: false, refusals, firstRefusal, tally: newTally() };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  const waitedMs = performance.now() - start;
  const tally = newTally();
  for (let n = 0; n < task.writes; n++) {
    tally.attempted++;
    try {
      opened.store.run({ cypher: PROBE_CREATE, params: { writer: task.writer, n } });
      tally.acknowledged++;
    } catch (error) {
      countError(tally, error);
    }
  }
  return {
    writer: task.writer,
    opened: true,
    waitedForLeaseMs: round(waitedMs),
    refusals,
    firstRefusal,
    tally,
  };
}

export async function runTask(task: Task): Promise<unknown> {
  switch (task.kind) {
    case "write":
      return write(task);
    case "open":
      return open(task);
    case "projects":
      return projects(task);
    case "connections":
      return connections(task);
    case "writer":
      return writer(task);
  }
}
