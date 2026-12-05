// The assistant's tools: the same ten Commons tools as the daemon's MCP
// server (apps/daemon/src/mcp.ts), with the same names, arguments, results,
// and error messages, run in-process against the worker's project store.
// Each write is one event through the project's Projector, tagged with the
// assistant's agent name. A view-only `update_plan` tool, which writes
// nothing, lets the model show its plan in the live view as ACP agents do.
//
// The daemon's ProjectMemory runs on Node; this file mirrors it for the
// browser until that logic moves into core, where both can share it.

import {
  compareCodeUnits,
  DEFAULT_FACT_SCOPE,
  EVENT_ID_PATTERN,
  type Event,
  type EventBody,
  type EventKind,
  FACT_SCOPES,
  formatHlc,
  GRAPH_LABELS,
  type LiveClaim,
  liveClaim,
  MAX_CLAIM_MS,
  MAX_LIST_LENGTH,
  parseHlc,
  RELATIONSHIPS,
  SOURCE_KINDS,
  TASK_STATUSES,
  visibleNode,
} from "@commons/core";
import { z } from "zod";
import type { PlanEntry } from "../../app/agent/session";
import type { ProjectStore } from "../project";
import type { ToolSpec } from "./provider";

/** The default number of rows a read returns, as in the daemon. */
export const DEFAULT_ROW_LIMIT = 20;

/** The most rows a read returns, as in the daemon. */
export const MAX_ROW_LIMIT = 100;

/** The ten Commons tools, in the daemon's order. */
export const COMMONS_TOOL_NAMES = [
  "brief",
  "recall",
  "remember",
  "decide",
  "work",
  "tasks",
  "claim",
  "release",
  "handoff",
  "timeline",
] as const;

/** One of COMMONS_TOOL_NAMES. */
export type CommonsToolName = (typeof COMMONS_TOOL_NAMES)[number];

/** The view-only tool that sends the plan to the live view. */
export const PLAN_TOOL = "update_plan";

/** Thrown for a call that cannot be done. The message says how to fix it. */
export class ToolError extends Error {
  override readonly name = "ToolError";
}

/** What the tools need from the worker. */
export type ToolContext = {
  store: ProjectStore;
  /** This device's member id. */
  me: string;
  now(): number;
  /** Writes one event as the assistant, and returns its ID. Throws ToolError if it is refused. */
  write<K extends EventKind>(kind: K, body: EventBody<K>): Promise<string>;
  /** Where the assistant's brief cursor is kept for this project. */
  cursor: { get(): string | undefined; set(hlc: string): void };
};

/** A row in the live view for a write: what it recorded, and what it links to. */
export type MemoryEffect = {
  /** The live view's row. */
  text: string;
  /** The `recorded` sentence of the tool's result, as the daemon writes it. */
  recorded: string;
  link: { kind: "decision" | "task" | "fact"; title: string } | null;
  kind: EventKind;
};

/** A tool's outcome: its JSON result, and the writes it made. */
export type ToolOutcome = { value: unknown; effects: MemoryEffect[]; plan?: PlanEntry[] };

// ---- Arguments, as the daemon's MCP server declares them ----

const id = z.string().describe("An ID: 64 lowercase hex characters");
const limit = z
  .number()
  .int()
  .min(1)
  .max(MAX_ROW_LIMIT)
  .optional()
  .describe(`Most rows to return, ${DEFAULT_ROW_LIMIT} by default, at most ${MAX_ROW_LIMIT}`);
const time = z
  .union([z.string(), z.number()])
  .describe("An ISO 8601 time such as 2026-12-04T15:00:00Z, or epoch milliseconds");

