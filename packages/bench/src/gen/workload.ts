// The workload both runtimes share: write a generated project, then time the
// queries. A runtime plugs in through GraphStore.

import {
  batchStatements,
  benchQueries,
  COUNT_NODES,
  COUNT_RELATIONSHIPS,
  type Statement,
  setupStatements,
  WRITE_BATCH_EVENTS,
} from "./cypher.js";
import { createGenerator, EMBEDDING_DIMENSIONS, type ProjectSummary } from "./generator.js";
import { fixedQueryVector, round, type Timing, timeRepeated } from "./timing.js";

export type Row = Record<string, unknown>;

export interface GraphStore {
  run(statement: Statement): Row[];
  /** Runs `body` in one transaction where the runtime has them, else statement by statement. */
  transaction(body: () => void): void;
}

export interface WriteResult {
  events: number;
  batches: number;
  writeMs: number;
  /** Time spent running statements, summed over the batches. */
  statementMs: number;
  /** Time spent committing, summed over the batches (zero where the runtime has no transactions). */
  commitMs: number;
  eventsPerSecond: number;
  summary: ProjectSummary;
}

/** Running totals passed to onProgress after each batch. */
export interface WriteTotals {
  written: number;
  statementMs: number;
  commitMs: number;
}

export function writeProject(
  store: GraphStore,
  options: { seed: number; events: number; onProgress?: (totals: WriteTotals) => void },
): WriteResult {
  const generator = createGenerator({ seed: options.seed, events: options.events });
  for (const statement of setupStatements()) {
    store.run(statement);
  }
  const start = performance.now();
  let written = 0;
  let batches = 0;
  let statementMs = 0;
  let commitMs = 0;
  for (const batch of generator.batches(WRITE_BATCH_EVENTS)) {
    const statements = batchStatements(batch);
    const transactionStart = performance.now();
    let bodyMs = 0;
    store.transaction(() => {
      const bodyStart = performance.now();
      for (const statement of statements) {
        store.run(statement);
      }
      bodyMs = performance.now() - bodyStart;
    });
    statementMs += bodyMs;
    // Whatever the transaction took beyond its statements: begin and commit.
    commitMs += performance.now() - transactionStart - bodyMs;
    written += batch.length;
    batches++;
    options.onProgress?.({ written, statementMs, commitMs });
  }
  const writeMs = performance.now() - start;
  return {
    events: written,
    batches,
    writeMs: round(writeMs),
    statementMs: round(statementMs),
    commitMs: round(commitMs),
    eventsPerSecond: Math.round((written / writeMs) * 1000),
    summary: generator.summary(),
  };
}

export interface QueryResult {
  description: string;
  rows: number;
  timing: Timing;
}

export function runQueries(
  store: GraphStore,
  summary: ProjectSummary,
): Record<string, QueryResult> {
  const results: Record<string, QueryResult> = {};
  for (const query of benchQueries(summary, fixedQueryVector(EMBEDDING_DIMENSIONS))) {
    let rows = 0;
    const timing = timeRepeated(() => {
      rows = store.run(query.statement).length;
    });
    results[query.name] = { description: query.description, rows, timing };
  }
  return results;
}

export function countGraph(store: GraphStore): { nodes: number; relationships: number } {
  const nodes = Number(store.run(COUNT_NODES)[0]?.nodes ?? Number.NaN);
  const relationships = Number(store.run(COUNT_RELATIONSHIPS)[0]?.relationships ?? Number.NaN);
  return { nodes, relationships };
}
