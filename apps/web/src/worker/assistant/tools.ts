// The assistant's tools: the same fourteen Commons tools as the daemon's MCP
// server, run in-process against the worker's project store. Their names,
// descriptions, argument shapes, row limits, secret scanner, time arguments,
// and event sentences come from `@commons/core/tools`, which the daemon's
// tools share (a parity test in apps/daemon keeps the two in step). Each
// write is one event through the project's Projector, tagged with the
// assistant's agent name. A view-only `update_plan` tool, which writes
// nothing, lets the model show its plan in the live view as ACP agents do.
//
// Some writes need the visitor's yes in the live view first, because text in
// the project could otherwise steer the model into them: a fact for the
// whole project, a decision that replaces another, and, once the turn has
// read any of the visitor's private facts, every write that teammates
// receive (decisions and handoffs too), because its free text could carry
// a private fact's words to the whole project.

import {
  compareCodeUnits,
  DEFAULT_FACT_SCOPE,
  EVENT_ID_PATTERN,
  type Event,
  type EventBody,
  type EventKind,
  type FACT_SCOPES,
  formatHlc,
  GRAPH_LABELS,
  type GraphStore,
  type LiveClaim,
  liveClaim,
  MAX_LIST_LENGTH,
  parseHlc,
  RELATIONSHIPS,
  type SOURCE_KINDS,
  type TASK_STATUSES,
  visibleNode,
} from "@commons/core";
import { proposedSkillFact, SetupError } from "@commons/core/setup";
import {
  briefSourceItems,
  describeUpdateChange,
  prepareUpdateProposal,
  recallSourceItems,
  resolveBasedOn,
  sourceCitationProblem,
  type UpdateProposalInput,
} from "@commons/core/sources";
import {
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
  TOOL_ARGUMENTS,
  TOOL_DESCRIPTIONS,
  TOOL_NAMES,
  type ToolName,
  why,
} from "@commons/core/tools";
import { z } from "zod";
import type { MemoryAction, PlanEntry } from "../../shared/session";
import type { ProjectStore } from "../project";
import type { ToolSpec } from "./provider";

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
  /** Where the session's brief cursor is kept. */
  cursor: { get(): string | undefined; set(hlc: string): void };
  /** Asks the visitor in the live view. Resolves true only if they allow it. */
  confirm(question: { title: string; detail: string }): Promise<boolean>;
  /** What this turn has done so far. `readPrivate` is set once a read returned a private fact's text. */
  turn: { readPrivate: boolean };
};

/** The line every shared-write card adds once the turn has read private facts. */
export const PRIVATE_READ_NOTE =
  "This request read your private facts. Check that none of their words are in what it would share.";

/** A row in the live view for a write: what it recorded, and what it links to. */
export type MemoryEffect = {
  /** The live view's row. */
  text: string;
  /** The `recorded` sentence of the tool's result, as the daemon writes it. */
  recorded: string;
  link: { kind: "decision" | "task" | "fact"; title: string } | null;
  kind: EventKind;
  /** What it counts as in the share digest. */
  effect: MemoryAction["effect"];
};

/** A tool's outcome: its JSON result, and the writes it made. */
export type ToolOutcome = { value: unknown; effects: MemoryEffect[]; plan?: PlanEntry[] };

const SCHEMAS = Object.fromEntries(
  TOOL_NAMES.map((name) => [name, z.object(TOOL_ARGUMENTS[name])]),
) as { [N in ToolName]: z.ZodObject<(typeof TOOL_ARGUMENTS)[N]> };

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
  "check",
  "recall",
  "why",
  "check",
  "work",
  "tasks",
  "timeline",
]);

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _unused, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