const SCHEMAS = {
  brief: z.object({ limit }),
  recall: z.object({
    query: z.string().describe("Words to look for, such as 'tax rounding'"),
    as_of: time.optional(),
    limit,
  }),
  remember: z.object({
    text: z.string().describe("The fact, in one or two sentences"),
    about: z.array(z.string()).optional().describe("Names of what the fact is about"),
    source: z
      .object({
        kind: z.enum(SOURCE_KINDS),
        ref: z.string().describe("For example src/tax.ts@3f2a1c, a URL, or a command"),
      })
      .describe("Where the fact came from"),
    scope: z
      .enum(FACT_SCOPES)
      .optional()
      .describe(
        `Who the fact is for: "${DEFAULT_FACT_SCOPE}" (the default) keeps it to you, "project" is for the whole project`,
      ),
    task: id.optional().describe("The task you learned it while doing"),
  }),
  decide: z.object({
    choice: z.string().describe("What was decided"),
    reason: z.string().describe("Why"),
    supersedes: z
      .union([id, z.array(id).min(1)])
      .optional()
      .describe("The decision this one replaces, or a list of decisions"),
    based_on: z.array(id).optional().describe("Facts the decision rests on"),
  }),
  work: z.object({
    filter: z
      .object({
        status: z.enum(["open", "closed", "all"]).optional(),
        text: z.string().optional().describe("Words in the title or goal"),
      })
      .optional(),
    limit,
  }),
  tasks: z.object({
    filter: z
      .object({
        status: z.enum([...TASK_STATUSES, "open", "all"]).optional(),
        work_item: id.optional(),
        text: z.string().optional().describe("Words in the title"),
      })
      .optional(),
    limit,
  }),
  claim: z.object({
    task: id,
    until: z
      .union([z.string(), z.number()])
      .describe('A duration such as "2h" or "90m", or an ISO 8601 time'),
  }),
  release: z.object({ task: id }),
  handoff: z.object({
    task: id,
    done: z.string().describe("What you finished"),
    remaining: z.string().describe("What is left to do"),
  }),
  timeline: z.object({
    entity: z.string().optional().describe("An ID, or a name such as 'billing'"),
    since: time.optional(),
    limit,
  }),
} satisfies Record<CommonsToolName, z.ZodType>;

const DESCRIPTIONS: Record<CommonsToolName, string> = {
  brief:
    "What changed in the project since you last called brief: new facts, decisions, tasks, claims, and open disagreements.",
  recall:
    "Facts and decisions relevant to a query, matched by words, optionally as they stood at a past time.",
  remember:
    "Record a fact you learned. Every fact needs a source: a file and commit, a URL, or the command whose output showed it.",
  decide:
    "Record a decision with its reason. To change an earlier decision, pass its id as supersedes: the old one stays in the history.",
  work: "List work items with their open and finished task counts.",
  tasks: "List tasks with their status and live claims. By default, every task that is not done.",
  claim: "Claim a task so other agents pick something else. Claims last at most 7 days.",
  release: "Give back your claim on a task.",
  handoff: "Record what you finished on a task and what is left, for the next agent.",
  timeline:
    "How something changed over time: the events that name an entity (an ID or a name), or every event since a time.",
};

const PLAN_SCHEMA = z.object({
  entries: z
    .array(
      z.object({
        content: z.string().max(200).describe("The step, in a few words"),
        priority: z.enum(["high", "medium", "low"]),
        status: z.enum(["pending", "in_progress", "completed"]),
      }),
    )
    .max(20)
    .describe("Every step of the plan, in order. Send the whole list on every change."),
});

/** The read-only tools. The live view shows them as tool calls; the others as memory actions. */
export const READ_TOOLS: ReadonlySet<string> = new Set([
  "brief",
  "recall",
  "work",
  "tasks",
  "timeline",
]);

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _unused, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

/** Every tool the model is offered: the ten Commons tools and the plan tool. */
export function toolSpecs(): ToolSpec[] {
  return [
    ...COMMONS_TOOL_NAMES.map((name) => ({
      name,
      description: DESCRIPTIONS[name],
      inputSchema: jsonSchema(SCHEMAS[name]),
    })),
    {
      name: PLAN_TOOL,
      description:
        "Show the person your plan for this request as a checklist. It writes nothing to the project.",
      inputSchema: jsonSchema(PLAN_SCHEMA),
    },
  ];
}

