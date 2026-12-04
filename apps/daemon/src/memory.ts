// A project's memory as the tools see it. Each write is one event through
// core's Projector. Each read is a Cypher query on the project's store.
// Errors are ToolError, whose message says how to fix the call.

import {
  EVENT_ID_PATTERN,
  type Event,
  type EventBody,
  type EventKind,
  EventValidationError,
  type GraphStore,
  LABELS,
  MAX_LIST_LENGTH,
  type Projector,
  parseHlc,
  type SOURCE_KINDS,
  type TASK_STATUSES,
} from "@commons/core";
import type { EventWriter, WrittenEvent } from "./event-writer.js";
import type { ProjectSettings } from "./project.js";
import { findSecret } from "./secrets.js";
import { parseTime, parseUntil, showDate, showTime, TimeArgumentError } from "./time.js";

/** The default number of rows a read returns. */
export const DEFAULT_ROW_LIMIT = 20;

/** The most rows a read returns. */
export const MAX_ROW_LIMIT = 100;

/** Thrown for a call that cannot be done. The message says how to fix it. */
export class ToolError extends Error {
  override readonly name = "ToolError";
}

/** Rows and whether more were left out. */
export type Rows<T> = { rows: T[]; truncated: boolean };

/** Where this device keeps each agent's brief cursor. */
export interface BriefCursors {
  get(agent: string): string | undefined;
  set(agent: string, hlc: string): Promise<void>;
}

/** Called after each write, with a sentence that describes it. */
export type WriteListener = (written: WrittenEvent, description: string) => void;

export type SourceInput = { kind: (typeof SOURCE_KINDS)[number]; ref: string };

export type TaskStatusFilter = (typeof TASK_STATUSES)[number] | "open" | "all";

// A node a Retraction names is left out of every read.
const NOT_RETRACTED = (alias: string, asOf = false) =>
  `NOT EXISTS { MATCH (retraction:${LABELS.retraction}) WHERE retraction.target = ${alias}.id` +
  `${asOf ? " AND retraction.at <= $asOf" : ""} }`;

const NOT_RELEASED = (alias: string) =>
  `NOT EXISTS { MATCH (release:${LABELS.release}) WHERE release.claim = ${alias}.id }`;

export class ProjectMemory {
  readonly #store: GraphStore;
  readonly #projector: Projector;
  readonly #writer: EventWriter;
  readonly #settings: ProjectSettings;
  readonly #cursors: BriefCursors;
  readonly #now: () => number;
  readonly #listeners = new Set<WriteListener>();

  constructor(options: {
    store: GraphStore;
    projector: Projector;
    writer: EventWriter;
    settings: ProjectSettings;
    cursors: BriefCursors;
    now?: () => number;
  }) {
    this.#store = options.store;
    this.#projector = options.projector;
    this.#writer = options.writer;
    this.#settings = options.settings;
    this.#cursors = options.cursors;
    this.#now = options.now ?? Date.now;
  }

  get settings(): ProjectSettings {
    return this.#settings;
  }

  /** This device's member id. */
  get me(): string {
    return this.#writer.author;
  }

  /** Registers a listener for every write. Returns a function that removes it. */
  onWrite(listener: WriteListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  // ---- Writes ----

  /** Adds this device's member to the project. */
  async addMember(name: string): Promise<WrittenEvent> {
    return this.#write("MemberAdded", { member: this.me, name }, undefined);
  }

  /** Records a fact. */
  async remember(
    agent: string | undefined,
    input: { text: string; about?: string[]; source: SourceInput; task?: string },
  ): Promise<WrittenEvent> {
    rejectSecrets({ text: input.text, source: input.source.ref });
    if (input.task !== undefined) {
      await this.#requireTask(input.task);
    }
    return this.#write(
      "FactAdded",
      {
        text: input.text,
        sources: [input.source],
        ...(input.about === undefined || input.about.length === 0 ? {} : { about: input.about }),
        ...(input.task === undefined ? {} : { task: input.task }),
      },
      agent,
    );
  }

