// A project's memory as the tools see it. Each write is one event through
// core's Projector. Each read uses core's read methods, or a Cypher query on
// the project's store with core's visibility predicates.
// Errors are ToolError, whose message says how to fix the call.

import { AsyncLocalStorage } from "node:async_hooks";
import {
  compareCodeUnits,
  DEFAULT_FACT_SCOPE,
  EVENT_ID_PATTERN,
  type Event,
  type EventBody,
  type EventKind,
  EventValidationError,
  type FactScope,
  formatHlc,
  GRAPH_LABELS,
  type GraphStore,
  type LiveClaim,
  liveClaim,
  MAX_LIST_LENGTH,
  type Projector,
  type ProvenDeviceKeys,
  parseHlc,
  RELATIONSHIPS,
  type SharedSkillView,
  type SOURCE_KINDS,
  type TASK_STATUSES,
  visibleNode,
} from "@commons/core";
import { proposedSkillFact, SetupError } from "@commons/core/setup";
import {
  briefSourceItems,
  prepareUpdateProposal,
  recallSourceItems,
  resolveBasedOn,
  sourceCitationProblem,
  type UpdateProposalInput,
} from "@commons/core/sources";
import {
  argumentName,
  briefToCheck,
  CheckInputError,
  check,
  DEFAULT_ROW_LIMIT,
  describeEvent,
  findSecret,
  isRename,
  nameOf,
  parseTime,
  parseUntil,
  recallMatches,
  showDate,
  showTime,
  TimeArgumentError,
  why,
} from "@commons/core/tools";
import { EventRejectedError, type EventWriter, type WrittenEvent } from "./event-writer.js";
import type { ProjectSettings } from "./project.js";

/** Thrown for a call that cannot be done. The message says how to fix it. */
export class ToolError extends Error {
  override readonly name = "ToolError";
}

/** Rows and whether more were left out. */
export type Rows<T> = { rows: T[]; truncated: boolean };

/**
 * An agent's place in the arrival log: how many arrivals it has been
 * briefed on, and the clock time (ms) of the last event it was briefed on.
 * Not when the agent ran: Commons records no activity times (tenet 4).
 */
export type BriefCursor = { position: number; at: number };

/**
 * Where this device keeps each agent's brief cursor, and the arrival log:
 * event IDs in the order this device first saw them. A brief walks the log,
 * not the clock, so an event synced in with an older clock still shows.
 */
export interface BriefCursors {
  /** A string is a cursor from before the arrival log: the clock value of the last event briefed. */
  get(agent: string): BriefCursor | string | undefined;
  set(agent: string, cursor: BriefCursor): Promise<void>;
  arrivals(): readonly string[];
  addArrivals(ids: readonly string[]): Promise<void>;
}

/** Called after each write, with a sentence that describes it. */
export type WriteListener = (
  written: WrittenEvent,
  description: string,
  origin: string | undefined,
) => void;

/** A write this memory made, with the sentence that describes it. */
export type RecordedEvent = WrittenEvent & { description: string };

// Which connection a write came from, such as one `commons run` session.
const writeOrigin = new AsyncLocalStorage<string>();

/**
 * Runs `work` with writes tagged as coming from `origin`, so a listener can
 * tell its own session's writes from another agent's with the same name.
 */
export function withOrigin<T>(origin: string | undefined, work: () => T): T {
  return origin === undefined ? work() : writeOrigin.run(origin, work);
}

export type SourceInput = { kind: (typeof SOURCE_KINDS)[number]; ref: string };

export type TaskStatusFilter = (typeof TASK_STATUSES)[number] | "open" | "all";

const L = GRAPH_LABELS;

// The member id that sorts first, for the smallest clock value at a millisecond.
const LOWEST_MEMBER_ID = "-";