/** Runs one tool call. Throws ToolError for a call the model should fix. */
export async function runTool(
  context: ToolContext,
  name: string,
  input: unknown,
): Promise<ToolOutcome> {
  if (input === undefined) {
    throw new ToolError("The arguments are not a JSON object. Send them as one and call again.");
  }
  if (name === PLAN_TOOL) {
    const args = parse(PLAN_SCHEMA, input);
    return { value: { shown: args.entries.length }, effects: [], plan: args.entries };
  }
  if (!(COMMONS_TOOL_NAMES as readonly string[]).includes(name)) {
    throw new ToolError(`There is no tool named "${name}".`);
  }
  const tool = name as CommonsToolName;
  const memory = new BrowserMemory(context);
  switch (tool) {
    case "brief": {
      const args = parse(SCHEMAS.brief, input);
      return { value: await memory.brief(args.limit), effects: [] };
    }
    case "recall": {
      const args = parse(SCHEMAS.recall, input);
      return { value: await memory.recall(args.query, args.as_of, args.limit), effects: [] };
    }
    case "remember": {
      const args = parse(SCHEMAS.remember, input);
      const { id: fact, effect } = await memory.remember(args);
      return {
        value: { id: fact, recorded: effect.recorded, scope: args.scope ?? DEFAULT_FACT_SCOPE },
        effects: [effect],
      };
    }
    case "decide": {
      const args = parse(SCHEMAS.decide, input);
      const { id: decision, effect } = await memory.decide({
        choice: args.choice,
        reason: args.reason,
        supersedes:
          args.supersedes === undefined
            ? []
            : Array.isArray(args.supersedes)
              ? args.supersedes
              : [args.supersedes],
        basedOn: args.based_on ?? [],
      });
      return { value: { id: decision, recorded: effect.recorded }, effects: [effect] };
    }
    case "work": {
      const args = parse(SCHEMAS.work, input);
      return {
        value: await memory.work(args.filter?.status, args.filter?.text, args.limit),
        effects: [],
      };
    }
    case "tasks": {
      const args = parse(SCHEMAS.tasks, input);
      return {
        value: await memory.tasks(
          args.filter?.status,
          args.filter?.work_item,
          args.filter?.text,
          args.limit,
        ),
        effects: [],
      };
    }
    case "claim": {
      const args = parse(SCHEMAS.claim, input);
      const { id: claim, effect } = await memory.claim(args.task, args.until);
      return { value: { claim, recorded: effect.recorded }, effects: [effect] };
    }
    case "release": {
      const args = parse(SCHEMAS.release, input);
      const released = await memory.release(args.task);
      return {
        value: { released: released.map((item) => item.claim) },
        effects: released.map((item) => item.effect),
      };
    }
    case "handoff": {
      const args = parse(SCHEMAS.handoff, input);
      const { id: handoff, effect } = await memory.handoff(args.task, args.done, args.remaining);
      return { value: { id: handoff, recorded: effect.recorded }, effects: [effect] };
    }
    case "timeline": {
      const args = parse(SCHEMAS.timeline, input);
      return { value: await memory.timeline(args.entity, args.since, args.limit), effects: [] };
    }
  }
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(arguments)"}: ${issue.message}`)
      .join("; ");
    throw new ToolError(`The arguments are not valid: ${issues}. Fix them and call again.`);
  }
  return result.data;
}

// ---- The project's memory, as the daemon's ProjectMemory reads and writes it ----

type Rows<T> = { rows: T[]; truncated: boolean };

const L = GRAPH_LABELS;

// The member id that sorts first, for the smallest clock value at a millisecond.
const LOWEST_MEMBER_ID = "-";

class BrowserMemory {
  readonly #context: ToolContext;

  constructor(context: ToolContext) {
    this.#context = context;
  }

