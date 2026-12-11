// One open project: its graph store, its Projector, this device's clock for
// it, and the reads every screen needs. Only the worker that owns the stores
// creates these.

import {
  compareCodeUnits,
  EVENT_SCHEMA_VERSION,
  type Event,
  type EventBody,
  type EventKind,
  eventId,
  GRAPH_LABELS,
  type GraphStore,
  GraphStoreError,
  HybridClock,
  isClockPlausible,
  MAX_EVENTS_PER_CALL,
  Projector,
  parseEvent,
  parseHlc,
  type UnknownEvent,
} from "@commons/core";
import { readStoredEvents } from "@commons/core/snapshots";
import type {
  ClaimView,
  DecisionCard,
  FactCard,
  HandoffView,
  Person,
  TaskCard,
} from "../shared/protocol";

/** How many times a write is tried when Relate reports a retryable conflict. */
export const WRITE_ATTEMPTS = 4;

// Relate's retryable conflict when two connections update one node.
const OUTDATED = "Outdated";

/** Thrown when a write is refused. The message says why, without event content. */
export class WriteError extends Error {
  override readonly name = "WriteError";
}

/** Runs `work`, and runs it again on Relate's retryable `Outdated` conflict. */
export async function retryOutdated<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const retryable = error instanceof GraphStoreError && error.message.includes(OUTDATED);
      if (!retryable || attempt >= WRITE_ATTEMPTS) {
        throw error;
      }
    }
  }
}

/** A stored event and its ID. */
export type StoredEvent = { event: Event | UnknownEvent; id: string };

/** A claim, as the graph holds it. */
export type ClaimRow = {
  id: string;
  task: string;
  member: string;
  agent: string | null;
  at: number;
  until: number;
  released: boolean;
  /** Released, or past `until` at the time the graph was read for. */
  ended: boolean;
};

/** Everything the screens read from one project's graph, loaded in a few queries. */
export type ProjectGraph = {
  names: Map<string, string>;
  facts: Map<string, FactCard>;
  decisions: Map<string, DecisionCard>;
  /** decision -> the decisions it supersedes (visible only) */
  supersedes: Map<string, string[]>;
  basedOn: Map<string, string[]>;
  decidedIn: Map<string, string>;
  tasks: Map<string, TaskCard>;
  workItems: Map<
    string,
    {
      id: string;
      title: string;
      goal: string | null;
      status: "open" | "closed";
      opened: number;
      closed: number | null;
    }
  >;
  continuedIn: Map<string, string[]>;
  /** Rename event ID -> whether it set its item's current title (see `Projector.renames`). */
  renames: Map<string, "current" | "counted">;
  claims: ClaimRow[];
  handoffs: HandoffView[];
  contradictions: { fact: string; contradicts: string }[];
  /** The project's creator, who may remove any shared setup (LLD-13). */
  creator: string;
  /** Every shared skill and MCP server version by event ID, removed ones too (LLD-13). */
  setup: Map<string, { what: "skill" | "server"; name: string; author: string }>;
};

function text(value: unknown): string {
  return String(value);
}

function maybeText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** A Person for a member id, named from the graph or the fallback. */
export function personOf(names: Map<string, string>, id: string, me: Person): Person {
  if (id === me.id) {
    return { id, name: names.get(id) ?? me.name, me: true };
  }
  return { id, name: names.get(id) ?? "A teammate" };
}

/** An open project. Create it with `ProjectStore.open`. */
export class ProjectStore {
  readonly id: string;
  readonly creator: string;
  readonly store: GraphStore;
  readonly projector: Projector;
  readonly #clock: HybridClock;
  readonly #me: Person;
  readonly #close: () => void;
  readonly #now: () => number;
  /**
   * For a synced project: seals a local event and hands it to sync, which
   * applies it through the intake and sends it to the relay. Unset for a
   * project that lives only on this device.
   */
  publisher: ((event: Event) => Promise<void>) | undefined;
  #graph: Promise<ProjectGraph> | undefined;
  #counts: Promise<{ events: number; last: string | null }> | undefined;
  #events: Promise<StoredEvent[]> | undefined;

