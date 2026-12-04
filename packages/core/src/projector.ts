// Builds a project's graph from its events. Every effect is a MERGE on a
// stable ID, or a write that keeps the value of the latest clock, so the
// graph depends only on the set of events applied, never on their order, and
// applying an event twice changes nothing.

import { canonicalJson } from "./canonical.js";
import { parseHlc } from "./clock.js";
import {
  compareEventOrder,
  type Event,
  type EventOf,
  eventId,
  eventIdText,
  INITIAL_TASK_STATUS,
  parseEvent,
} from "./events.js";
import type { GraphParams, GraphRun, GraphStore } from "./store.js";

/** Graph labels the Projector writes. */
export const LABELS = {
  event: "Event",
  member: "Member",
  fact: "Fact",
  entity: "Entity",
  source: "Source",
  decision: "Decision",
  workItem: "WorkItem",
  task: "Task",
  handoff: "Handoff",
  release: "Release",
  retraction: "Retraction",
} as const;

// The properties that identify a node of each label in a dump. A label not
// listed is identified by `id`.
const IDENTITY_PROPERTIES: Record<string, readonly string[]> = {
  [LABELS.member]: ["key"],
  [LABELS.entity]: ["name"],
  [LABELS.source]: ["kind", "ref"],
};
const DEFAULT_IDENTITY = ["id"] as const;

// Labels whose nodes are looked up by `id`, so they get an index.
const ID_INDEXED_LABELS = [
  LABELS.event,
  LABELS.fact,
  LABELS.decision,
  LABELS.workItem,
  LABELS.task,
  LABELS.handoff,
  LABELS.release,
  LABELS.retraction,
] as const;

/** Thrown when an event belongs to another project. */
export class ProjectMismatchError extends Error {
  override readonly name = "ProjectMismatchError";
}

/** Thrown by `rebuild` when a stored event no longer hashes to its ID. */
export class EventIntegrityError extends Error {
  override readonly name = "EventIntegrityError";
}

/** What one `apply` call did. IDs are in the order the events were applied. */
export type ApplyResult = {
  /** Events new to this store, now applied. */
  applied: string[];
  /** Events the store already held, left unchanged. */
  skipped: string[];
};

/** A decision that more than one current decision supersedes. */
export type SupersessionConflict = { decision: string; supersededBy: string[] };

/** A live claim on a task. */
export type LiveClaim = { claim: string; member: string; until: number };

/** A task with more than one live claim. */
export type ClaimOverlap = { task: string; claims: LiveClaim[] };

/** A fact that contradicts another. */
export type Contradiction = { fact: string; contradicts: string };

/** The disagreements the graph shows, derived by query each time. */
export type Flags = {
  supersessionConflicts: SupersessionConflict[];
  claimOverlaps: ClaimOverlap[];
  contradictions: Contradiction[];
};

type StoredEvent = { event: Event; id: string };

const NOT_RETRACTED = (alias: string) =>
  `NOT EXISTS { MATCH (retraction:${LABELS.retraction}) WHERE retraction.target = ${alias}.id }`;

// Keeps the value written by the latest clock, with ties broken by event ID.
// `prefix` names the bookkeeping properties, such as statusHlc and statusEvent.
const LATEST_WINS = (alias: string, prefix: string) =>
  `${alias}.${prefix}Hlc IS NULL OR $hlc > ${alias}.${prefix}Hlc OR ` +
  `($hlc = ${alias}.${prefix}Hlc AND $id > ${alias}.${prefix}Event)`;

/**
 * Applies events to one project's graph in a GraphStore. Calls on one
 * Projector run one at a time. Create it with `Projector.open`.
 */
export class Projector {
  readonly #store: GraphStore;
  readonly #project: string;
  #tail: Promise<unknown> = Promise.resolve();

  private constructor(store: GraphStore, project: string) {
    this.#store = store;
    this.#project = project;
  }