  get #store() {
    return this.#context.store.store;
  }

  get #projector() {
    return this.#context.store.projector;
  }

  async remember(input: {
    text: string;
    about?: string[] | undefined;
    source: { kind: (typeof SOURCE_KINDS)[number]; ref: string };
    task?: string | undefined;
    scope?: (typeof FACT_SCOPES)[number] | undefined;
  }) {
    rejectSecrets({ text: input.text, source: input.source.ref });
    for (const name of input.about ?? []) {
      rejectSecrets({ about: name });
    }
    if (input.task !== undefined) {
      await this.#requireTask(input.task);
    }
    const fact = await this.#context.write("FactAdded", {
      text: input.text,
      sources: [input.source],
      ...(input.about === undefined || input.about.length === 0 ? {} : { about: input.about }),
      ...(input.task === undefined ? {} : { task: input.task }),
      // Facts are private to this member unless the assistant says they are for the project.
      scope: input.scope ?? DEFAULT_FACT_SCOPE,
    });
    return {
      id: fact,
      effect: {
        text: `Recorded a fact: ${input.text}`,
        recorded: `Recorded a fact: ${input.text}`,
        link: { kind: "fact" as const, title: shorten(input.text) },
        kind: "FactAdded" as const,
      },
    };
  }

  async decide(input: { choice: string; reason: string; supersedes: string[]; basedOn: string[] }) {
    rejectSecrets({ choice: input.choice, reason: input.reason });
    const supersedes = [...new Set(input.supersedes)];
    const known = new Map((await this.#projector.decisions()).map((d) => [d.id, d]));
    for (const old of supersedes) {
      requireId(old, "supersedes", "recall");
      if (!known.has(old)) {
        throw new ToolError(
          `No decision has id "${old}". Call recall with words from that decision to find its id.`,
        );
      }
    }
    const basedOn = [...new Set(input.basedOn)];
    if (basedOn.length > 0) {
      const facts = new Set((await this.#projector.facts()).map((fact) => fact.id));
      for (const fact of basedOn) {
        requireId(fact, "based_on", "recall");
        if (!facts.has(fact)) {
          throw new ToolError(
            `No fact has id "${fact}". Call recall with words from that fact to find its id.`,
          );
        }
      }
    }
    const decision = await this.#context.write("DecisionMade", {
      choice: input.choice,
      reason: input.reason,
      ...(supersedes.length === 0 ? {} : { supersedes }),
      ...(basedOn.length === 0 ? {} : { basedOn }),
    });
    const replaced = supersedes.map((old) => {
      const at = known.get(old)?.at;
      return at === undefined ? old.slice(0, 8) : showDate(at);
    });
    const suffix = replaced.length === 0 ? "" : ` (replaces ${replaced.join(", ")})`;
    const recorded = `Recorded a decision: ${input.choice}${suffix}`;
    return {
      id: decision,
      effect: {
        text: recorded,
        recorded,
        link: { kind: "decision" as const, title: shorten(input.choice) },
        kind: "DecisionMade" as const,
      },
    };
  }

  async claim(task: string, untilInput: string | number) {
    const title = await this.#requireTask(task);
    const until = parseUntil(untilInput, this.#context.now());
    const claim = await this.#context.write("Claimed", { task, until });
    return {
      id: claim,
      effect: {
        text: `Claimed ${title}, until ${showTime(until)}`,
        recorded: `Claimed a task until ${showTime(until)}`,
        link: { kind: "task" as const, title },
        kind: "Claimed" as const,
      },
    };
  }

  async release(task: string) {
    const title = await this.#requireTask(task);
    const mine = ((await this.#liveClaimsByTask()).get(task) ?? []).filter(
      (claim) => claim.member === this.#context.me,
    );
    if (mine.length === 0) {
      throw new ToolError(
        `You hold no live claim on task "${task}". Call tasks to see who holds which claim.`,
      );
    }
    const released: { claim: string; effect: MemoryEffect }[] = [];
    for (const claim of mine) {
      await this.#context.write("Released", { claim: claim.claim });
      released.push({
        claim: claim.claim,
        effect: {
          text: `Released ${title}`,
          recorded: "Released a claim",
          link: { kind: "task", title },
          kind: "Released",
        },
      });
    }
    return released;
  }

  async handoff(task: string, done: string, remaining: string) {
    rejectSecrets({ done, remaining });
    const title = await this.#requireTask(task);
    const handoff = await this.#context.write("HandedOff", { task, done, remaining });
    return {
      id: handoff,
      effect: {
        text: `Handed off ${title}: done ${done}`,
        recorded: `Handed off: done ${done}`,
        link: { kind: "task" as const, title },
        kind: "HandedOff" as const,
      },
    };
  }

  async memberNames(): Promise<Map<string, string>> {
    const rows = await this.#store.run(`MATCH (m:${L.member}) RETURN m.key AS key, m.name AS name`);
    return new Map(rows.map((row) => [String(row.key), String(row.name ?? row.key)]));
  }

  /** What changed since the assistant's last brief on this project, oldest first. */
  async brief(limit = DEFAULT_ROW_LIMIT) {
    const since = this.#context.cursor.get();
    const page = await this.#eventsAfter(since, limit + 1);
    const truncated = page.length > limit;
    const events = page.slice(0, limit);
    const latest = events.at(-1)?.event.hlc ?? since;
    const names = await this.memberNames();
    const hidden = await this.#hidden(events.map((item) => item.id));
    const dates = await this.#decisionDates();
    const changes = events
      .filter(({ id, event }) => !hidden.has(id) && event.kind !== "Retracted")
      .map((item) => this.#summary(item, names, dates));
    const disagreements = await this.#projector.disagreements(this.#context.now());
    if (latest !== undefined) {
      this.#context.cursor.set(latest);
    }
    const counts: Record<string, number> = {};
    for (const change of changes) {
      counts[change.kind] = (counts[change.kind] ?? 0) + 1;
    }
    return {
      since: since === undefined ? null : showTime(parseHlc(since).ms),
      counts,
      changes: { rows: changes, truncated },
      ...(truncated ? { next: "More changes are waiting: call brief again." } : {}),
      disagreements,
    };
  }

  async recall(query: string, asOf?: string | number, limit = DEFAULT_ROW_LIMIT) {
    const words = queryWords(query);
    if (words.length === 0) {
      throw new ToolError('"query" needs at least one word of two or more letters.');
    }
    const at = asOf === undefined ? this.#context.now() : parseTime(asOf, "as_of");
    const names = await this.memberNames();
    const facts = (await this.#projector.facts())
      .filter((fact) => fact.at <= at)
      .map((fact) => ({ fact, score: score(words, [fact.text, ...fact.about]) }))
      .filter((item) => item.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score || b.fact.at - a.fact.at || compareCodeUnits(a.fact.id, b.fact.id),
      )
      .map(({ fact }) => ({
        id: fact.id,
        text: fact.text,
        about: fact.about,
        sources: fact.sources.map((source) => `${source.kind}: ${source.ref}`),
        scope: fact.scope,
        by: nameOf(names, fact.author),
        date: showDate(fact.at),
      }));
    const known = (await this.#projector.decisions()).filter((decision) => decision.at <= at);
    const supersededBy = new Map<string, string[]>();
    for (const decision of known) {
      for (const old of decision.supersedes) {
        supersededBy.set(old, [...(supersededBy.get(old) ?? []), decision.id]);
      }
    }
    const decisions = known
      .map((decision) => ({ decision, score: score(words, [decision.choice, decision.reason]) }))
      .filter((item) => item.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.decision.at - a.decision.at ||
          compareCodeUnits(a.decision.id, b.decision.id),
      )
      .map(({ decision }) => {
        const newer = (supersededBy.get(decision.id) ?? []).sort(compareCodeUnits);
        return {
          id: decision.id,
          choice: decision.choice,
          reason: decision.reason,
          by: nameOf(names, decision.author),
          date: showDate(decision.at),
          current: newer.length === 0,
          supersedes: decision.supersedes,
          superseded_by: newer,
        };
      });
    return {
      as_of: showTime(at),
      facts: limitRows(facts, limit),
      decisions: limitRows(decisions, limit),
    };
  }

  async work(status: "open" | "closed" | "all" = "open", text?: string, limit?: number) {
    const words = lowerOrNull(text);
    const tasks = await this.#projector.tasks();
    const rows = (await this.#projector.workItems())
      .filter((item) => status === "all" || item.status === status)
      .filter(
        (item) =>
          words === null ||
          item.title.toLowerCase().includes(words) ||
          (item.goal ?? "").toLowerCase().includes(words),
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
    return limitRows(rows, limit ?? DEFAULT_ROW_LIMIT);
  }

  async tasks(
    status: (typeof TASK_STATUSES)[number] | "open" | "all" = "open",
    workItem?: string,
    text?: string,
    limit?: number,
  ) {
    const words = lowerOrNull(text);
    if (workItem !== undefined) {
      requireId(workItem, "work_item", "work");
    }
    const names = await this.memberNames();
    const claims = await this.#liveClaimsByTask();
    const order = await this.#createdOrder();
    const rows = (await this.#projector.tasks())
      .filter(
        (task) =>
          status === "all" || (status === "open" ? task.status !== "done" : task.status === status),
      )
      .filter((task) => words === null || task.title.toLowerCase().includes(words))
      .filter((task) => workItem === undefined || task.workItem === workItem)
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
          mine: claim.member === this.#context.me,
          until: showTime(claim.until),
        })),
      }));
    return limitRows(rows, limit ?? DEFAULT_ROW_LIMIT);
  }

  async timeline(entityInput?: string, since?: string | number, limit = DEFAULT_ROW_LIMIT) {
    if (entityInput === undefined && since === undefined) {
      throw new ToolError('Pass "entity" (an ID or a name), "since" (a time), or both.');
    }
    const sinceMs = since === undefined ? 0 : parseTime(since, "since");
    const entity = entityInput?.trim();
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
        since: formatHlc({ ms: sinceMs, counter: 0, member: LOWEST_MEMBER_ID }),
        entity: entity === undefined ? null : byId ? entity : entity.toLowerCase(),
        limit: limit + 1,
      },
    );
    const named = entity === undefined || byId ? undefined : entity.toLowerCase();
    const items = rows
      .map((row) => ({ id: String(row.id), event: JSON.parse(String(row.json)) as Event }))
      .filter(
        (item) =>
          named === undefined ||
          stringValues(item.event.body).some((value) => value.toLowerCase().includes(named)),
      )
      .slice(0, limit + 1);
    const names = await this.memberNames();
    const hidden = await this.#hidden(items.map((item) => item.id));
    const dates = await this.#decisionDates();
    return limitRows(
      items.map((item) => ({
        ...this.#summary(item, names, dates),
        retracted: hidden.has(item.id),
      })),
      limit,
    );
  }

  // Checks a task id and returns the task's title.
  async #requireTask(task: string): Promise<string> {
    requireId(task, "task", "tasks");
    const rows = await this.#store.run(
      `MATCH (t:${L.task} {id: $id}) WHERE ${visibleNode("t")} RETURN t.title AS title`,
      { id: task },
    );
    const row = rows[0];
    if (row === undefined) {
      throw new ToolError(`No task has id "${task}". Call tasks to list task ids.`);
    }
    return String(row.title ?? task.slice(0, 8));
  }

  async #liveClaimsByTask(): Promise<Map<string, LiveClaim[]>> {
    const rows = await this.#store.run(
      `MATCH (t:${L.task})-[c:${RELATIONSHIPS.claimedBy}]->(m:${L.member}) ` +
        `WHERE ${visibleNode("t")} AND ${liveClaim("c")} ` +
        "RETURN t.id AS task, c.id AS claim, m.key AS member, c.until AS until",
      { now: this.#context.now() },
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

  async #createdOrder(): Promise<Map<string, string>> {
    const rows = await this.#store.run(
      `MATCH (e:${L.event}) WHERE e.kind = 'TaskCreated' RETURN e.id AS id, e.hlc AS hlc`,
    );
    return new Map(rows.map((row) => [String(row.id), String(row.hlc)]));
  }

  async #eventsAfter(since: string | undefined, limit: number) {
    const rows = await this.#store.run(
      `MATCH (e:${L.event}) WHERE $since IS NULL OR e.hlc > $since ` +
        "RETURN e.id AS id, e.json AS json ORDER BY e.hlc, e.id LIMIT $limit",
      { since: since ?? null, limit },
    );
    return rows.map((row) => ({
      id: String(row.id),
      event: JSON.parse(String(row.json)) as Event,
    }));
  }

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

