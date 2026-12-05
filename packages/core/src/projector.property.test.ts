// Property test: the graph depends only on the set of events, never on their
// arrival order, and applying an event again changes nothing.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Event,
  eventId,
  RETRACTABLE_KINDS,
  type RetractableKind,
  TASK_STATUSES,
} from "./events.js";
import {
  makeEvent,
  makeEventWithId,
  nodeMemoryStore,
  openTestProjector,
  TEST_EPOCH_MS,
} from "./test-support.js";

const MAX_EVENTS = 200;
const MEMBERS = ["ana", "bob", "cy"] as const;
const ENTITY_NAMES = ["tax", "parser", "invoices"] as const;

// An ID no event has, so some references point at events that never arrive.
const DANGLING_ID = "d".repeat(64);

// One abstract operation. `ref` numbers pick an earlier entity of the right
// kind (or the dangling ID), so references are valid but often forward or
// concurrent once the events are shuffled.
const ref = fc.nat({ max: 50 });
const optionalRef = fc.option(ref, { nil: undefined });
const operation = fc.record({
  author: fc.constantFrom(...MEMBERS),
  // A narrow clock range, so equal times and equal clocks are common.
  ms: fc.nat({ max: 20 }),
  counter: fc.nat({ max: 2 }),
  agent: fc.option(fc.constantFrom("claude", "codex"), { nil: undefined }),
  // Extra copies of the event with these signatures. The ID leaves out sig,
  // so the copies are the same event, and must not change the graph.
  sigs: fc.uniqueArray(fc.constantFrom("sig-a", "sig-b", "sig-c"), { maxLength: 2 }),
  op: fc.oneof(
    fc.record({
      k: fc.constant("member"),
      member: fc.constantFrom(...MEMBERS),
      name: fc.string({ minLength: 1, maxLength: 8 }).filter((value) => value.trim().length > 0),
    }),
    fc.record({
      k: fc.constant("fact"),
      text: fc.string({ minLength: 1, maxLength: 12 }).filter((value) => value.trim().length > 0),
      ref: fc.constantFrom("a.md", "b.md", "https://example.com"),
      about: fc.uniqueArray(fc.constantFrom(...ENTITY_NAMES), { maxLength: 2 }),
      task: optionalRef,
      contradicts: optionalRef,
      workItem: optionalRef,
      section: fc.constantFrom("Requirements", "Design"),
    }),
    fc.record({
      k: fc.constant("decision"),
      choice: fc.constantFrom("Postgres", "SQLite", "Relate"),
      supersedes: optionalRef,
      basedOn: optionalRef,
      workItem: optionalRef,
    }),
    fc.record({
      k: fc.constant("open"),
      title: fc.constantFrom("Billing", "Parser"),
      sourced: fc.boolean(),
    }),
    fc.record({ k: fc.constant("rename"), workItem: ref, title: fc.constantFrom("A", "B") }),
    fc.record({ k: fc.constant("renameTask"), task: ref, title: fc.constantFrom("C", "D") }),
    fc.record({
      k: fc.constant("template"),
      template: fc.constantFrom("simple", "feature-work"),
      version: fc.integer({ min: 1, max: 3 }),
    }),
    fc.record({
      k: fc.constant("close"),
      workItem: ref,
      moves: fc.array(fc.record({ task: ref, to: ref }), { maxLength: 2 }),
    }),
    fc.record({
      k: fc.constant("task"),
      title: fc.constantFrom("Retries", "Speed"),
      workItem: optionalRef,
    }),
    fc.record({ k: fc.constant("status"), task: ref, status: fc.constantFrom(...TASK_STATUSES) }),
    fc.record({ k: fc.constant("claim"), task: ref, minutes: fc.integer({ min: 1, max: 60 }) }),
    fc.record({ k: fc.constant("release"), claim: ref }),
    fc.record({
      k: fc.constant("handoff"),
      task: ref,
      to: fc.option(fc.constantFrom(...MEMBERS), { nil: undefined }),
    }),
    fc.record({
      k: fc.constant("retract"),
      target: ref,
      // Sometimes the wrong kind for the target, which must have no effect.
      targetKind: fc.constantFrom(...RETRACTABLE_KINDS),
    }),
    // An event of a newer schema version: stored, never projected.
    fc.record({ k: fc.constant("future"), title: fc.constantFrom("Later", "Soon") }),
  ),
});