  /** Records a decision, optionally replacing one. */
  async decide(
    agent: string | undefined,
    input: { choice: string; reason: string; supersedes?: string; basedOn?: string[] },
  ): Promise<WrittenEvent> {
    rejectSecrets({ choice: input.choice, reason: input.reason });
    if (input.supersedes !== undefined) {
      requireId(input.supersedes, "supersedes", "recall");
      const rows = await this.#store.run(
        `MATCH (d:${LABELS.decision} {id: $id}) WHERE d.choice IS NOT NULL AND ${NOT_RETRACTED("d")} RETURN d.id AS id`,
        { id: input.supersedes },
      );
      if (rows.length === 0) {
        throw new ToolError(
          `No decision has id "${input.supersedes}". Call recall with words from that decision to find its id.`,
        );
      }
    }
    for (const fact of input.basedOn ?? []) {
      requireId(fact, "based_on", "recall");
    }
    return this.#write(
      "DecisionMade",
      {
        choice: input.choice,
        reason: input.reason,
        ...(input.supersedes === undefined ? {} : { supersedes: input.supersedes }),
        ...(input.basedOn === undefined || input.basedOn.length === 0
          ? {}
          : { basedOn: input.basedOn }),
      },
      agent,
    );
  }

  /** Claims a task until a time or for a duration. */
  async claim(
    agent: string | undefined,
    input: { task: string; until: string | number },
  ): Promise<WrittenEvent> {
    await this.#requireTask(input.task);
    let until: number;
    try {
      until = parseUntil(input.until, this.#now());
    } catch (error) {
      throw asToolError(error);
    }
    return this.#write("Claimed", { task: input.task, until }, agent);
  }

  /** Releases this member's live claims on a task. */
  async release(
    agent: string | undefined,
    input: { task: string },
  ): Promise<{ claim: string; written: WrittenEvent }[]> {
    await this.#requireTask(input.task);
    const mine = (await this.liveClaims(input.task)).filter((claim) => claim.member === this.me);
    if (mine.length === 0) {
      throw new ToolError(
        `You hold no live claim on task "${input.task}". Call tasks to see who holds which claim.`,
      );
    }
    const released: { claim: string; written: WrittenEvent }[] = [];
    for (const claim of mine) {
      released.push({
        claim: claim.claim,
        written: await this.#write("Released", { claim: claim.claim }, agent),
      });
    }
    return released;
  }

  /** Records what was done on a task and what remains. */
  async handoff(
    agent: string | undefined,
    input: { task: string; done: string; remaining: string },
  ): Promise<WrittenEvent> {
    rejectSecrets({ done: input.done, remaining: input.remaining });
    await this.#requireTask(input.task);
    return this.#write("HandedOff", handoffBody(input.task, input.done, input.remaining), agent);
  }

  /** Opens a work item. Used by tests and by `commons connect`; no MCP tool writes it yet. */
  async openWorkItem(title: string, goal?: string): Promise<WrittenEvent> {
    return this.#write(
      "WorkItemOpened",
      { title, ...(goal === undefined ? {} : { goal }) },
      undefined,
    );
  }

  /** Creates a task. Used by tests; no MCP tool writes it yet. */
  async createTask(title: string, workItem?: string): Promise<WrittenEvent> {
    return this.#write(
      "TaskCreated",
      { title, ...(workItem === undefined ? {} : { workItem }) },
      undefined,
    );
  }

  // ---- Reads ----

  /** Member names by member id. */
  async memberNames(): Promise<Map<string, string>> {
    const rows = await this.#store.run(
      `MATCH (m:${LABELS.member}) RETURN m.key AS key, m.name AS name`,
    );
    return new Map(rows.map((row) => [String(row.key), String(row.name ?? row.key)]));
  }

  /** What changed since this agent's last brief. The first brief covers everything. */
  async brief(agent: string, limit = DEFAULT_ROW_LIMIT) {
    const since = this.#cursors.get(agent);
    const events = await this.#eventsAfter(since);
    const latest = events.at(-1)?.event.hlc ?? since;
    const names = await this.memberNames();
    const retracted = await this.#retractedTargets();
    const dates = await this.#decisionDates();
    const changes = events
      .filter(({ id, event }) => !retracted.has(id) && event.kind !== "Retracted")
      .map((item) => this.#summary(item, names, dates));
    const flags = await this.#projector.flags(this.#now());
    if (latest !== undefined) {
      await this.#cursors.set(agent, latest);
    }
    const counts: Record<string, number> = {};
    for (const change of changes) {
      counts[change.kind] = (counts[change.kind] ?? 0) + 1;
    }
    return {
      since: since === undefined ? null : showTime(parseHlc(since).ms),
      counts,
      changes: limitRows(changes.reverse(), limit),
      disagreements: flags,
    };
  }

  /** Facts and decisions whose text matches the query's words, optionally as of a time. */
  async recall(query: string, asOf?: string | number, limit = DEFAULT_ROW_LIMIT) {
    const words = queryWords(query);
    if (words.length === 0) {
      throw new ToolError('"query" needs at least one word of two or more letters.');
    }
    let at: number;
    try {
      at = asOf === undefined ? this.#now() : parseTime(asOf, "as_of");
    } catch (error) {
      throw asToolError(error);
    }
    const params = { words, asOf: at, limit: limit + 1 };
    const facts = await this.#store.run(
      `MATCH (f:${LABELS.fact}) WHERE f.text IS NOT NULL AND f.at <= $asOf AND ${NOT_RETRACTED("f", true)} ` +
        `OPTIONAL MATCH (f)-[:ABOUT]->(e:${LABELS.entity}) ` +
        "WITH f, collect(e.name) AS about " +
        "WITH f, about, size([w IN $words WHERE toLower(f.text) CONTAINS w OR " +
        "any(n IN about WHERE toLower(n) CONTAINS w)]) AS score WHERE score > 0 " +
        `OPTIONAL MATCH (f)-[:SOURCED_FROM]->(s:${LABELS.source}) ` +
        `OPTIONAL MATCH (f)-[:BY]->(m:${LABELS.member}) ` +
        "RETURN f.id AS id, f.text AS text, f.at AS at, about, m.key AS author, " +
        "collect(DISTINCT s.kind + ': ' + s.ref) AS sources, score " +
        "ORDER BY score DESC, at DESC, id LIMIT $limit",
      params,
    );
    const decisions = await this.#store.run(
      `MATCH (d:${LABELS.decision}) WHERE d.choice IS NOT NULL AND d.at <= $asOf AND ${NOT_RETRACTED("d", true)} ` +
        "WITH d, size([w IN $words WHERE toLower(d.choice) CONTAINS w OR toLower(d.reason) CONTAINS w]) AS score " +
        "WHERE score > 0 " +
        `OPTIONAL MATCH (d)-[:SUPERSEDES]->(old:${LABELS.decision}) ` +
        `OPTIONAL MATCH (newer:${LABELS.decision})-[:SUPERSEDES]->(d) WHERE newer.at <= $asOf AND ${NOT_RETRACTED("newer", true)} ` +
        `OPTIONAL MATCH (d)-[:BY]->(m:${LABELS.member}) ` +
        "RETURN d.id AS id, d.choice AS choice, d.reason AS reason, d.at AS at, m.key AS author, " +
        "collect(DISTINCT old.id) AS supersedes, collect(DISTINCT newer.id) AS supersededBy, score " +
        "ORDER BY score DESC, at DESC, id LIMIT $limit",
      params,
    );
    const names = await this.memberNames();
    return {
      as_of: showTime(at),
      facts: limitRows(
        facts.map((row) => ({
          id: String(row.id),
          text: String(row.text),
          about: (row.about as unknown[]).map(String),
          sources: (row.sources as unknown[]).map(String),
          by: nameOf(names, row.author),
          date: showDate(Number(row.at)),
        })),
        limit,
      ),
      decisions: limitRows(
        decisions.map((row) => {
          const supersededBy = (row.supersededBy as unknown[]).map(String);
          return {
            id: String(row.id),
            choice: String(row.choice),
            reason: String(row.reason),
            by: nameOf(names, row.author),
            date: showDate(Number(row.at)),
            current: supersededBy.length === 0,
            supersedes: (row.supersedes as unknown[]).map(String),
            superseded_by: supersededBy,
          };
        }),
        limit,
      ),
    };
  }

  /** Current decisions, newest first. */
  async currentDecisions(limit = DEFAULT_ROW_LIMIT) {
    const rows = await this.#store.run(
      `MATCH (d:${LABELS.decision}) WHERE d.choice IS NOT NULL AND ${NOT_RETRACTED("d")} ` +
        `AND NOT EXISTS { MATCH (d)<-[:SUPERSEDES]-(newer:${LABELS.decision}) WHERE ${NOT_RETRACTED("newer")} } ` +
        `OPTIONAL MATCH (d)-[:BY]->(m:${LABELS.member}) ` +
        "RETURN d.id AS id, d.choice AS choice, d.reason AS reason, d.at AS at, m.key AS author " +
        "ORDER BY at DESC, id LIMIT $limit",
      { limit: limit + 1 },
    );
    const names = await this.memberNames();
    return limitRows(
      rows.map((row) => ({
        id: String(row.id),
        choice: String(row.choice),
        reason: String(row.reason),
        by: nameOf(names, row.author),
        date: showDate(Number(row.at)),
      })),
      limit,
    );
  }

  /** Work items, open ones by default. */
  async work(filter: { status?: "open" | "closed" | "all"; text?: string; limit?: number } = {}) {
    const status = filter.status ?? "open";
    const limit = filter.limit ?? DEFAULT_ROW_LIMIT;
    const rows = await this.#store.run(
      `MATCH (w:${LABELS.workItem}) WHERE w.title IS NOT NULL AND ${NOT_RETRACTED("w")} ` +
        "AND ($status = 'all' OR w.status = $status) " +
        "AND ($text IS NULL OR toLower(w.title) CONTAINS $text OR toLower(coalesce(w.goal, '')) CONTAINS $text) " +
        `OPTIONAL MATCH (w)-[:HAS]->(t:${LABELS.task}) WHERE t.title IS NOT NULL ` +
        "WITH w, collect(t.status) AS statuses " +
        "RETURN w.id AS id, w.title AS title, w.goal AS goal, w.status AS status, w.opened AS opened, " +
        "w.closed AS closed, size([s IN statuses WHERE s <> 'done']) AS openTasks, " +
        "size([s IN statuses WHERE s = 'done']) AS doneTasks ORDER BY opened DESC, id LIMIT $limit",
      { status, text: lowerOrNull(filter.text), limit: limit + 1 },
    );
    return limitRows(
      rows.map((row) => ({
        id: String(row.id),
        title: String(row.title),
        goal: row.goal === null ? null : String(row.goal),
        status: String(row.status),
        opened: row.opened === null ? null : showDate(Number(row.opened)),
        closed: row.closed === null ? null : showDate(Number(row.closed)),
        open_tasks: Number(row.openTasks),
        done_tasks: Number(row.doneTasks),
      })),
      limit,
    );
  }

  /** Tasks, open ones (not done) by default, with their live claims. */
  async tasks(
    filter: { status?: TaskStatusFilter; workItem?: string; text?: string; limit?: number } = {},
  ) {
    const status = filter.status ?? "open";
    const limit = filter.limit ?? DEFAULT_ROW_LIMIT;
    if (filter.workItem !== undefined) {
      requireId(filter.workItem, "work_item", "work");
    }
    const rows = await this.#store.run(
      `MATCH (t:${LABELS.task}) WHERE t.title IS NOT NULL AND ${NOT_RETRACTED("t")} ` +
        "AND ($status = 'all' OR ($status = 'open' AND t.status <> 'done') OR t.status = $status) " +
        "AND ($text IS NULL OR toLower(t.title) CONTAINS $text) " +
        `AND ($workItem IS NULL OR EXISTS { MATCH (:${LABELS.workItem} {id: $workItem})-[:HAS]->(t) }) ` +
        `OPTIONAL MATCH (w:${LABELS.workItem})-[:HAS]->(t) ` +
        "WITH t, collect(w.id) AS workItems " +
        `OPTIONAL MATCH (t)-[c:CLAIMED_BY]->(m:${LABELS.member}) WHERE c.until > $now AND ${NOT_RETRACTED("c")} AND ${NOT_RELEASED("c")} ` +
        "RETURN t.id AS id, t.title AS title, t.status AS status, t.statusNote AS note, t.at AS at, workItems, " +
        "collect(CASE WHEN c IS NULL THEN NULL ELSE {claim: c.id, member: m.key, until: c.until} END) AS claims " +
        "ORDER BY at, id LIMIT $limit",
      {
        status,
        text: lowerOrNull(filter.text),
        workItem: filter.workItem ?? null,
        now: this.#now(),
        limit: limit + 1,
      },
    );
    const names = await this.memberNames();
    return limitRows(
      rows.map((row) => ({
        id: String(row.id),
        title: String(row.title),
        status: String(row.status),
        note: row.note === null || row.note === undefined ? null : String(row.note),
        work_items: (row.workItems as unknown[]).map(String),
        claims: (row.claims as (Record<string, unknown> | null)[])
          .filter((claim): claim is Record<string, unknown> => claim !== null)
          .map((claim) => ({
            claim: String(claim.claim),
            by: nameOf(names, claim.member),
            mine: claim.member === this.me,
            until: showTime(Number(claim.until)),
          })),
      })),
      limit,
    );
  }

  /** Live claims on one task. */
  async liveClaims(task: string): Promise<{ claim: string; member: string; until: number }[]> {
    const rows = await this.#store.run(
      `MATCH (t:${LABELS.task} {id: $task})-[c:CLAIMED_BY]->(m:${LABELS.member}) ` +
        `WHERE c.until > $now AND ${NOT_RETRACTED("c")} AND ${NOT_RELEASED("c")} ` +
        "RETURN c.id AS claim, m.key AS member, c.until AS until ORDER BY claim",
      { task, now: this.#now() },
    );
    return rows.map((row) => ({
      claim: String(row.claim),
      member: String(row.member),
      until: Number(row.until),
    }));
  }

  /**
   * How something changed: the events that name an entity (an ID, or a name
   * such as "billing"), or every event since a time, oldest first.
   */
  async timeline(input: { entity?: string; since?: string | number; limit?: number }) {
    const limit = input.limit ?? DEFAULT_ROW_LIMIT;
    if (input.entity === undefined && input.since === undefined) {
      throw new ToolError('Pass "entity" (an ID or a name), "since" (a time), or both.');
    }
    let sinceMs = 0;
    try {
      sinceMs = input.since === undefined ? 0 : parseTime(input.since, "since");
    } catch (error) {
      throw asToolError(error);
    }
    const entity = input.entity?.trim();
    if (entity === "") {
      throw new ToolError('"entity" must not be blank.');
    }
    const byId = entity !== undefined && EVENT_ID_PATTERN.test(entity);
    const rows = await this.#store.run(
      `MATCH (e:${LABELS.event}) WHERE e.hlc >= $since ` +
        "AND ($entity IS NULL OR " +
        (byId ? "e.id = $entity OR e.json CONTAINS $entity" : "toLower(e.json) CONTAINS $entity") +
        ") RETURN e.id AS id, e.json AS json ORDER BY e.hlc, e.id LIMIT $limit",
      {
        since: String(sinceMs).padStart(15, "0"),
        entity: entity === undefined ? null : byId ? entity : entity.toLowerCase(),
        limit: limit + 1,
      },
    );
    const names = await this.memberNames();
    const retracted = await this.#retractedTargets();
    const dates = await this.#decisionDates();
    return limitRows(
      rows.map((row) => {
        const item = { id: String(row.id), event: JSON.parse(String(row.json)) as Event };
        return { ...this.#summary(item, names, dates), retracted: retracted.has(item.id) };
      }),
      limit,
    );
  }

  /** One sentence for an event, such as `Recorded a decision: use Stripe invoices`. */
  async describe(written: WrittenEvent): Promise<string> {
    return describeEvent(written.event, await this.memberNames(), await this.#decisionDates());
  }

  // ---- Helpers ----

  async #write<K extends EventKind>(
    kind: K,
    body: EventBody<K>,
    agent: string | undefined,
  ): Promise<WrittenEvent> {
    let written: WrittenEvent;
    try {
      written = await this.#writer.write(kind, body, agent);
    } catch (error) {
      if (error instanceof EventValidationError) {
        throw new ToolError(
          `The event was rejected: ${error.issues
            .map((issue) => `${argumentName(issue.path)}: ${issue.message}`)
            .join("; ")}. Fix the named argument and call again.`,
        );
      }
      throw error;
    }
    if (this.#listeners.size > 0) {
      const description = await this.describe(written);
      for (const listener of this.#listeners) {
        listener(written, description);
      }
    }
    return written;
  }

  async #requireTask(task: string): Promise<void> {
    requireId(task, "task", "tasks");
    const rows = await this.#store.run(
      `MATCH (t:${LABELS.task} {id: $id}) WHERE t.title IS NOT NULL AND ${NOT_RETRACTED("t")} RETURN t.id AS id`,
      { id: task },
    );
    if (rows.length === 0) {
      throw new ToolError(`No task has id "${task}". Call tasks to list task ids.`);
    }
  }

  async #eventsAfter(since: string | undefined): Promise<{ id: string; event: Event }[]> {
    const rows = await this.#store.run(
      `MATCH (e:${LABELS.event}) WHERE $since IS NULL OR e.hlc > $since ` +
        "RETURN e.id AS id, e.json AS json ORDER BY e.hlc, e.id",
      { since: since ?? null },
    );
    return rows.map((row) => ({
      id: String(row.id),
      event: JSON.parse(String(row.json)) as Event,
    }));
  }

  async #retractedTargets(): Promise<Set<string>> {
    const rows = await this.#store.run(`MATCH (r:${LABELS.retraction}) RETURN r.target AS target`);
    return new Set(rows.map((row) => String(row.target)));
  }

  async #decisionDates(): Promise<Map<string, number>> {
    const rows = await this.#store.run(
      `MATCH (d:${LABELS.decision}) WHERE d.at IS NOT NULL RETURN d.id AS id, d.at AS at`,
    );
    return new Map(rows.map((row) => [String(row.id), Number(row.at)]));
  }

  #summary(
    item: { id: string; event: Event },
    names: Map<string, string>,
    decisionDates: Map<string, number>,
  ) {
    const { event } = item;
    return {
      id: item.id,
      kind: event.kind,
      date: showTime(parseHlc(event.hlc).ms),
      by: nameOf(names, event.author),
      ...(event.agent === undefined ? {} : { agent: event.agent }),
      what: describeEvent(event, names, decisionDates),
    };
  }
}