/** One sentence for an event, as the daemon's brief and timeline write it. */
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
      const replaced = (event.body.supersedes ?? []).map((old) => {
        const date = decisionDates.get(old);
        return date === undefined ? old.slice(0, 8) : showDate(date);
      });
      const suffix = replaced.length === 0 ? "" : ` (replaces ${replaced.join(", ")})`;
      return `Recorded a decision: ${event.body.choice}${suffix}`;
    }
    case "WorkItemOpened":
      return `Opened work item: ${event.body.title}`;
    case "WorkItemClosed": {
      const moved = event.body.moves.length;
      return `Closed a work item, moving ${moved} open ${moved === 1 ? "task" : "tasks"}`;
    }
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
    default:
      return `Recorded a ${(event as { kind: string }).kind} event`;
  }
}

// ---- Helpers, as in the daemon ----

const TITLE_LENGTH = 80;

function shorten(text: string): string {
  return text.length <= TITLE_LENGTH ? text : `${text.slice(0, TITLE_LENGTH - 1)}…`;
}

function requireId(value: string, argument: string, listTool: string): void {
  if (!EVENT_ID_PATTERN.test(value)) {
    throw new ToolError(
      `"${argument}" must be an ID of 64 lowercase hex characters. Call ${listTool} to find it.`,
    );
  }
}