/** Every tool the model is offered: the fourteen Commons tools and the plan tool. */
export function toolSpecs(): ToolSpec[] {
  return [
    ...TOOL_NAMES.map((name) => ({
      name,
      description: TOOL_DESCRIPTIONS[name],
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
  try {
    return await runCommonsTool(context, name, input);
  } catch (error) {
    throw error instanceof TimeArgumentError ? new ToolError(error.message) : error;
  }
}

async function runCommonsTool(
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
  if (!(TOOL_NAMES as readonly string[]).includes(name)) {
    throw new ToolError(`There is no tool named "${name}".`);
  }
  const tool = name as ToolName;
  const memory = new BrowserMemory(context);
  switch (tool) {
    case "brief": {
      const args = parse(SCHEMAS.brief, input);
      return read(context, await memory.brief(args.limit));
    }
    case "recall": {
      const args = parse(SCHEMAS.recall, input);
      return read(context, await memory.recall(args.query, args.as_of, args.limit));
    }
    case "why": {
      const args = parse(SCHEMAS.why, input);
      const result = await why(context.store.projector, context.store.store, args);
      if (!result.ok) {
        throw new ToolError(result.message);
      }
      return read(context, result.value);
    }
    case "check": {
      const args = parse(SCHEMAS.check, input);
      return read(context, await runCheck(context.store.store, args));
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
      return read(context, await memory.timeline(args.entity, args.since, args.limit));
    }
    case "propose_update": {
      const args = parse(SCHEMAS.propose_update, input);
      const { id: proposal, effect } = await memory.proposeUpdate({
        target: args.target,
        change: args.change,
        reason: args.reason,
        ...(args.because === undefined ? {} : { because: args.because }),
      });
      return {
        value: { id: proposal, recorded: effect.recorded, needs: "a person's approval" },
        effects: [effect],
      };
    }
    case "propose_skill": {
      const args = parse(SCHEMAS.propose_skill, input);
      const { id: proposal, effect } = await memory.proposeSkill(args);
      return {
        value: { id: proposal, recorded: effect.recorded, needs: "a person to share it" },
        effects: [effect],
      };
    }
  }
}

/**
 * A read's outcome. If it holds the text of any private fact, the turn is
 * marked, so every write teammates receive asks the visitor first.
 */
// The check tool: a decision or task that names nothing is the model's to fix.
async function runCheck(
  store: GraphStore,
  args: { decision?: string | undefined; task?: string | undefined },
) {
  try {
    return await check(store, args);
  } catch (error) {
    throw error instanceof CheckInputError ? new ToolError(error.message) : error;
  }
}

async function read(context: ToolContext, value: unknown): Promise<ToolOutcome> {
  if (!context.turn.readPrivate) {
    const text = JSON.stringify(value);
    const facts = await context.store.projector.facts();
    context.turn.readPrivate = facts.some(
      (fact) => fact.scope !== "project" && text.includes(JSON.stringify(fact.text).slice(1, -1)),
    );
  }
  return { value, effects: [] };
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
    // A ref such as github:owner/repo#12 cites an imported item (LLD-10).
    const problem = await sourceCitationProblem(this.#projector, input.source.ref);
    if (problem !== null) {
      throw new ToolError(problem);
    }
    if (
      input.scope === "project" &&
      !(await this.#context.confirm({
        title: "Record this fact for the whole project?",
        detail: [
          input.text,
          `Source: ${input.source.kind}: ${input.source.ref}`,
          ...(input.about === undefined || input.about.length === 0
            ? []
            : [`About: ${input.about.join(", ")}`]),
          ...(this.#context.turn.readPrivate ? [PRIVATE_READ_NOTE] : []),
        ].join("\n"),
      }))
    ) {
      throw new ToolError(
        'The person declined to record this fact for the whole project. Record it without "scope", which keeps it private, or leave it out.',
      );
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
        effect: "learned" as const,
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
    // Facts by ID, and imported items by reference such as github:owner/repo#12 (LLD-10).
    const resolved = await resolveBasedOn(this.#projector, [...new Set(input.basedOn)]);
    if (!resolved.ok) {
      throw new ToolError(resolved.message);
    }
    const basedOn = resolved.ids;
    const tainted = this.#context.turn.readPrivate;
    if (
      (supersedes.length > 0 || tainted) &&
      !(await this.#context.confirm({
        title:
          supersedes.length > 0
            ? "Replace an earlier decision?"
            : "Share this decision with the project?",
        detail: [
          `New: ${input.choice}`,
          `Why: ${input.reason}`,
          ...supersedes.map((old) => `Replaces: ${known.get(old)?.choice ?? old}`),
          ...(tainted ? [PRIVATE_READ_NOTE] : []),
        ].join("\n"),
      }))
    ) {
      throw new ToolError(
        supersedes.length > 0
          ? 'The person declined to replace that decision. Record the decision without "supersedes", or leave it out.'
          : "The person declined to share this decision. Leave it out, and don't record its text another way.",
      );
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
        effect: "decided" as const,
      },
    };
  }

  // A proposal reaches the whole project, but sends nothing: a person
  // approves it before anything is sent (LLD-12).
  async proposeUpdate(input: UpdateProposalInput) {
    const prepared = await prepareUpdateProposal(this.#projector, input);
    if (!prepared.ok) {
      throw new ToolError(prepared.message);
    }
    rejectSecrets({ reason: prepared.body.reason });
    if (
      this.#context.turn.readPrivate &&
      !(await this.#context.confirm({
        title: "Share this proposed update with the project?",
        detail: [
          ...prepared.body.change.map((change) =>
            describeUpdateChange(change, { baseState: prepared.body.baseState ?? null }),
          ),
          `Why: ${prepared.body.reason}`,
          PRIVATE_READ_NOTE,
        ].join("\n"),
      }))
    ) {
      throw new ToolError(
        "The person declined to share this proposal. Leave it out, and don't record its text another way.",
      );
    }
    const proposal = await this.#context.write("UpdateProposed", prepared.body);
    const recorded = `Proposed an update to ${prepared.item.title}: ${prepared.body.reason}`;
    return {
      id: proposal,
      effect: {
        text: recorded,
        recorded,
        link: null,
        kind: "UpdateProposed" as const,
        effect: "other" as const,
      },
    };
  }

  // A proposed skill is a private fact on this device (LLD-13): it reaches
  // no teammate until a person shares it.
  async proposeSkill(input: { name: string; description: string; body: string }) {
    let body: EventBody<"FactAdded">;
    try {
      body = proposedSkillFact(input);
    } catch (error) {
      throw error instanceof SetupError ? new ToolError(error.message) : error;
    }
    const fact = await this.#context.write("FactAdded", body);
    const recorded = `Proposed the skill ${input.name}`;
    return {
      id: fact,
      effect: {
        text: recorded,
        recorded,
        link: { kind: "fact" as const, title: input.name },
        kind: "FactAdded" as const,
        effect: "learned" as const,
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
        effect: "claimed" as const,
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
          effect: "released",
        },
      });
    }
    return released;
  }

  async handoff(task: string, done: string, remaining: string) {
    rejectSecrets({ done, remaining });
    const title = await this.#requireTask(task);
    if (
      this.#context.turn.readPrivate &&
      !(await this.#context.confirm({
        title: "Share this handoff with the project?",
        detail: [
          `Task: ${title}`,
          `Done: ${done}`,
          `Remaining: ${remaining}`,
          PRIVATE_READ_NOTE,
        ].join("\n"),
      }))
    ) {
      throw new ToolError(
        "The person declined to share this handoff. Leave it out, and don't record its text another way.",
      );
    }
    const handoff = await this.#context.write("HandedOff", { task, done, remaining });
    return {
      id: handoff,
      effect: {
        text: `Handed off ${title}: done ${done}`,
        recorded: `Handed off: done ${done}`,
        link: { kind: "task" as const, title },
        kind: "HandedOff" as const,
        effect: "handedOff" as const,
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
      // The current decisions that no longer hold up (LLD-14): the count and the top flags.
      to_check: await briefToCheck(this.#store),
      // The open GitHub and Notion items in current milestones (LLD-10).
      open_items: limitRows(await briefSourceItems(this.#projector), limit),
    };
  }

  async recall(query: string, asOf?: string | number, limit = DEFAULT_ROW_LIMIT) {
    const words = queryWords(query);
    if (words.length === 0) {
      throw new ToolError('"query" needs at least one word of two or more letters.');
    }
    const at = asOf === undefined ? this.#context.now() : parseTime(asOf, "as_of");
    // The candidates come from Cypher on the store, as in the daemon's recall.
    const { facts, decisions } = await recallMatches(this.#store, words, at);
    return {
      as_of: showTime(at),
      facts: limitRows(facts, limit),
      decisions: limitRows(decisions, limit),
      items: limitRows(await recallSourceItems(this.#projector, words, at), limit),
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

function lowerOrNull(text: string | undefined): string | null {
  const trimmed = text?.trim();
  return trimmed === undefined || trimmed === "" ? null : trimmed.toLowerCase();
}

function limitRows<T>(rows: T[], limit: number): Rows<T> {
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}