  private constructor(
    id: string,
    creator: string,
    store: GraphStore,
    projector: Projector,
    clock: HybridClock,
    me: Person,
    close: () => void,
    now: () => number,
  ) {
    this.id = id;
    this.creator = creator;
    this.store = store;
    this.projector = projector;
    this.#clock = clock;
    this.#me = me;
    this.#close = close;
    this.#now = now;
  }

  /** Closes the store and frees its memory. The ProjectStore can't be used after this. */
  close(): void {
    this.invalidate();
    this.#close();
  }

  /** Opens a project on `store`, and starts this member's clock after their last event. */
  static async open(options: {
    id: string;
    creator: string;
    store: GraphStore;
    me: Person;
    now?: () => number;
    /** Frees the store. Stores in tests and in Node.js may have nothing to free. */
    close?: () => void;
  }): Promise<ProjectStore> {
    const projector = await Projector.open(options.store, {
      project: options.id,
      creator: options.creator,
    });
    const clock = new HybridClock(options.me.id, options.now ? { wallClock: options.now } : {});
    const rows = await options.store.run(
      "MATCH (e:Event) WHERE e.hlc ENDS WITH $suffix RETURN max(e.hlc) AS last",
      { suffix: `-${options.me.id}` },
    );
    const last = maybeText(rows[0]?.last);
    if (last !== null && parseHlc(last).member === options.me.id) {
      clock.restore(last);
    }
    return new ProjectStore(
      options.id,
      options.creator,
      options.store,
      projector,
      clock,
      options.me,
      options.close ?? (() => undefined),
      options.now ?? Date.now,
    );
  }

  /** Forgets cached reads, after any change. */
  invalidate(): void {
    this.#graph = undefined;
    this.#events = undefined;
    this.#counts = undefined;
  }

  /** How many events the store holds, and the latest clock, without reading them. */
  counts(): Promise<{ events: number; last: string | null }> {
    this.#counts ??= this.store
      .run("MATCH (e:Event) RETURN count(e) AS n, max(e.hlc) AS last")
      .then((rows) => ({ events: Number(rows[0]?.n ?? 0), last: maybeText(rows[0]?.last) }));
    return this.#counts;
  }

  /** Applies events from elsewhere (the sample, an import), in batches. Returns how many were applied. */
  async applyAll(events: readonly unknown[]): Promise<number> {
    let applied = 0;
    for (let start = 0; start < events.length; start += MAX_EVENTS_PER_CALL) {
      const batch = events.slice(start, start + MAX_EVENTS_PER_CALL);
      const { outcomes } = await retryOutdated(() => this.projector.apply(batch));
      applied += outcomes.filter((outcome) => outcome.status === "applied").length;
    }
    this.invalidate();
    return applied;
  }

  /** Writes one event by this device's member, and returns its ID. */
  async write<K extends EventKind>(
    kind: K,
    body: EventBody<K>,
    options: { agent?: string } = {},
  ): Promise<string> {
    const event = parseEvent({
      v: EVENT_SCHEMA_VERSION,
      kind,
      project: this.id,
      author: this.#me.id,
      ...(options.agent === undefined ? {} : { agent: options.agent }),
      hlc: this.#clock.tick(),
      body,
    });
    return this.publish(event);
  }