  /** Opens a Projector for `project` on `store`, creating the indexes it needs. */
  static async open(store: GraphStore, project: string): Promise<Projector> {
    for (const label of ID_INDEXED_LABELS) {
      await store.run(
        `CREATE INDEX ${label.toLowerCase()}_id IF NOT EXISTS FOR (n:${label}) ON (n.id)`,
      );
    }
    return new Projector(store, project);
  }

  /**
   * Validates and applies events. The whole call is rejected, with nothing
   * written, if any event is invalid or belongs to another project. Events
   * are applied in clock order, in one transaction. An event the store
   * already holds is skipped.
   *
   * The Event node's `json` is the text the ID hashes, without `sig`. Copies
   * of one event can carry different signatures, so the node keeps the
   * smallest `sig` seen, which is the same whatever order copies arrive in.
   * LLD-05 decides which signatures are valid.
   *
   * Each event's effects are written before its Event node, so on a store
   * without transactions, a call that fails halfway is finished by applying
   * the same events again.
   */
  apply(input: unknown | readonly unknown[]): Promise<ApplyResult> {
    const inputs = Array.isArray(input) ? input : [input];
    return this.#exclusive(async () => {
      const batch = await this.#prepare(inputs);
      return this.#store.transaction(async (run) => {
        const result: ApplyResult = { applied: [], skipped: [] };
        for (const { event, id } of batch) {
          const seen = await run(`MATCH (e:${LABELS.event} {id: $id}) RETURN count(e) AS n`, {
            id,
          });
          if (Number(seen[0]?.n ?? 0) > 0) {
            await keepSmallestSig(run, event, id);
            result.skipped.push(id);
            continue;
          }
          await project(run, event, id);
          await run(`CREATE (:${LABELS.event} {id: $id, kind: $kind, hlc: $hlc, json: $json})`, {
            id,
            kind: event.kind,
            hlc: event.hlc,
            json: eventIdText(event),
          });
          await keepSmallestSig(run, event, id);
          result.applied.push(id);
        }
        return result;
      });
    });
  }

  /** Deletes everything except the Event nodes, and replays them in clock order. */
  rebuild(): Promise<void> {
    return this.#exclusive(() =>
      this.#store.transaction(async (run) => {
        const rows = await run(
          `MATCH (e:${LABELS.event}) RETURN e.id AS id, e.json AS json ORDER BY e.hlc, e.id`,
        );
        const stored: StoredEvent[] = [];
        for (const row of rows) {
          const event = parseEvent(JSON.parse(String(row.json)));
          const id = await eventId(event);
          if (id !== row.id) {
            throw new EventIntegrityError(`stored event ${String(row.id)} hashes to ${id}`);
          }
          stored.push({ event, id });
        }
        await run(`MATCH (n) WHERE NOT n:${LABELS.event} DETACH DELETE n`);
        for (const { event, id } of stored) {
          await project(run, event, id);
        }
      }),
    );
  }

  /**
   * The whole graph as canonical JSON: nodes and relationships, each sorted
   * by its own canonical JSON. Two stores that hold the same events return
   * the same string.
   */
  dump(): Promise<string> {
    return this.#exclusive(async () => {
      const nodeRows = await this.#store.run(
        "MATCH (n) RETURN labels(n) AS labels, properties(n) AS properties",
      );
      const relationshipRows = await this.#store.run(
        "MATCH (a)-[r]->(b) RETURN type(r) AS type, properties(r) AS properties, " +
          "labels(a) AS fromLabels, properties(a) AS fromProperties, " +
          "labels(b) AS toLabels, properties(b) AS toProperties",
      );
      const nodes = nodeRows.map((row) => ({
        labels: sortedLabels(row.labels),
        properties: row.properties,
      }));
      const relationships = relationshipRows.map((row) => ({
        type: row.type,
        from: identity(row.fromLabels, row.fromProperties),
        to: identity(row.toLabels, row.toProperties),
        properties: row.properties,
      }));
      return canonicalJson({
        nodes: sortCanonical(nodes),
        relationships: sortCanonical(relationships),
      });
    });
  }

  /**
   * The disagreements in the graph: decisions superseded by more than one
   * current decision, tasks with more than one live claim at `now` (epoch
   * milliseconds), and facts that contradict each other. Retracted facts,
   * decisions, and claims are left out.
   */
  flags(now: number): Promise<Flags> {
    return this.#exclusive(async () => {
      const run = this.#store.run;
      const supersessions = await run(
        `MATCH (old:${LABELS.decision})<-[:SUPERSEDES]-(newer:${LABELS.decision}) ` +
          `WHERE ${NOT_RETRACTED("newer")} ` +
          "WITH old, collect(newer.id) AS by WHERE size(by) > 1 " +
          "RETURN old.id AS decision, by",
      );
      const claims = await run(
        `MATCH (t:${LABELS.task})-[c:CLAIMED_BY]->(m:${LABELS.member}) ` +
          `WHERE c.until > $now AND ${NOT_RETRACTED("c")} ` +
          `AND NOT EXISTS { MATCH (r:${LABELS.release}) WHERE r.claim = c.id } ` +
          "WITH t, collect({claim: c.id, member: m.key, until: c.until}) AS claims " +
          "WHERE size(claims) > 1 RETURN t.id AS task, claims",
        { now },
      );
      const contradictions = await run(
        `MATCH (a:${LABELS.fact})-[:CONTRADICTS]->(b:${LABELS.fact}) ` +
          `WHERE ${NOT_RETRACTED("a")} AND ${NOT_RETRACTED("b")} ` +
          "RETURN a.id AS fact, b.id AS contradicts",
      );
      return {
        supersessionConflicts: supersessions
          .map((row) => ({
            decision: String(row.decision),
            supersededBy: (row.by as unknown[]).map(String).sort(),
          }))
          .sort((a, b) => compareStrings(a.decision, b.decision)),
        claimOverlaps: claims
          .map((row) => ({
            task: String(row.task),
            claims: (row.claims as Record<string, unknown>[])
              .map((claim) => ({
                claim: String(claim.claim),
                member: String(claim.member),
                until: Number(claim.until),
              }))
              .sort((a, b) => compareStrings(a.claim, b.claim)),
          }))
          .sort((a, b) => compareStrings(a.task, b.task)),
        contradictions: contradictions
          .map((row) => ({ fact: String(row.fact), contradicts: String(row.contradicts) }))
          .sort(
            (a, b) =>
              compareStrings(a.fact, b.fact) || compareStrings(a.contradicts, b.contradicts),
          ),
      };
    });
  }

  /**
   * The IDs of current decisions: recorded, not retracted, and not
   * superseded by a decision that is itself not retracted. Two decisions
   * that supersede the same one are both current.
   */
  currentDecisions(): Promise<string[]> {
    return this.#exclusive(async () => {
      const rows = await this.#store.run(
        `MATCH (d:${LABELS.decision}) WHERE d.choice IS NOT NULL AND ${NOT_RETRACTED("d")} ` +
          `AND NOT EXISTS { MATCH (d)<-[:SUPERSEDES]-(newer:${LABELS.decision}) ` +
          `WHERE ${NOT_RETRACTED("newer")} } RETURN d.id AS id`,
      );
      return rows.map((row) => String(row.id)).sort();
    });
  }

  async #prepare(inputs: readonly unknown[]): Promise<StoredEvent[]> {
    const events = inputs.map((input) => parseEvent(input));
    for (const event of events) {
      if (event.project !== this.#project) {
        throw new ProjectMismatchError("an event belongs to another project");
      }
    }
    const byId = new Map<string, StoredEvent>();
    for (const event of events) {
      const id = await eventId(event);
      const earlier = byId.get(id);
      // Copies of one event in one call: keep the smallest signature, as the
      // store does across calls.
      if (earlier === undefined || isSmallerSig(event.sig, earlier.event.sig)) {
        byId.set(id, { event, id });
      }
    }
    return [...byId.values()].sort((a, b) =>
      compareEventOrder({ hlc: a.event.hlc, id: a.id }, { hlc: b.event.hlc, id: b.id }),
    );
  }

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(work);
    this.#tail = result.catch(() => undefined);
    return result;
  }
}