/** One sentence for an event. `decisionDates` adds the date of a replaced decision. */
export function describeEvent(
  event: Event,
  names: Map<string, string>,
  decisionDates: Map<string, number>,
): string {
  switch (event.kind) {
    case "MemberAdded":
      return `Added member: ${event.body.name}`;
    case "FactAdded":
      return `Recorded a fact: ${event.body.text}`;
    case "DecisionMade": {
      const replaced = event.body.supersedes;
      const date = replaced === undefined ? undefined : decisionDates.get(replaced);
      const suffix =
        replaced === undefined
          ? ""
          : ` (replaces ${date === undefined ? replaced.slice(0, 8) : showDate(date)})`;
      return `Recorded a decision: ${event.body.choice}${suffix}`;
    }
    case "WorkItemOpened":
      return `Opened work item: ${event.body.title}`;
    case "WorkItemClosed":
      return `Closed a work item, moving ${event.body.moves.length} open tasks`;
    case "TaskCreated":
      return `Created task: ${event.body.title}`;
    case "TaskStatusChanged":
      return `Set a task to ${event.body.status}`;
    case "Claimed":
      return `Claimed a task until ${showTime(event.body.until)}`;
    case "Released":
      return "Released a claim";
    case "HandedOff":
      return `Handed off: done ${event.body.done}`;
    case "Retracted":
      return `${nameOf(names, event.author)} retracted an item`;
  }
}