type Operation = typeof operation extends fc.Arbitrary<infer T> ? T : never;

type Pools = Record<"fact" | "decision" | "workItem" | "task" | "claim" | "any", string[]>;

// The kind of event each ID came from, so a retraction can name it.
const KIND_OF = new Map<string, string>();

function pick(pool: string[], index: number): string {
  // One slot past the end stands for an event that never arrives.
  return index % (pool.length + 1) === pool.length
    ? DANGLING_ID
    : (pool[index % (pool.length + 1)] ?? DANGLING_ID);
}

function optionalPick(pool: string[], index: number | undefined): string | undefined {
  return index === undefined ? undefined : pick(pool, index);
}

function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

// Turns abstract operations into valid events with real IDs.
async function materialize(operations: Operation[]): Promise<Event[]> {
  const pools: Pools = { fact: [], decision: [], workItem: [], task: [], claim: [], any: [] };
  const events: Event[] = [];
  for (const { author, ms, counter, agent, sigs, op } of operations) {
    const options = { author, ms: TEST_EPOCH_MS + ms, counter, agent };
    let made: { event: Event; id: string };
    let pool: keyof Pools | undefined;
    switch (op.k) {
      case "member":
        made = await makeEventWithId("MemberAdded", { member: op.member, name: op.name }, options);
        break;
      case "fact":
        made = await makeEventWithId(
          "FactAdded",
          withoutUndefined({
            text: op.text,
            sources: [{ kind: "file" as const, ref: op.ref }],
            about: op.about.length > 0 ? op.about : undefined,
            task: optionalPick(pools.task, op.task),
            contradicts:
              op.contradicts === undefined ? undefined : [pick(pools.fact, op.contradicts)],
            workItem: optionalPick(pools.workItem, op.workItem),
            section: op.workItem === undefined ? undefined : op.section,
          }),
          options,
        );
        pool = "fact";
        break;
      case "decision":
        made = await makeEventWithId(
          "DecisionMade",
          withoutUndefined({
            choice: op.choice,
            reason: "Because",
            supersedes:
              op.supersedes === undefined ? undefined : [pick(pools.decision, op.supersedes)],
            basedOn: op.basedOn === undefined ? undefined : [pick(pools.fact, op.basedOn)],
            workItem: optionalPick(pools.workItem, op.workItem),
          }),
          options,
        );
        pool = "decision";
        break;
      case "open":
        made = await makeEventWithId(
          "WorkItemOpened",
          withoutUndefined({
            title: op.title,
            source: op.sourced ? { kind: "file" as const, ref: "a.md" } : undefined,
          }),
          options,
        );
        pool = "workItem";
        break;
      case "rename":
        made = await makeEventWithId(
          "WorkItemRenamed",
          { workItem: pick(pools.workItem, op.workItem), title: op.title },
          options,
        );
        break;
      case "renameTask":
        made = await makeEventWithId(
          "TaskRenamed",
          { task: pick(pools.task, op.task), title: op.title },
          options,
        );
        break;
      case "template":
        made = await makeEventWithId(
          "TemplateChosen",
          { template: op.template, version: op.version },
          options,
        );
        break;
      case "close": {
        const workItem = pick(pools.workItem, op.workItem);
        const moves = new Map<string, string>();
        for (const move of op.moves) {
          const to = pick(pools.workItem, move.to);
          if (to !== workItem) {
            moves.set(pick(pools.task, move.task), to);
          }
        }
        made = await makeEventWithId(
          "WorkItemClosed",
          { workItem, moves: [...moves].map(([task, to]) => ({ task, to })) },
          options,
        );
        break;
      }
      case "task":
        made = await makeEventWithId(
          "TaskCreated",
          withoutUndefined({
            title: op.title,
            workItem: optionalPick(pools.workItem, op.workItem),
          }),
          options,
        );
        pool = "task";
        break;
      case "status":
        made = await makeEventWithId(
          "TaskStatusChanged",
          { task: pick(pools.task, op.task), status: op.status },
          options,
        );
        break;
      case "claim":
        made = await makeEventWithId(
          "Claimed",
          { task: pick(pools.task, op.task), until: TEST_EPOCH_MS + ms + op.minutes * 60_000 },
          options,
        );
        pool = "claim";
        break;
      case "release":
        made = await makeEventWithId("Released", { claim: pick(pools.claim, op.claim) }, options);
        break;
      case "handoff":
        made = await makeEventWithId(
          "HandedOff",
          withoutUndefined({
            task: pick(pools.task, op.task),
            done: "Some",
            remaining: "Rest",
            to: op.to,
          }),
          options,
        );
        break;
      case "retract": {
        const target = pick(pools.any, op.target);
        const kind = KIND_OF.get(target);
        const targetKind: RetractableKind = (RETRACTABLE_KINDS as readonly string[]).includes(
          kind ?? "",
        )
          ? (kind as RetractableKind)
          : op.targetKind;
        made = await makeEventWithId(
          "Retracted",
          { target, targetKind: op.target % 3 === 0 ? op.targetKind : targetKind, reason: "Wrong" },
          options,
        );
        break;
      }
      case "future": {
        const event = { ...makeEvent("TaskCreated", { title: op.title }, options), v: 2 };
        made = { event: event as unknown as Event, id: await eventId(event as unknown as Event) };
        break;
      }
    }
    if (pool !== undefined) {
      pools[pool].push(made.id);
    }
    pools.any.push(made.id);
    KIND_OF.set(made.id, made.event.kind);
    events.push(made.event);
    for (const sig of sigs) {
      events.push({ ...made.event, sig });
    }
  }
  return events;
}

