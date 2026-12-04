import { describe, expect, it } from "vitest";
import { batchStatements } from "./cypher.js";
import {
  createGenerator,
  EMBEDDING_DIMENSIONS,
  firstEvents,
  LONG_CHAIN_DECISIONS,
} from "./generator.js";

const SEED = 42;

describe("generator", () => {
  it("gives the same first 100 events for the same seed", () => {
    expect(firstEvents(SEED, 100)).toEqual(firstEvents(SEED, 100));
  });

  it("gives different events for a different seed", () => {
    expect(firstEvents(SEED, 100)).not.toEqual(firstEvents(SEED + 1, 100));
  });

  it("does not depend on the batch size", () => {
    const events = (size: number) =>
      [...createGenerator({ seed: SEED, events: 500 }).batches(size)].flat();
    expect(events(7)).toEqual(events(500));
  });

  it("keeps the proportions of a busy project", () => {
    const generator = createGenerator({ seed: SEED, events: 20_000 });
    for (const _ of generator.batches(1_000)) {
      // drain
    }
    const { counts, events } = generator.summary();
    const share = (n: number) => n / events;
    expect(share(counts.FactAdded)).toBeCloseTo(0.6, 1);
    expect(share(counts.DecisionMade)).toBeCloseTo(0.15, 1);
    const taskEvents =
      counts.WorkItemOpened +
      counts.WorkItemClosed +
      counts.TaskCreated +
      counts.TaskStatusChanged +
      counts.Claimed;
    expect(share(taskEvents)).toBeCloseTo(0.25, 1);
  });

  it("builds one SUPERSEDES chain of the full length at 1,000 events", () => {
    const generator = createGenerator({ seed: SEED, events: 1_000 });
    const decisions = [...generator.batches(1_000)]
      .flat()
      .filter((event) => event.kind === "DecisionMade");
    const summary = generator.summary();
    expect(summary.longChainDecisions).toBe(LONG_CHAIN_DECISIONS);
    const supersedes = new Map(decisions.map((d) => [d.decision, d.supersedes]));
    let hops = 0;
    for (let at = supersedes.get(summary.longChainHead); at; at = supersedes.get(at)) {
      hops++;
    }
    expect(hops).toBe(LONG_CHAIN_DECISIONS - 1);
  });

  it("gives facts unit-length embeddings of the model's size", () => {
    const fact = firstEvents(SEED, 100).find((event) => event.kind === "FactAdded");
    if (fact?.kind !== "FactAdded") {
      throw new Error("expected a fact in the first 100 events");
    }
    expect(fact.embedding).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(Math.hypot(...fact.embedding)).toBeCloseTo(1, 6);
  });

  it("turns a batch into statements that never bind an empty row list", () => {
    for (const statement of batchStatements(firstEvents(SEED, 100))) {
      expect((statement.params.rows as unknown[]).length).toBeGreaterThan(0);
    }
  });
});