function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

function sortedLabels(labels: unknown): string[] {
  return (labels as unknown[]).map(String).sort();
}

function identity(labels: unknown, properties: unknown): Record<string, unknown> {
  const sorted = sortedLabels(labels);
  const record = properties as Record<string, unknown>;
  const keys = IDENTITY_PROPERTIES[sorted[0] ?? ""] ?? DEFAULT_IDENTITY;
  const key: Record<string, unknown> = {};
  for (const name of keys) {
    key[name] = record[name];
  }
  return { labels: sorted, key };
}

function sortCanonical<T>(items: T[]): T[] {
  return items
    .map((item) => ({ item, text: canonicalJson(item) }))
    .sort((a, b) => compareStrings(a.text, b.text))
    .map(({ item }) => item);
}

// Whether signature `a` should replace `b`: any signature beats none.
function isSmallerSig(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && (b === undefined || a < b);
}

// Keeps the smallest signature among the copies of one event, so the stored
// value does not depend on which copy arrived first.
async function keepSmallestSig(run: GraphRun, event: Event, id: string): Promise<void> {
  if (event.sig === undefined) {
    return;
  }
  await run(
    `MATCH (e:${LABELS.event} {id: $id}) WHERE e.sig IS NULL OR $sig < e.sig SET e.sig = $sig`,
    { id, sig: event.sig },
  );
}