/**
 * The body of a HandedOff event. Core's follow-up renames `left` to
 * `remaining`, so the field name lives only here.
 */
function handoffBody(task: string, done: string, remaining: string) {
  return { task, done, left: remaining };
}

// Core's event fields by the tool argument that carries them.
const ARGUMENT_NAMES: Record<string, string> = {
  "body.text": "text",
  "body.about": "about",
  "body.sources": "source",
  "body.choice": "choice",
  "body.reason": "reason",
  "body.supersedes": "supersedes",
  "body.basedOn": "based_on",
  "body.until": "until",
  "body.done": "done",
  "body.left": "remaining",
  "body.task": "task",
  agent: "agent",
};

function argumentName(path: string): string {
  for (const [field, name] of Object.entries(ARGUMENT_NAMES)) {
    if (path === field || path.startsWith(`${field}.`)) {
      return name + path.slice(field.length);
    }
  }
  return path || "(event)";
}

function requireId(value: string, argument: string, listTool: string): void {
  if (!EVENT_ID_PATTERN.test(value)) {
    throw new ToolError(
      `"${argument}" must be an ID of 64 lowercase hex characters. Call ${listTool} to find it.`,
    );
  }
}

function rejectSecrets(fields: Record<string, string>): void {
  for (const [field, text] of Object.entries(fields)) {
    const found = findSecret(text);
    if (found !== undefined) {
      throw new ToolError(
        `"${field}" looks like it contains ${found}. Commons never stores secrets: remove it and call again.`,
      );
    }
  }
}

function asToolError(error: unknown): unknown {
  return error instanceof TimeArgumentError ? new ToolError(error.message) : error;
}

function queryWords(query: string): string[] {
  const words = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 2);
  return [...new Set(words)].slice(0, MAX_LIST_LENGTH);
}

function lowerOrNull(text: string | undefined): string | null {
  const trimmed = text?.trim();
  return trimmed === undefined || trimmed === "" ? null : trimmed.toLowerCase();
}

function nameOf(names: Map<string, string>, key: unknown): string | null {
  if (key === null || key === undefined) {
    return null;
  }
  return names.get(String(key)) ?? String(key);
}

function limitRows<T>(rows: T[], limit: number): Rows<T> {
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}