export class ProjectMemory {
  readonly #store: GraphStore;
  readonly #projector: Projector;
  readonly #writer: EventWriter;
  readonly #settings: ProjectSettings;
  readonly #cursors: BriefCursors;
  readonly #now: () => number;
  readonly #listeners = new Set<WriteListener>();
  #arriving: Promise<unknown> = Promise.resolve();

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
  /**
   * Adds this device's member, with a proof of its keys when given. `invite`
   * is the invite key that signs this MemberAdded, for a device joining by
   * invite: core requires it on exactly those.
   */
  async addMember(
    name: string,
    device?: ProvenDeviceKeys,
    invite?: string,
  ): Promise<RecordedEvent> {
    return this.#write(
      "MemberAdded",
      {
        member: this.me,
        name,
        ...(device === undefined ? {} : { device }),
        ...(invite === undefined ? {} : { invite }),
      },
      undefined,
    );
  }

  /** Records a fact. */
  async remember(
    agent: string | undefined,
    input: {
      text: string;
      about?: string[];
      source: SourceInput;
      task?: string;
      scope?: FactScope;
    },
  ): Promise<RecordedEvent> {
    rejectSecrets({ text: input.text, source: input.source.ref });
    for (const name of input.about ?? []) {
      rejectSecrets({ about: name });
    }
    if (input.task !== undefined) {
      await this.#requireTask(input.task);
    }
    // A ref such as github:owner/repo#12 cites an imported item (LLD-10).
    const problem = await sourceCitationProblem(this.#projector, input.source.ref);
    if (problem !== null) {
      throw new ToolError(problem);
    }
    return this.#write(
      "FactAdded",
      {
        text: input.text,
        sources: [input.source],
        ...(input.about === undefined || input.about.length === 0 ? {} : { about: input.about }),
        ...(input.task === undefined ? {} : { task: input.task }),
        // Facts are private to this member unless the agent says they are for the project.
        scope: input.scope ?? DEFAULT_FACT_SCOPE,
      },
      agent,
    );
  }

  /** Records a decision, optionally replacing one or more. */
  async decide(
    agent: string | undefined,
    input: { choice: string; reason: string; supersedes?: string[]; basedOn?: string[] },
  ): Promise<RecordedEvent> {
    rejectSecrets({ choice: input.choice, reason: input.reason });
    const supersedes = [...new Set(input.supersedes ?? [])];
    if (supersedes.length > 0) {
      for (const id of supersedes) {
        requireId(id, "supersedes", "recall");
      }
      const known = new Set((await this.#projector.decisions()).map((decision) => decision.id));
      const missing = supersedes.find((id) => !known.has(id));
      if (missing !== undefined) {
        throw new ToolError(
          `No decision has id "${missing}". Call recall with words from that decision to find its id.`,
        );
      }
    }
    // Facts by ID, and imported items by reference such as github:owner/repo#12 (LLD-10).
    const resolved = await resolveBasedOn(this.#projector, [...new Set(input.basedOn ?? [])]);
    if (!resolved.ok) {
      throw new ToolError(resolved.message);
    }
    const basedOn = resolved.ids;
    if (resolved.facts.length > 0) {
      const facts = new Map((await this.#projector.facts()).map((fact) => [fact.id, fact]));
      // A decision in a synced project reaches teammates; a private fact
      // never does, so it cannot point at one (and so leak its ID).
      const kept = resolved.facts.find((id) => facts.get(id)?.scope === "private");
      if (kept !== undefined && this.#settings.sync !== undefined) {
        throw new ToolError(
          `Fact "${kept}" is private to this device, and this decision is shared with the project. Leave it out of based_on, or record the fact again with scope "project".`,
        );
      }
    }
    return this.#write(
      "DecisionMade",
      {
        choice: input.choice,
        reason: input.reason,
        ...(supersedes.length === 0 ? {} : { supersedes }),
        ...(basedOn.length === 0 ? {} : { basedOn }),
      },
      agent,
    );
  }

  /** Claims a task until a time or for a duration. */
  async claim(
    agent: string | undefined,
    input: { task: string; until: string | number },
  ): Promise<RecordedEvent> {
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
  ): Promise<{ claim: string; written: RecordedEvent }[]> {
    await this.#requireTask(input.task);
    const mine = (await this.liveClaims(input.task)).filter((claim) => claim.member === this.me);
    if (mine.length === 0) {
      throw new ToolError(
        `You hold no live claim on task "${input.task}". Call tasks to see who holds which claim.`,
      );
    }
    const released: { claim: string; written: RecordedEvent }[] = [];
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
  ): Promise<RecordedEvent> {
    rejectSecrets({ done: input.done, remaining: input.remaining });
    await this.#requireTask(input.task);
    return this.#write(
      "HandedOff",
      { task: input.task, done: input.done, remaining: input.remaining },
      agent,
    );
  }

  /**
   * Proposes an update to an imported GitHub or Notion item (LLD-12). It
   * sends nothing: a person approves it with `commons updates approve` or
   * the web app's Updates tab, once it ships.
   */
  async proposeUpdate(
    agent: string | undefined,
    input: UpdateProposalInput,
  ): Promise<RecordedEvent> {
    const prepared = await prepareUpdateProposal(this.#projector, input);
    if (!prepared.ok) {
      throw new ToolError(prepared.message);
    }
    rejectSecrets({ reason: prepared.body.reason });
    return this.#write("UpdateProposed", prepared.body, agent);
  }

  /**
   * Proposes a skill (LLD-13): a private fact on this device holding the
   * skill, which a person here shares with `commons share skill <id>`. An
   * agent never shares a skill itself; core refuses a SkillShared that
   * names an agent.
   */
  async proposeSkill(
    agent: string | undefined,
    input: { name: string; description: string; body: string },
  ): Promise<RecordedEvent> {
    let body: EventBody<"FactAdded">;
    try {
      body = proposedSkillFact(input);
    } catch (error) {
      throw error instanceof SetupError ? new ToolError(error.message) : error;
    }
    return this.#write("FactAdded", body, agent);
  }

  /** Opens a work item. Used by tests; no MCP tool writes it yet. */
  async openWorkItem(title: string, goal?: string): Promise<RecordedEvent> {
    return this.#write(
      "WorkItemOpened",
      { title, ...(goal === undefined ? {} : { goal }) },
      undefined,
    );
  }

  /** Creates a task. Used by tests; no MCP tool writes it yet. */
  async createTask(title: string, workItem?: string): Promise<RecordedEvent> {
    return this.#write(
      "TaskCreated",
      { title, ...(workItem === undefined ? {} : { workItem }) },
      undefined,
    );
  }

  // ---- Reads ----
  // Visibility (retractions, releases, references to events not yet arrived)
  // comes from core: its read methods and its visibleNode and liveClaim
  // predicates, so core's author and creator rules apply here too.

  /** Member names by member id. */
  async memberNames(): Promise<Map<string, string>> {
    const rows = await this.#store.run(`MATCH (m:${L.member}) RETURN m.key AS key, m.name AS name`);
    return new Map(rows.map((row) => [String(row.key), String(row.name ?? row.key)]));
  }

  /**
   * What changed since this agent's last brief, oldest first, at most
   * `limit` events. The cursor moves past only the events returned, so when
   * `truncated` is true the next brief continues from there.
   */
  async brief(agent: string, limit = DEFAULT_ROW_LIMIT) {
    await this.#catchUpArrivals();
    const saved = this.#cursors.get(agent);
    const cursor = typeof saved === "string" ? await this.#fromClockCursor(saved) : saved;
    const position = cursor?.position ?? 0;
    const arrivals = this.#cursors.arrivals();
    // The cursor moves by arrivals walked, not events found, so a line that
    // names no event (torn by a crash) is passed over once, not repeated.
    const walked = arrivals.slice(position, position + limit);
    const events = await this.#eventsByIds(walked);
    const truncated = arrivals.length > position + walked.length;
    const names = await this.memberNames();
    const hidden = await this.#hidden(events.map((item) => item.id));
    const renames = await this.#renames(events);
    const dates = await this.#decisionDates();
    // A brief shows only the rename that set an item's current title.
    const changes = events
      .filter(
        ({ id, event }) =>
          !hidden.has(id) &&
          (!isRename(event.kind) || renames.get(id) === "current") &&
          event.kind !== "Retracted" &&
          // One import can write hundreds of versions; open_items shows what is current.
          event.kind !== "SourceItemSeen",
      )
      .map((item) => this.#summary(item, names, dates));
    const disagreements = await this.#projector.disagreements(this.#now());
    const last = events.at(-1)?.event.hlc;
    await this.#cursors.set(agent, {
      position: position + walked.length,
      at: last === undefined ? (cursor?.at ?? 0) : parseHlc(last).ms,
    });
    const counts: Record<string, number> = {};
    for (const change of changes) {
      counts[change.kind] = (counts[change.kind] ?? 0) + 1;
    }
    return {
      since: cursor === undefined ? null : showTime(cursor.at),
      counts,
      changes: { rows: changes, truncated },
      ...(truncated ? { next: "More changes are waiting: call brief again." } : {}),
      disagreements,
      // The current decisions that no longer hold up (LLD-14): the count and the top flags.
      to_check: await briefToCheck(this.#store),
      // The open GitHub and Notion items in current milestones (LLD-10).
      open_items: limitRows(await briefSourceItems(this.#projector), limit),
      // The project's shared skills (LLD-13): get one as the MCP prompt
      // skill:<name> or the resource commons://skills/<name>.
      skills: await this.skillSummaries(),
    };
  }

  /** The current version of each shared skill, sorted by name. */
  sharedSkills(): Promise<SharedSkillView[]> {
    return this.#projector.sharedSkills();
  }

  /** The shared skills by name and description, as brief lists them. */
  async skillSummaries(): Promise<{ name: string; description: string }[]> {
    return (await this.#projector.sharedSkills()).map(({ name, description }) => ({
      name,
      description,
    }));
  }

  /**
   * Facts and decisions whose text matches the query's words, optionally as
   * of a time: only items recorded by then, and a decision is current as of
   * then if no decision recorded by then supersedes it.
   */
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
    // The candidates come from Cypher on the store, not from every fact in memory.
    const { facts, decisions } = await recallMatches(this.#store, words, at);
    return {
      as_of: showTime(at),
      facts: limitRows(facts, limit),
      decisions: limitRows(decisions, limit),
      items: limitRows(await recallSourceItems(this.#projector, words, at), limit),
    };
  }

  /**
   * Why a decision was made, hop by hop back through what it replaced, or
   * what rests on an imported item. The traversal is core's Cypher.
   */
  async why(input: { decision?: string; source?: string; limit?: number }) {
    const result = await why(this.#projector, this.#store, input);
    if (!result.ok) {
      throw new ToolError(result.message);
    }
    return result.value;
  }

  /**
   * Which current decisions no longer hold up, by what they rest on (LLD-14):
   * one decision, a task's decisions, or every current decision.
   */
  async check(input: { decision?: string | undefined; task?: string | undefined }) {
    try {
      return await check(this.#store, input);
    } catch (error) {
      throw error instanceof CheckInputError ? new ToolError(error.message) : error;
    }
  }

  /** Current decisions, newest first. */
  async currentDecisions(limit = DEFAULT_ROW_LIMIT) {
    const names = await this.memberNames();
    const rows = (await this.#projector.decisions())
      .filter((decision) => decision.current)
      .sort((a, b) => b.at - a.at || compareCodeUnits(a.id, b.id))
      .map((decision) => ({
        id: decision.id,
        choice: decision.choice,
        reason: decision.reason,
        by: nameOf(names, decision.author),
        date: showDate(decision.at),
      }));
    return limitRows(rows, limit);
  }

  /** Work items, open ones by default. */
  async work(filter: { status?: "open" | "closed" | "all"; text?: string; limit?: number } = {}) {
    const status = filter.status ?? "open";
    const text = lowerOrNull(filter.text);
    const tasks = await this.#projector.tasks();
    const rows = (await this.#projector.workItems())
      .filter((item) => status === "all" || item.status === status)
      .filter(
        (item) =>
          text === null ||
          item.title.toLowerCase().includes(text) ||
          (item.goal ?? "").toLowerCase().includes(text),
      )
      .sort((a, b) => b.opened - a.opened || compareCodeUnits(a.id, b.id))
      .map((item) => {
        const held = tasks.filter((task) => task.workItem === item.id);
        return {
          id: item.id,
          title: item.title,
          goal: item.goal,
          status: item.status,
          opened: showDate(item.opened),
          closed: item.closed === null ? null : showDate(item.closed),
          open_tasks: held.filter((task) => task.status !== "done").length,
          done_tasks: held.filter((task) => task.status === "done").length,
        };
      });
    return limitRows(rows, filter.limit ?? DEFAULT_ROW_LIMIT);
  }

  /** Tasks, open ones (not done) by default, with their live claims. */
  async tasks(
    filter: { status?: TaskStatusFilter; workItem?: string; text?: string; limit?: number } = {},
  ) {
    const status = filter.status ?? "open";
    const text = lowerOrNull(filter.text);
    if (filter.workItem !== undefined) {
      requireId(filter.workItem, "work_item", "work");
    }
    const names = await this.memberNames();
    const claims = await this.#liveClaimsByTask();
    const order = await this.#createdOrder();
    const rows = (await this.#projector.tasks())
      .filter(
        (task) =>
          status === "all" || (status === "open" ? task.status !== "done" : task.status === status),
      )
      .filter((task) => text === null || task.title.toLowerCase().includes(text))
      .filter((task) => filter.workItem === undefined || task.workItem === filter.workItem)
      .sort(
        (a, b) =>
          compareCodeUnits(order.get(a.id) ?? "", order.get(b.id) ?? "") ||
          compareCodeUnits(a.id, b.id),
      )
      .map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        note: task.statusNote,
        work_items: task.workItem === null ? [] : [task.workItem],
        claims: (claims.get(task.id) ?? []).map((claim) => ({
          claim: claim.claim,
          by: nameOf(names, claim.member),
          mine: claim.member === this.me,
          until: showTime(claim.until),
        })),
      }));
    return limitRows(rows, filter.limit ?? DEFAULT_ROW_LIMIT);
  }

  /** Live claims on one task. */
  async liveClaims(task: string): Promise<LiveClaim[]> {
    return (await this.#liveClaimsByTask()).get(task) ?? [];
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
    // A name is first narrowed by the JSON text, then checked against the
    // body's values, so a name such as "task" does not match a field name.
    const rows = await this.#store.run(
      `MATCH (e:${L.event}) WHERE e.hlc >= $since ` +
        "AND ($entity IS NULL OR " +
        (byId ? "e.id = $entity OR e.json CONTAINS $entity" : "toLower(e.json) CONTAINS $entity") +
        ") RETURN e.id AS id, e.json AS json ORDER BY e.hlc, e.id" +
        (byId || entity === undefined ? " LIMIT $limit" : ""),
      {
        // The smallest clock value at that millisecond.
        since: formatHlc({ ms: sinceMs, counter: 0, member: LOWEST_MEMBER_ID }),
        entity: entity === undefined ? null : byId ? entity : entity.toLowerCase(),
        limit: limit + 1,
      },
    );
    const named = entity === undefined || byId ? undefined : entity.toLowerCase();
    const found = rows.map((row) => ({
      id: String(row.id),
      event: JSON.parse(String(row.json)) as Event,
    }));
    const hidden = await this.#hidden(found.map((item) => item.id));
    const renames = await this.#renames(found);
    // Retracted text, and the title of a rename that does not count, is never
    // shown or searched. A counted rename replaced since is history: shown.
    const shown = (item: { id: string; event: Event }) =>
      !hidden.has(item.id) && (!isRename(item.event.kind) || renames.has(item.id));
    const items = found
      .filter(
        (item) =>
          named === undefined ||
          (shown(item) &&
            stringValues(item.event.body).some((value) => value.toLowerCase().includes(named))),
      )
      .slice(0, limit + 1);
    const names = await this.memberNames();
    const dates = await this.#decisionDates();
    return limitRows(
      items.map((item) => ({
        ...this.#summary(item, names, dates, shown(item)),
        retracted: hidden.has(item.id),
      })),
      limit,
    );
  }

  /**
   * One sentence for an event, such as `Recorded a decision: use Stripe
   * invoices`. It reads only the names and dates the sentence needs.
   */
  async describe(written: WrittenEvent): Promise<string> {
    const { event } = written;
    const names = new Map<string, string>();
    if (event.kind === "Retracted") {
      const rows = await this.#store.run(
        `MATCH (m:${L.member} {key: $key}) RETURN m.name AS name`,
        { key: event.author },
      );
      if (rows[0]?.name !== undefined && rows[0]?.name !== null) {
        names.set(event.author, String(rows[0].name));
      }
    }
    const dates = new Map<string, number>();
    if (event.kind === "DecisionMade" && (event.body.supersedes ?? []).length > 0) {
      const rows = await this.#store.run(
        `MATCH (d:${L.decision}) WHERE d.id IN $ids AND d.at IS NOT NULL RETURN d.id AS id, d.at AS at`,
        { ids: event.body.supersedes ?? [] },
      );
      for (const row of rows) {
        dates.set(String(row.id), Number(row.at));
      }
    }
    return describeEvent(event, names, dates);
  }

  // ---- Helpers ----

  async #write<K extends EventKind>(
    kind: K,
    body: EventBody<K>,
    agent: string | undefined,
  ): Promise<RecordedEvent> {
    let written: WrittenEvent;
    try {
      written = await this.#writer.write(kind, body, agent);
    } catch (error) {
      if (error instanceof EventRejectedError) {
        throw new ToolError(`Commons did not record this: ${error.message}.`);
      }
      if (error instanceof EventValidationError) {
        throw new ToolError(
          `The event was rejected: ${error.issues
            .map((issue) => `${argumentName(issue.path)}: ${issue.message}`)
            .join("; ")}. Fix the named argument and call again.`,
        );
      }
      throw error;
    }
    const description = await this.describe(written);
    const origin = writeOrigin.getStore();
    for (const listener of this.#listeners) {
      listener(written, description, origin);
    }
    return { ...written, description };
  }

  async #requireTask(task: string): Promise<void> {
    requireId(task, "task", "tasks");
    const rows = await this.#store.run(
      `MATCH (t:${L.task} {id: $id}) WHERE ${visibleNode("t")} RETURN t.id AS id`,
      { id: task },
    );
    if (rows.length === 0) {
      throw new ToolError(`No task has id "${task}". Call tasks to list task ids.`);
    }
  }

  // Live claims on every visible task, by task.
  async #liveClaimsByTask(): Promise<Map<string, LiveClaim[]>> {
    const rows = await this.#store.run(
      `MATCH (t:${L.task})-[c:${RELATIONSHIPS.claimedBy}]->(m:${L.member}) ` +
        `WHERE ${visibleNode("t")} AND ${liveClaim("c")} ` +
        "RETURN t.id AS task, c.id AS claim, m.key AS member, c.until AS until",
      { now: this.#now() },
    );
    const byTask = new Map<string, LiveClaim[]>();
    for (const row of rows) {
      const task = String(row.task);
      byTask.set(task, [
        ...(byTask.get(task) ?? []),
        { claim: String(row.claim), member: String(row.member), until: Number(row.until) },
      ]);
    }
    for (const list of byTask.values()) {
      list.sort((a, b) => compareCodeUnits(a.claim, b.claim));
    }
    return byTask;
  }

  // The clock of each task's creating event, so tasks list in creation order.
  async #createdOrder(): Promise<Map<string, string>> {
    const rows = await this.#store.run(
      `MATCH (e:${L.event}) WHERE e.kind = 'TaskCreated' RETURN e.id AS id, e.hlc AS hlc`,
    );
    return new Map(rows.map((row) => [String(row.id), String(row.hlc)]));
  }

  // Adds the events this device holds but the arrival log does not yet, in
  // clock order among themselves.
  // ponytail: reads every event ID per brief; record arrivals as the projector applies them if that gets slow.
  #catchUpArrivals(): Promise<void> {
    // One at a time, so two agents' briefs never both append the same events.
    const next = this.#arriving.then(() => this.#appendNewArrivals());
    this.#arriving = next.catch(() => undefined);
    return next;
  }

  async #appendNewArrivals(): Promise<void> {
    const known = new Set(this.#cursors.arrivals());
    const rows = await this.#store.run(
      `MATCH (e:${L.event}) RETURN e.id AS id ORDER BY e.hlc, e.id`,
    );
    const fresh = rows.map((row) => String(row.id)).filter((id) => !known.has(id));
    if (fresh.length > 0) {
      await this.#cursors.addArrivals(fresh);
    }
  }

  // A cursor kept before the arrival log, as a clock value: the arrivals up
  // to it, since the log starts in clock order.
  async #fromClockCursor(hlc: string): Promise<BriefCursor> {
    const rows = await this.#store.run(
      `MATCH (e:${L.event}) WHERE e.hlc <= $hlc RETURN e.id AS id`,
      { hlc },
    );
    const before = new Set(rows.map((row) => String(row.id)));
    const arrivals = this.#cursors.arrivals();
    // Just past the last arrival the old cursor covered.
    let position = arrivals.length;
    while (position > 0 && !before.has(arrivals[position - 1] as string)) {
      position -= 1;
    }
    return { position, at: parseHlc(hlc).ms };
  }

  // The events with these IDs, in the order given.
  async #eventsByIds(ids: readonly string[]): Promise<{ id: string; event: Event }[]> {
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.#store.run(
      `MATCH (e:${L.event}) WHERE e.id IN $ids RETURN e.id AS id, e.json AS json`,
      { ids: [...ids] },
    );
    const byId = new Map(rows.map((row) => [String(row.id), String(row.json)]));
    return ids
      .filter((id) => byId.has(id))
      .map((id) => ({ id, event: JSON.parse(byId.get(id) as string) as Event }));
  }

  // The IDs among `ids` whose node or claim is not visible (retracted).
  async #hidden(ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const nodes = await this.#store.run(
      `MATCH (n) WHERE n.id IN $ids AND n.author IS NOT NULL AND NOT ${visibleNode("n")} RETURN n.id AS id`,
      { ids: [...ids] },
    );
    const claims = await this.#store.run(
      `MATCH ()-[c:${RELATIONSHIPS.claimedBy}]->() WHERE c.id IN $ids AND c.retracted IS NOT NULL RETURN c.id AS id`,
      { ids: [...ids] },
    );
    return new Set([...nodes, ...claims].map((row) => String(row.id)));
  }

  // The counted renames among `items`, and which set the current title.
  async #renames(items: readonly { id: string; event: Event }[]) {
    const ids = items.filter((item) => isRename(item.event.kind)).map((item) => item.id);
    return ids.length === 0 ? new Map<string, string>() : this.#projector.renames(ids);
  }

  async #decisionDates(): Promise<Map<string, number>> {
    const rows = await this.#store.run(
      `MATCH (d:${L.decision}) WHERE d.at IS NOT NULL RETURN d.id AS id, d.at AS at`,
    );
    return new Map(rows.map((row) => [String(row.id), Number(row.at)]));
  }

  #summary(
    item: { id: string; event: Event },
    names: Map<string, string>,
    decisionDates: Map<string, number>,
    text = true,
  ) {
    const { event } = item;
    return {
      id: item.id,
      kind: event.kind,
      date: showTime(parseHlc(event.hlc).ms),
      by: nameOf(names, event.author),
      ...(event.agent === undefined ? {} : { agent: event.agent }),
      what: describeEvent(event, names, decisionDates, text),
    };
  }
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

// Every string inside a value, at any depth.
function stringValues(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap(stringValues);
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(stringValues);
  }
  return [];
}

function lowerOrNull(text: string | undefined): string | null {
  const trimmed = text?.trim();
  return trimmed === undefined || trimmed === "" ? null : trimmed.toLowerCase();
}

function limitRows<T>(rows: T[], limit: number): Rows<T> {
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}
