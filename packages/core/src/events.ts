// Event types, their validation, and their IDs. Every write in Commons is one
// of these immutable events, and the graph is computed from them.

import { z } from "zod";
import { canonicalJson, isWellFormedString } from "./canonical.js";
import { compareHlc, HLC_PATTERN, parseHlc } from "./clock.js";
import { sha256Hex } from "./hash.js";
import {
  AGENT_ID_PATTERN,
  EVENT_ID_PATTERN,
  MEMBER_ID_PATTERN,
  PROJECT_ID_PATTERN,
} from "./ids.js";

/** The schema version every event carries. */
export const EVENT_SCHEMA_VERSION = 1;

/** The longest text field an event may hold, in UTF-16 code units. */
export const MAX_TEXT_LENGTH = 10_000;

/** The longest name or title an event may hold. */
export const MAX_NAME_LENGTH = 200;

/** The longest list an event may hold. */
export const MAX_LIST_LENGTH = 50;

/** The longest reserved signature string. LLD-05 defines its content. */
export const MAX_SIG_LENGTH = 1_024;

/** The kinds of source a fact can cite. */
export const SOURCE_KINDS = ["file", "url", "command", "other"] as const;

/** The statuses a task can have. */
export const TASK_STATUSES = ["todo", "doing", "blocked", "done"] as const;

/** The status of a task that has had no status change. */
export const INITIAL_TASK_STATUS = "todo";

/** Every event kind, in the order the LLD lists them. */
export const EVENT_KINDS = [
  "MemberAdded",
  "FactAdded",
  "DecisionMade",
  "WorkItemOpened",
  "WorkItemClosed",
  "TaskCreated",
  "TaskStatusChanged",
  "Claimed",
  "Released",
  "HandedOff",
  "Retracted",
] as const;

const memberId = z.string().regex(MEMBER_ID_PATTERN, "must be a member id");
const entityId = z
  .string()
  .regex(EVENT_ID_PATTERN, "must be an event ID (64 lowercase hex digits)");
// Every free-text field must be valid Unicode, so both Relate builds store
// it, and store it the same way.
const unicode = z.string().refine(isWellFormedString, "must be valid Unicode (no lone surrogate)");
const name = unicode.min(1).max(MAX_NAME_LENGTH);
const text = unicode.min(1).max(MAX_TEXT_LENGTH);
// Validation never transforms a value, because the event ID hashes exactly
// what was received. So "not blank" is a check, not a trim.
const nonBlankText = text.refine((value) => value.trim().length > 0, "must not be blank");
const entityIds = z.array(entityId).min(1).max(MAX_LIST_LENGTH);

const source = z.strictObject({
  kind: z.enum(SOURCE_KINDS),
  ref: text,
});

const bodies = {
  MemberAdded: z.strictObject({ member: memberId, name }),
  FactAdded: z.strictObject({
    text: nonBlankText,
    sources: z.array(source).min(1, "a fact needs at least one source").max(MAX_LIST_LENGTH),
    about: z.array(name).min(1).max(MAX_LIST_LENGTH).optional(),
    task: entityId.optional(),
    contradicts: entityIds.optional(),
  }),
  DecisionMade: z.strictObject({
    choice: nonBlankText,
    reason: unicode
      .max(MAX_TEXT_LENGTH)
      .refine((value) => value.trim().length > 0, "a decision needs a non-empty reason"),
    supersedes: entityId.optional(),
    basedOn: entityIds.optional(),
    workItem: entityId.optional(),
  }),
  WorkItemOpened: z.strictObject({ title: name, goal: text.optional() }),
  WorkItemClosed: z.strictObject({
    workItem: entityId,
    moves: z
      .array(z.strictObject({ task: entityId, to: entityId }))
      .max(MAX_LIST_LENGTH)
      .refine(
        (moves) => new Set(moves.map((move) => move.task)).size === moves.length,
        "each task can move only once",
      ),
  }),
  TaskCreated: z.strictObject({ title: name, workItem: entityId.optional() }),
  TaskStatusChanged: z.strictObject({
    task: entityId,
    status: z.enum(TASK_STATUSES),
    note: text.optional(),
  }),
  Claimed: z.strictObject({ task: entityId, until: z.int().positive() }),
  Released: z.strictObject({ claim: entityId }),
  HandedOff: z.strictObject({ task: entityId, done: text, left: text, to: memberId.optional() }),
  Retracted: z.strictObject({ target: entityId, reason: nonBlankText }),
} satisfies Record<(typeof EVENT_KINDS)[number], z.ZodType>;