// Writes the graph effects of one event. Every statement is safe to repeat.
async function project(run: GraphRun, event: Event, id: string): Promise<void> {
  const base: GraphParams = {
    id,
    hlc: event.hlc,
    at: parseHlc(event.hlc).ms,
    author: event.author,
    agent: event.agent ?? null,
  };
  switch (event.kind) {
    case "MemberAdded":
      return memberAdded(run, event, base);
    case "FactAdded":
      return factAdded(run, event, base);
    case "DecisionMade":
      return decisionMade(run, event, base);
    case "WorkItemOpened":
      return workItemOpened(run, event, base);
    case "WorkItemClosed":
      return workItemClosed(run, event, base);
    case "TaskCreated":
      return taskCreated(run, event, base);
    case "TaskStatusChanged":
      return setTaskStatus(run, base, event.body.task, event.body.status, event.body.note ?? null);
    case "Claimed":
      return claimed(run, event, base);
    case "Released":
      return released(run, event, base);
    case "HandedOff":
      return handedOff(run, event, base);
    case "Retracted":
      return retracted(run, event, base);
  }
}

const AUTHORED_BY = (alias: string) =>
  `WITH ${alias} MERGE (author:${LABELS.member} {key: $author}) MERGE (${alias})-[:BY]->(author)`;

async function memberAdded(run: GraphRun, event: EventOf<"MemberAdded">, base: GraphParams) {
  await run(
    `MERGE (m:${LABELS.member} {key: $member}) WITH m WHERE ${LATEST_WINS("m", "name")} ` +
      "SET m.name = $name, m.nameHlc = $hlc, m.nameEvent = $id",
    { ...base, member: event.body.member, name: event.body.name },
  );
}

