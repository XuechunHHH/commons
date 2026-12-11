// "Copy into a real project": the sample's story replayed as new events by
// this device's member, for a project this device owns, so a visitor can
// invite a teammate and sync with realistic data. The sample's people are
// made up and have no keys, so they can't sign. Each copied event is
// written by this member, with no agent, and the item's original person or
// agent goes into a field the screens show: a fact's sources, a decision's
// or an update's reason, a status note, a handoff, a work item's goal.
//
// The story keeps its relative times: every clock moves by one offset, so
// its last event lands SAMPLE_COPY_END_MS before the copy is made. Source
// item times and claim ends move with it, so `check` still sees finance's
// later edit of GitHub #9 after the Stripe decision, and flags it.

import {
  EVENT_SCHEMA_VERSION,
  type Event,
  type EventBody,
  eventId,
  formatHlc,
  parseEvent,
  parseHlc,
} from "@commons/core";
import { sourceEntityId } from "@commons/core/sources";
import { agentDisplayName } from "@commons/core/tools";

/** How long before the copy is made the story's last event lands. */
export const SAMPLE_COPY_END_MS = 60_000;

/** What starts each provenance line, such as "From the sample: Ana Ruiz's Claude". */
export const SAMPLE_COPY_PROVENANCE = "From the sample:";

/** The copy's name: the sample's name and this. */
export const SAMPLE_COPY_NAME_SUFFIX = "copy";

/** "From the sample: Ana Ruiz's Claude", for the person and agent who wrote an item. */
export function provenanceOf(name: string, agent: string | undefined): string {
  return `${SAMPLE_COPY_PROVENANCE} ${agent === undefined ? name : `${name}'s ${agentDisplayName(agent)}`}`;
}

// Replaces every string that is an old ID with its new ID, anywhere in a body.
function remap(value: unknown, ids: Map<string, string>): unknown {
  if (typeof value === "string") {
    return ids.get(value) ?? value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => remap(item, ids));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remap(item, ids)]));
  }
  return value;
}

const shiftIso = (iso: string, offset: number) => new Date(Date.parse(iso) + offset).toISOString();

const withLine = (text: string, line: string) => `${text} ${line}.`;

// The copied body: new IDs, shifted times, and the provenance line.
function copiedBody(
  event: Event,
  ids: Map<string, string>,
  offset: number,
  line: string,
): Record<string, unknown> {
  const body = remap(event.body, ids) as Record<string, unknown>;
  switch (event.kind) {
    case "FactAdded":
      return {
        ...body,
        sources: [...(body.sources as unknown[]), { kind: "other", ref: line }],
      };
    case "DecisionMade":
    case "UpdateProposed":
      return {
        ...body,
        ...(event.kind === "UpdateProposed"
          ? { baseUpdatedAt: shiftIso(event.body.baseUpdatedAt, offset) }
          : {}),
        reason: withLine(String(body.reason), line),
      };
    case "TaskStatusChanged":
      return {
        ...body,
        note: body.note === undefined ? `${line}.` : withLine(String(body.note), line),
      };
    case "HandedOff":
      return { ...body, done: withLine(String(body.done), line) };
    case "WorkItemOpened":
      return {
        ...body,
        goal: body.goal === undefined ? `${line}.` : withLine(String(body.goal), line),
      };
    case "Claimed":
      return { ...body, until: event.body.until + offset };
    case "SourceItemSeen":
      // Made-up items, copied in this browser: no daemon imported them here.
      return { ...body, updatedAt: shiftIso(event.body.updatedAt, offset), via: "browser" };
    default:
      return body;
  }
}

/**
 * The sample's events, replayed for `project` by `member`: this member's
 * own MemberAdded first, at the story's start, then every event of the
 * story except its made-up members' MemberAdded, in the story's order.
 * Every event is validated. The caller signs and stores them.
 */
export async function sampleCopyEvents(options: {
  events: readonly unknown[];
  project: string;
  member: string;
  memberAdded: EventBody<"MemberAdded">;
  now: number;
}): Promise<Event[]> {
  const story = options.events.map((event) => parseEvent(event));
  const first = story[0];
  if (first === undefined) {
    throw new Error("the sample has no events");
  }
  const times = story.map((event) => parseHlc(event.hlc).ms);
  const offset = options.now - SAMPLE_COPY_END_MS - Math.max(...times);
  const names = new Map<string, string>();
  const ids = new Map<string, string>();
  for (const event of story) {
    if (event.kind === "MemberAdded" && event.body.name !== undefined) {
      names.set(event.body.member, event.body.name);
    }
    if (event.kind === "SourceItemSeen") {
      const { system, externalId } = event.body;
      ids.set(
        await sourceEntityId(first.project, system, externalId),
        await sourceEntityId(options.project, system, externalId),
      );
    }
  }
  const hlcAt = (ms: number) => formatHlc({ ms: ms + offset, counter: 0, member: options.member });
  const copied: Event[] = [
    parseEvent({
      v: EVENT_SCHEMA_VERSION,
      kind: "MemberAdded",
      project: options.project,
      author: options.member,
      hlc: hlcAt(Math.min(...times)),
      body: options.memberAdded,
    }),
  ];
  for (const [index, event] of story.entries()) {
    if (event.kind === "MemberAdded") {
      continue;
    }
    const line = provenanceOf(names.get(event.author) ?? event.author, event.agent);
    const copy = parseEvent({
      v: EVENT_SCHEMA_VERSION,
      kind: event.kind,
      project: options.project,
      author: options.member,
      hlc: hlcAt(times[index] ?? 0),
      body: copiedBody(event, ids, offset, line),
    });
    ids.set(await eventId(event), await eventId(copy));
    copied.push(copy);
  }
  return copied;
}