function variant<K extends keyof typeof bodies>(kind: K) {
  return z.strictObject({
    v: z.literal(EVENT_SCHEMA_VERSION),
    kind: z.literal(kind),
    project: z.string().regex(PROJECT_ID_PATTERN, "must be a project id"),
    author: memberId,
    agent: z.string().regex(AGENT_ID_PATTERN, "must be an agent name").optional(),
    hlc: z.string().regex(HLC_PATTERN, "must be a hybrid logical clock value"),
    body: bodies[kind],
    sig: unicode.min(1).max(MAX_SIG_LENGTH).optional(),
  });
}

/** The zod schema of a valid event. */
export const eventSchema = z
  .discriminatedUnion("kind", [
    variant("MemberAdded"),
    variant("FactAdded"),
    variant("DecisionMade"),
    variant("WorkItemOpened"),
    variant("WorkItemClosed"),
    variant("TaskCreated"),
    variant("TaskStatusChanged"),
    variant("Claimed"),
    variant("Released"),
    variant("HandedOff"),
    variant("Retracted"),
  ])
  .superRefine((event, context) => {
    // zod runs this even when the hlc regex already failed. That issue is
    // reported, so there is nothing more to check here.
    if (!HLC_PATTERN.test(event.hlc)) {
      return;
    }
    const clock = parseHlc(event.hlc);
    if (clock.member !== event.author) {
      context.addIssue({
        code: "custom",
        path: ["hlc"],
        message: "the clock's member id must be the event's author",
      });
    }
    if (event.kind === "Claimed" && event.body.until <= clock.ms) {
      context.addIssue({
        code: "custom",
        path: ["body", "until"],
        message: "a claim must end after the time it was made",
      });
    }
    if (event.kind === "WorkItemClosed") {
      event.body.moves.forEach((move, index) => {
        if (move.to === event.body.workItem) {
          context.addIssue({
            code: "custom",
            path: ["body", "moves", index, "to"],
            message: "a task cannot move into the work item being closed",
          });
        }
      });
    }
  });

/** A valid event. */
export type Event = z.infer<typeof eventSchema>;

/** An event kind. */
export type EventKind = Event["kind"];

/** The event of one kind. */
export type EventOf<K extends EventKind> = Extract<Event, { kind: K }>;

/** The body of one kind of event. */
export type EventBody<K extends EventKind> = EventOf<K>["body"];

/** One problem found in an event: the dotted path of the field and what is wrong. */
export type EventIssue = { path: string; message: string };

/** Thrown when an event is invalid. The message names every wrong field. */
export class EventValidationError extends Error {
  override readonly name = "EventValidationError";
  readonly issues: readonly EventIssue[];

  constructor(issues: readonly EventIssue[]) {
    super(
      `invalid event: ${issues.map((issue) => `${issue.path || "(event)"}: ${issue.message}`).join("; ")}`,
    );
    this.issues = issues;
  }
}

/**
 * Validates an event at the boundary. Returns the event unchanged, or throws
 * EventValidationError. The error names fields, never their values, so it is
 * safe to log.
 */
export function parseEvent(input: unknown): Event {
  const result = eventSchema.safeParse(input);
  if (!result.success) {
    throw new EventValidationError(
      result.error.issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        message: issue.message,
      })),
    );
  }
  return result.data;
}

/** The text an event ID hashes: the canonical JSON of the event without `sig`. */
export function eventIdText(event: Event): string {
  const { sig: _sig, ...signed } = event;
  return canonicalJson(signed);
}

/** The event's ID: SHA-256 of its canonical JSON with `sig` left out, as lowercase hex. */
export function eventId(event: Event): Promise<string> {
  return sha256Hex(eventIdText(event));
}

/** Orders events by clock, and breaks ties between equal clocks by event ID. */
export function compareEventOrder(
  a: { hlc: string; id: string },
  b: { hlc: string; id: string },
): number {
  const byClock = compareHlc(a.hlc, b.hlc);
  if (byClock !== 0) {
    return byClock;
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1;
  }
  return 0;
}