// A small seeded generator (mulberry32), so a failing order can be replayed.
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function shuffle<T>(items: readonly T[], seed: number): T[] {
  const next = random(seed);
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy;
}

function batches<T>(items: readonly T[], seed: number): T[][] {
  const next = random(seed);
  const result: T[][] = [];
  for (let start = 0; start < items.length; ) {
    const size = 1 + Math.floor(next() * 20);
    result.push(items.slice(start, start + size));
    start += size;
  }
  return result;
}

describe("Projector properties", () => {
  it("builds the same graph from the same events in any order, and ignores repeats", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(operation, { maxLength: MAX_EVENTS, size: "max" }),
        fc.integer(),
        fc.integer(),
        async (operations, seedA, seedB) => {
          const events = await materialize(operations);

          // One event per call, in one random order.
          const one = await openTestProjector(nodeMemoryStore());
          for (const event of shuffle(events, seedA)) {
            await one.apply(event);
          }

          // Random batches, in another random order.
          const two = await openTestProjector(nodeMemoryStore());
          for (const batch of batches(shuffle(events, seedB), seedB)) {
            await two.apply(batch);
          }

          // Every event applied twice.
          const twice = await openTestProjector(nodeMemoryStore());
          for (const event of shuffle(events, seedA)) {
            await twice.apply(event);
            await twice.apply(event);
          }

          const expected = await one.dump();
          expect(await two.dump()).toBe(expected);
          expect(await twice.dump()).toBe(expected);
          expect(await one.disagreements(TEST_EPOCH_MS)).toEqual(
            await two.disagreements(TEST_EPOCH_MS),
          );
          // Rebuilding from the Event nodes gives the same graph again.
          await two.rebuild();
          expect(await two.dump()).toBe(expected);
        },
      ),
      { numRuns: 30 },
    );
  }, 120_000);
});