  /**
   * Stores an event this device's member wrote with its own clock, such as
   * a copied story's (see sampleCopy), and returns its ID. A synced project
   * seals it with this device's key, as every local write.
   */
  async publish(event: Event): Promise<string> {
    if (event.author !== this.#me.id || event.project !== this.id) {
      throw new WriteError("an event written here must be by this member, for this project");
    }
    if (!isClockPlausible(event.hlc, this.#now())) {
      throw new WriteError("an event written here must not be dated in the future");
    }
    // Later writes sort after this one. A clock already past it is unchanged.
    this.#clock.restore(event.hlc);
    if (this.publisher !== undefined) {
      await this.publisher(event);
      this.invalidate();
      return eventId(event);
    }
    const { outcomes } = await retryOutdated(() => this.projector.apply(event));
    const outcome = outcomes[0];
    this.invalidate();
    if (outcome === undefined || outcome.status !== "applied") {
      throw new WriteError(
        outcome !== undefined && "reason" in outcome ? outcome.reason : "the write was not applied",
      );
    }
    return outcome.id;
  }

  /** Every stored event with its ID, in clock order. Cached until the next change. */
  events(): Promise<StoredEvent[]> {
    this.#events ??= readStoredEvents(this.store).then(async (events) => {
      const withIds = await Promise.all(
        events.map(async (event) => ({ event, id: await eventId(event) })),
      );
      return withIds.sort(
        (a, b) => compareCodeUnits(a.event.hlc, b.event.hlc) || compareCodeUnits(a.id, b.id),
      );
    });
    return this.#events;
  }

  /**
   * The graph as of `now`. The store is read once and cached until the next
   * change; what depends on the time (whether each claim has ended) is
   * worked out on every call, so an expired claim never shows as live.
   */
  async graph(now: number): Promise<ProjectGraph> {
    this.#graph ??= readGraph(this.store, this.projector, this.#me, this.creator);
    return atTime(await this.#graph, now, this.#me);
  }
}

/**
 * The graph with claims judged at `now`: a claim has ended when it was
 * released or its `until` has passed. Cheap, so it runs on every read.
 */
export function atTime(graph: ProjectGraph, now: number, me: Person): ProjectGraph {
  const person = (id: string) => personOf(graph.names, id, me);
  const claims = graph.claims.map((claim) => ({
    ...claim,
    ended: claim.released || claim.until <= now,
  }));
  const tasks = new Map<string, TaskCard>();
  for (const [id, task] of graph.tasks) {
    tasks.set(id, {
      ...task,
      claims: claims.filter((claim) => claim.task === id).map((claim) => claimView(claim, person)),
    });
  }
  return { ...graph, claims, tasks };
}

/**
 * Reads the graph from any store holding a projected project, the live store
 * or a past hour's. Nothing here depends on the time: pass the result through
 * `atTime` before using claims.
 */