async function factAdded(run: GraphRun, event: EventOf<"FactAdded">, base: GraphParams) {
  const { body } = event;
  await run(
    `MERGE (f:${LABELS.fact} {id: $id}) SET f.text = $text, f.at = $at, f.agent = $agent ` +
      AUTHORED_BY("f"),
    { ...base, text: body.text },
  );
  await run(
    `MATCH (f:${LABELS.fact} {id: $id}) UNWIND $sources AS s ` +
      `MERGE (source:${LABELS.source} {kind: s.kind, ref: s.ref}) MERGE (f)-[:SOURCED_FROM]->(source)`,
    { id: base.id ?? null, sources: body.sources },
  );
  if (body.about !== undefined) {
    await run(
      `MATCH (f:${LABELS.fact} {id: $id}) UNWIND $names AS name ` +
        `MERGE (e:${LABELS.entity} {name: name}) MERGE (f)-[:ABOUT]->(e)`,
      { id: base.id ?? null, names: body.about },
    );
  }
  if (body.task !== undefined) {
    await run(
      `MATCH (f:${LABELS.fact} {id: $id}) MERGE (t:${LABELS.task} {id: $task}) ` +
        "MERGE (f)-[:LEARNED_WHILE]->(t)",
      { id: base.id ?? null, task: body.task },
    );
  }
  if (body.contradicts !== undefined) {
    await run(
      `MATCH (f:${LABELS.fact} {id: $id}) UNWIND $others AS other ` +
        `MERGE (o:${LABELS.fact} {id: other}) MERGE (f)-[:CONTRADICTS]->(o)`,
      { id: base.id ?? null, others: body.contradicts },
    );
  }
}

async function decisionMade(run: GraphRun, event: EventOf<"DecisionMade">, base: GraphParams) {
  const { body } = event;
  await run(
    `MERGE (d:${LABELS.decision} {id: $id}) ` +
      "SET d.choice = $choice, d.reason = $reason, d.at = $at, d.agent = $agent " +
      AUTHORED_BY("d"),
    { ...base, choice: body.choice, reason: body.reason },
  );
  if (body.supersedes !== undefined) {
    await run(
      `MATCH (d:${LABELS.decision} {id: $id}) MERGE (old:${LABELS.decision} {id: $old}) ` +
        "MERGE (d)-[:SUPERSEDES]->(old)",
      { id: base.id ?? null, old: body.supersedes },
    );
  }
  if (body.basedOn !== undefined) {
    await run(
      `MATCH (d:${LABELS.decision} {id: $id}) UNWIND $facts AS fact ` +
        `MERGE (f:${LABELS.fact} {id: fact}) MERGE (d)-[:BASED_ON]->(f)`,
      { id: base.id ?? null, facts: body.basedOn },
    );
  }
  if (body.workItem !== undefined) {
    await run(
      `MATCH (d:${LABELS.decision} {id: $id}) MERGE (w:${LABELS.workItem} {id: $workItem}) ` +
        "MERGE (w)-[:DECIDED]->(d)",
      { id: base.id ?? null, workItem: body.workItem },
    );
  }
}

async function workItemOpened(run: GraphRun, event: EventOf<"WorkItemOpened">, base: GraphParams) {
  // A WorkItemClosed may already have been applied, so `open` never overwrites `closed`.
  await run(
    `MERGE (w:${LABELS.workItem} {id: $id}) ` +
      "SET w.title = $title, w.goal = $goal, w.opened = $at, w.status = coalesce(w.status, 'open') " +
      AUTHORED_BY("w"),
    { ...base, title: event.body.title, goal: event.body.goal ?? null },
  );
}

async function workItemClosed(run: GraphRun, event: EventOf<"WorkItemClosed">, base: GraphParams) {
  const { body } = event;
  // If two members close the same work item, the earlier close time is kept.
  await run(
    `MERGE (w:${LABELS.workItem} {id: $workItem}) ` +
      "SET w.status = 'closed', " +
      "w.closed = CASE WHEN w.closed IS NULL OR $at < w.closed THEN $at ELSE w.closed END",
    { ...base, workItem: body.workItem },
  );
  // A moved task keeps its old HAS link as history and gains one from its new work item.
  await run(
    `MATCH (w:${LABELS.workItem} {id: $workItem}) UNWIND $moves AS move ` +
      `MERGE (next:${LABELS.workItem} {id: move.to}) MERGE (t:${LABELS.task} {id: move.task}) ` +
      "MERGE (w)-[:CONTINUED_IN]->(next) MERGE (next)-[:HAS]->(t)",
    { workItem: body.workItem, moves: body.moves },
  );
}

