// A deterministic generator of project events, in the proportions of a busy
// project: about 60% facts, 15% decisions, and 25% work item and task events.
// The same seed and event count always give the same events.

import { createRandom } from "./random.js";

/** Dimensions of the all-MiniLM-L6-v2 embedding the product plans to use. */
export const EMBEDDING_DIMENSIONS = 384;

/** Decisions in the one long SUPERSEDES chain, so the chain is this minus one hops deep. */
export const LONG_CHAIN_DECISIONS = 51;

export const MEMBER_COUNT = 4;
export const ENTITY_COUNT = 200;

/** Milliseconds between two consecutive events. */
export const EVENT_SPACING_MS = 30_000;

/** The time of the first event: 2026-11-01T00:00:00Z. */
export const PROJECT_START_MS = Date.UTC(2026, 10, 1);

const RECENT_WINDOW = 1_000;

// Cumulative thresholds for the event kinds after the members join.
const FACT_SHARE = 0.6;
const DECISION_SHARE = 0.15;
const WORK_ITEM_OPENED_SHARE = 0.02;
const WORK_ITEM_CLOSED_SHARE = 0.01;
const TASK_CREATED_SHARE = 0.08;
const TASK_STATUS_SHARE = 0.1;
// The rest, about 4%, are claims.

export const TASK_STATUSES = ["todo", "doing", "review", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

const WORDS = [
  "billing",
  "invoice",
  "stripe",
  "pdf",
  "render",
  "queue",
  "retry",
  "webhook",
  "schema",
  "migration",
  "latency",
  "cache",
  "token",
  "customer",
  "refund",
  "tax",
  "currency",
  "ledger",
  "export",
  "report",
  "deadline",
  "review",
  "test",
  "deploy",
  "rollback",
  "alert",
  "budget",
  "vendor",
  "contract",
  "api",
] as const;

const SOURCE_KINDS = ["commit", "url", "command", "said"] as const;

interface EventBase {
  id: string;
  at: number;
  author: string;
}

export type BenchEvent =
  | (EventBase & { kind: "MemberJoined"; key: string; name: string })
  | (EventBase & {
      kind: "FactAdded";
      fact: string;
      text: string;
      scope: string;
      about: string;
      sourceKind: string;
      sourceRef: string;
      embedding: number[];
    })
  | (EventBase & {
      kind: "DecisionMade";
      decision: string;
      choice: string;
      reason: string;
      supersedes: string | null;
      basedOn: string[];
      workItem: string | null;
    })
  | (EventBase & { kind: "WorkItemOpened"; workItem: string; title: string })
  | (EventBase & { kind: "WorkItemClosed"; workItem: string })
  | (EventBase & { kind: "TaskCreated"; task: string; workItem: string; title: string })
  | (EventBase & { kind: "TaskStatusChanged"; task: string; status: TaskStatus })
  | (EventBase & { kind: "Claimed"; task: string; until: number });

export type EventKind = BenchEvent["kind"];

export interface ProjectSummary {
  events: number;
  counts: Record<EventKind, number>;
  /** The newest decision of the long chain. */
  longChainHead: string;
  /** Decisions in the long chain, which may be fewer than LONG_CHAIN_DECISIONS in a tiny project. */
  longChainDecisions: number;
  /** The time of the middle event, used for "as of" queries. */
  midpointAt: number;
}

export interface ProjectGenerator {
  /** Yields the events in order, in lists of at most `size`. */
  batches(size: number): Generator<BenchEvent[]>;
  /** Valid once batches() has finished. */
  summary(): ProjectSummary;
}

export function memberKey(index: number): string {
  return `member-${index}`;
}

export function entityName(index: number): string {
  return `entity-${index}`;
}

export function createGenerator(options: { seed: number; events: number }): ProjectGenerator {
  const { seed, events } = options;
  if (!Number.isInteger(events) || events < MEMBER_COUNT + 1) {
    throw new Error(`events must be an integer of at least ${MEMBER_COUNT + 1}`);
  }
  const random = createRandom(seed);
  const counts: Record<EventKind, number> = {
    MemberJoined: 0,
    FactAdded: 0,
    DecisionMade: 0,
    WorkItemOpened: 0,
    WorkItemClosed: 0,
    TaskCreated: 0,
    TaskStatusChanged: 0,
    Claimed: 0,
  };
  const facts: string[] = [];
  const tasks: string[] = [];
  const openWorkItems: string[] = [];
  const chainHeads: string[] = [];
  let longChainHead = "";
  let longChainDecisions = 0;
  let workItemSeq = 0;
  let done = false;

  const sentence = (words: number): string => {
    const parts: string[] = [];
    for (let i = 0; i < words; i++) {
      parts.push(random.pick(WORDS));
    }
    return parts.join(" ");
  };

  const embedding = (): number[] => {
    const values = new Array<number>(EMBEDDING_DIMENSIONS);
    let norm = 0;
    for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
      const value = random.next() * 2 - 1;
      values[i] = value;
      norm += value * value;
    }
    const scale = 1 / Math.sqrt(norm);
    for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
      values[i] = (values[i] ?? 0) * scale;
    }
    return values;
  };

  const recent = (items: readonly string[]): string =>
    random.pick(items.length > RECENT_WINDOW ? items.slice(-RECENT_WINDOW) : items);

  const openWorkItem = (base: EventBase): BenchEvent => {
    const workItem = `w${workItemSeq++}`;
    openWorkItems.push(workItem);
    return { ...base, kind: "WorkItemOpened", workItem, title: sentence(4) };
  };

  const decide = (base: EventBase): BenchEvent => {
    const decision = `d${counts.DecisionMade}`;
    let supersedes: string | null = null;
    // Every second decision extends the long chain until it is long enough.
    if (longChainDecisions < LONG_CHAIN_DECISIONS && counts.DecisionMade % 2 === 0) {
      supersedes = longChainHead === "" ? null : longChainHead;
      longChainHead = decision;
      longChainDecisions++;
    } else if (chainHeads.length > 0 && random.next() < 0.5) {
      const index = random.int(chainHeads.length);
      supersedes = chainHeads[index] ?? null;
      chainHeads[index] = decision;
    } else {
      chainHeads.push(decision);
    }
    const basedOn: string[] = [];
    const basedOnCount = facts.length === 0 ? 0 : 1 + random.int(3);
    for (let i = 0; i < basedOnCount; i++) {
      basedOn.push(recent(facts));
    }
    const workItem =
      openWorkItems.length > 0 && random.next() < 0.5 ? random.pick(openWorkItems) : null;
    return {
      ...base,
      kind: "DecisionMade",
      decision,
      choice: sentence(5),
      reason: sentence(10),
      supersedes,
      basedOn,
      workItem,
    };
  };

  const next = (index: number): BenchEvent => {
    const base: EventBase = {
      id: `e${index}`,
      at: PROJECT_START_MS + index * EVENT_SPACING_MS,
      author: memberKey(index < MEMBER_COUNT ? index : random.int(MEMBER_COUNT)),
    };
    if (index < MEMBER_COUNT) {
      return { ...base, kind: "MemberJoined", key: base.author, name: `Member ${index}` };
    }
    const roll = random.next();
    let edge = FACT_SHARE;
    if (roll < edge) {
      const fact = `f${counts.FactAdded}`;
      facts.push(fact);
      return {
        ...base,
        kind: "FactAdded",
        fact,
        text: sentence(12),
        scope: random.next() < 0.9 ? "project" : "private",
        about: entityName(random.int(ENTITY_COUNT)),
        sourceKind: random.pick(SOURCE_KINDS),
        sourceRef: `ref-${index}`,
        embedding: embedding(),
      };
    }
    edge += DECISION_SHARE;
    if (roll < edge) {
      return decide(base);
    }
    edge += WORK_ITEM_OPENED_SHARE;
    if (roll < edge || openWorkItems.length === 0) {
      return openWorkItem(base);
    }
    edge += WORK_ITEM_CLOSED_SHARE;
    if (roll < edge && openWorkItems.length > 1) {
      const workItem = openWorkItems.splice(random.int(openWorkItems.length), 1)[0] ?? "";
      return { ...base, kind: "WorkItemClosed", workItem };
    }
    edge += TASK_CREATED_SHARE;
    if (roll < edge || tasks.length === 0) {
      const task = `t${counts.TaskCreated}`;
      tasks.push(task);
      return {
        ...base,
        kind: "TaskCreated",
        task,
        workItem: random.pick(openWorkItems),
        title: sentence(6),
      };
    }
    edge += TASK_STATUS_SHARE;
    if (roll < edge) {
      return {
        ...base,
        kind: "TaskStatusChanged",
        task: recent(tasks),
        status: random.pick(TASK_STATUSES),
      };
    }
    return {
      ...base,
      kind: "Claimed",
      task: recent(tasks),
      until: base.at + 4 * 60 * 60 * 1000,
    };
  };

  function* batches(size: number): Generator<BenchEvent[]> {
    if (!Number.isInteger(size) || size < 1) {
      throw new Error("batch size must be a positive integer");
    }
    let batch: BenchEvent[] = [];
    for (let index = 0; index < events; index++) {
      const event = next(index);
      counts[event.kind]++;
      batch.push(event);
      if (batch.length === size) {
        yield batch;
        batch = [];
      }
    }
    if (batch.length > 0) {
      yield batch;
    }
    done = true;
  }

  const summary = (): ProjectSummary => {
    if (!done) {
      throw new Error("summary() is valid only after batches() has finished");
    }
    return {
      events,
      counts: { ...counts },
      longChainHead,
      longChainDecisions,
      midpointAt: PROJECT_START_MS + Math.floor(events / 2) * EVENT_SPACING_MS,
    };
  };

  return { batches, summary };
}

/** Exported for tests: the first `count` events for a seed. */
export function firstEvents(seed: number, count: number): BenchEvent[] {
  const generator = createGenerator({ seed, events: Math.max(count, MEMBER_COUNT + 1) });
  const out: BenchEvent[] = [];
  for (const batch of generator.batches(count)) {
    out.push(...batch);
    break;
  }
  return out.slice(0, count);
}