export async function readGraph(
  store: GraphStore,
  projector: Projector,
  me: Person,
  creator: string,
): Promise<ProjectGraph> {
  const names = new Map<string, string>();
  for (const member of await projector.members()) {
    if (member.name !== null) {
      names.set(member.id, member.name);
    }
  }
  const person = (id: string) => personOf(names, id, me);

  const facts = new Map<string, FactCard>();
  for (const fact of await projector.facts()) {
    facts.set(fact.id, {
      id: fact.id,
      text: fact.text,
      author: person(fact.author),
      agent: fact.agent,
      at: fact.at,
      estimate: fact.estimate,
      sources: fact.sources,
      about: fact.about,
    });
  }

  // DecisionView has no agent yet, so that one field is read from the graph.
  const agentRows = await store.run(
    "MATCH (d:Decision) WHERE d.author IS NOT NULL AND d.retracted IS NULL " +
      "RETURN d.id AS id, d.agent AS agent",
  );
  const decisionAgents = new Map<string, string | null>();
  for (const row of agentRows) {
    decisionAgents.set(text(row.id), maybeText(row.agent));
  }
  const basedOn = new Map<string, string[]>();
  const decidedIn = new Map<string, string>();

  const decisions = new Map<string, DecisionCard>();
  const supersedes = new Map<string, string[]>();
  for (const decision of await projector.decisions()) {
    decisions.set(decision.id, {
      id: decision.id,
      choice: decision.choice,
      reason: decision.reason,
      author: person(decision.author),
      agent: decisionAgents.get(decision.id) ?? null,
      at: decision.at,
      current: decision.current,
    });
    supersedes.set(decision.id, decision.supersedes);
    basedOn.set(decision.id, decision.basedOn);
    if (decision.workItem !== null) {
      decidedIn.set(decision.id, decision.workItem);
    }
  }

  const claimRows = await store.run(
    "MATCH (t:Task)-[c:CLAIMED_BY]->(m:Member) WHERE c.retracted IS NULL " +
      "RETURN c.id AS id, t.id AS task, m.key AS member, c.agent AS agent, c.at AS at, " +
      "c.until AS until, c.released AS released",
  );
  const claims: ClaimRow[] = claimRows.map((row) => ({
    id: text(row.id),
    task: text(row.task),
    member: text(row.member),
    agent: maybeText(row.agent),
    at: Number(row.at),
    until: Number(row.until),
    released: row.released === true,
    ended: row.released === true,
  }));

  const learnedRows = await store.run(
    "MATCH (f:Fact)-[:LEARNED_WHILE]->(t:Task) WHERE f.author IS NOT NULL AND f.retracted IS NULL " +
      "RETURN t.id AS task, count(f) AS n",
  );
  const learned = new Map(learnedRows.map((row) => [text(row.task), Number(row.n)]));

  const tasks = new Map<string, TaskCard>();
  for (const task of await projector.tasks()) {
    tasks.set(task.id, {
      id: task.id,
      title: task.title,
      status: task.status,
      statusNote: task.statusNote,
      workItem: task.workItem,
      claims: [],
      factsLearned: learned.get(task.id) ?? 0,
    });
  }

  const workItems: ProjectGraph["workItems"] = new Map();
  const continuedIn = new Map<string, string[]>();
  for (const workItem of await projector.workItems()) {
    workItems.set(workItem.id, workItem);
    if (workItem.continuedIn.length > 0) {
      continuedIn.set(workItem.id, workItem.continuedIn);
    }
  }

  const handoffRows = await store.run(
    "MATCH (h:Handoff)-[:FOR]->(t:Task) WHERE h.retracted IS NULL AND h.author IS NOT NULL " +
      "RETURN h.id AS id, t.id AS task, h.done AS done, h.remaining AS remaining, " +
      "h.author AS author, h.agent AS agent, h.at AS at",
  );
  const handoffs: HandoffView[] = handoffRows
    .filter((row) => tasks.has(text(row.task)))
    .map((row) => ({
      id: text(row.id),
      task: { id: text(row.task), title: tasks.get(text(row.task))?.title ?? "" },
      done: text(row.done),
      remaining: text(row.remaining),
      author: person(text(row.author)),
      agent: maybeText(row.agent),
      at: Number(row.at),
    }));

  // Every version of shared setup, so a removal's line can name what it removed.
  const setup: ProjectGraph["setup"] = new Map();
  for (const [label, what] of [
    [GRAPH_LABELS.skill, "skill"],
    [GRAPH_LABELS.mcpServer, "server"],
  ] as const) {
    const rows = await store.run(
      `MATCH (s:${label}) WHERE s.author IS NOT NULL ` +
        "RETURN s.id AS id, s.name AS name, s.author AS author",
    );
    for (const row of rows) {
      setup.set(text(row.id), { what, name: text(row.name), author: text(row.author) });
    }
  }

  // Contradictions don't depend on the time; only claim overlaps do.
  const { contradictions } = await projector.disagreements(0);

  return {
    names,
    facts,
    decisions,
    supersedes,
    basedOn,
    decidedIn,
    tasks,
    workItems,
    continuedIn,
    renames: await projector.renames(),
    claims,
    handoffs,
    contradictions,
    creator,
    setup,
  };
}

/** A claim as the screens show it. */
export function claimView(claim: ClaimRow, person: (id: string) => Person): ClaimView {
  return {
    id: claim.id,
    member: person(claim.member),
    agent: claim.agent,
    at: claim.at,
    until: claim.until,
    live: !claim.ended,
  };
}