async function taskCreated(run: GraphRun, event: EventOf<"TaskCreated">, base: GraphParams) {
  await run(
    `MERGE (t:${LABELS.task} {id: $id}) SET t.title = $title, t.at = $at, t.agent = $agent ` +
      AUTHORED_BY("t"),
    { ...base, title: event.body.title },
  );
  if (event.body.workItem !== undefined) {
    await run(
      `MATCH (t:${LABELS.task} {id: $id}) MERGE (w:${LABELS.workItem} {id: $workItem}) ` +
        "MERGE (w)-[:HAS]->(t)",
      { id: base.id ?? null, workItem: event.body.workItem },
    );
  }
  // Creation counts as the first status write, so a later change wins over it.
  await setTaskStatus(run, base, String(base.id), INITIAL_TASK_STATUS, null);
}

// Task status keeps the value of the latest clock, with ties broken by event
// ID. Taking a maximum gives the same answer in any order, so an event that
// arrives late never forces a replay.
async function setTaskStatus(
  run: GraphRun,
  base: GraphParams,
  task: string,
  status: string,
  note: string | null,
) {
  await run(
    `MERGE (t:${LABELS.task} {id: $task}) WITH t WHERE ${LATEST_WINS("t", "status")} ` +
      "SET t.status = $status, t.statusNote = $note, t.statusHlc = $hlc, t.statusEvent = $id",
    { id: base.id ?? null, hlc: base.hlc ?? null, task, status, note },
  );
}

async function claimed(run: GraphRun, event: EventOf<"Claimed">, base: GraphParams) {
  await run(
    `MERGE (t:${LABELS.task} {id: $task}) MERGE (m:${LABELS.member} {key: $author}) ` +
      "MERGE (t)-[c:CLAIMED_BY {id: $id}]->(m) SET c.until = $until, c.at = $at, c.agent = $agent",
    { ...base, task: event.body.task, until: event.body.until },
  );
}

async function released(run: GraphRun, event: EventOf<"Released">, base: GraphParams) {
  // A Release node, not a property on the claim, so a release that arrives
  // before its claim still counts.
  await run(
    `MERGE (r:${LABELS.release} {id: $id}) SET r.claim = $claim, r.at = $at ${AUTHORED_BY("r")}`,
    { ...base, claim: event.body.claim },
  );
}

async function handedOff(run: GraphRun, event: EventOf<"HandedOff">, base: GraphParams) {
  const { body } = event;
  await run(
    `MERGE (h:${LABELS.handoff} {id: $id}) ` +
      "SET h.done = $done, h.left = $left, h.at = $at, h.agent = $agent " +
      `WITH h MERGE (t:${LABELS.task} {id: $task}) MERGE (h)-[:FOR]->(t) ` +
      AUTHORED_BY("h"),
    { ...base, task: body.task, done: body.done, left: body.left },
  );
  if (body.to !== undefined) {
    await run(
      `MATCH (h:${LABELS.handoff} {id: $id}) MERGE (m:${LABELS.member} {key: $to}) ` +
        "MERGE (h)-[:TO]->(m)",
      { id: base.id ?? null, to: body.to },
    );
  }
}

async function retracted(run: GraphRun, event: EventOf<"Retracted">, base: GraphParams) {
  // Retraction keeps the target: queries leave out anything a Retraction names.
  await run(
    `MERGE (r:${LABELS.retraction} {id: $id}) SET r.target = $target, r.reason = $reason, r.at = $at ` +
      AUTHORED_BY("r"),
    { ...base, target: event.body.target, reason: event.body.reason },
  );
}