// The daemon's first-pass secret scanner (apps/daemon/src/secrets.ts): known key shapes only.
const SECRET_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: "a private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "an AWS access key id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "a GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: "an Anthropic API key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: "an OpenAI API key", pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/ },
  { name: "a Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: "an npm token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { name: "a GitHub token", pattern: /\bgithub_pat_[A-Za-z0-9_]{22,}/ },
  {
    name: "an AWS secret access key",
    pattern: /aws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}/i,
  },
  { name: "a Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "a Stripe secret key", pattern: /\b[sr]k_live_[0-9A-Za-z]{16,}/ },
  { name: "a password in a URL", pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i },
  {
    name: "a JSON Web Token",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  },
];

/** The kind of secret found in `text`, or undefined. Never returns the secret itself. */
export function findSecret(text: string): string | undefined {
  return SECRET_PATTERNS.find(({ pattern }) => pattern.test(text))?.name;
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

const DURATION_PATTERN = /^(\d+)\s*(m|min|minutes?|h|hours?|d|days?)$/i;
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

function parseTime(value: string | number, argument: string): number {
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isSafeInteger(ms) || ms < 0) {
    throw new ToolError(
      `"${argument}" must be an ISO 8601 time such as "2026-12-04T15:00:00Z", or epoch milliseconds.`,
    );
  }
  return ms;
}

function parseUntil(value: string | number, now: number): number {
  const duration = typeof value === "string" ? DURATION_PATTERN.exec(value.trim()) : null;
  let until: number;
  if (duration !== null) {
    const unit = (duration[2] ?? "m").charAt(0).toLowerCase();
    until = now + Number(duration[1]) * (UNIT_MS[unit] ?? 0);
  } else {
    try {
      until = parseTime(value, "until");
    } catch {
      throw new ToolError(
        '"until" must be a duration such as "90m", "2h", or "1d", or an ISO 8601 time.',
      );
    }
  }
  if (until <= now) {
    throw new ToolError('"until" must be in the future.');
  }
  if (until - now > MAX_CLAIM_MS) {
    throw new ToolError('"until" can be at most 7 days ahead. Claim again later to extend.');
  }
  return until;
}

function showTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function showDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function queryWords(query: string): string[] {
  const words = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 2);
  return [...new Set(words)].slice(0, MAX_LIST_LENGTH);
}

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

function score(words: readonly string[], texts: readonly string[]): number {
  const lower = texts.map((text) => text.toLowerCase());
  return words.filter((word) => lower.some((text) => text.includes(word))).length;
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
