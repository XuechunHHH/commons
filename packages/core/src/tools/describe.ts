// One sentence for an event, as an agent's brief and timeline show it, such
// as 'Recorded a decision: use Stripe invoices (replaces "Render PDFs ourselves")'.

import type { Event } from "../events.js";
import { SOURCE_SYSTEM_NAMES, SOURCE_TYPE_NAMES } from "../sources/item.js";
import { showTime } from "./time.js";

/** How many characters of a replaced decision's choice a sentence quotes. */
export const REPLACED_CHOICE_LENGTH = 40;

/** How many characters of a decision's ID stand for it when its choice is not known. */
const SHORT_ID_LENGTH = 8;

/**
 * The sentence's ` (replaces ...)` part for the decisions `ids`: each one's
 * choice, quoted and cut to REPLACED_CHOICE_LENGTH characters, or the start
 * of its ID when `choices` does not hold it. Empty when `ids` is.
 */
export function replacesText(ids: readonly string[], choices: ReadonlyMap<string, string>): string {
  if (ids.length === 0) {
    return "";
  }
  const shown = ids.map((id) => {
    const choice = choices.get(id);
    if (choice === undefined) {
      return id.slice(0, SHORT_ID_LENGTH);
    }
    // One line: a choice with line breaks or runs of spaces reads as one.
    const chars = [...choice.replace(/\s+/g, " ").trim()];
    return `"${chars.length > REPLACED_CHOICE_LENGTH ? `${chars.slice(0, REPLACED_CHOICE_LENGTH - 3).join("")}...` : chars.join("")}"`;
  });
  return ` (replaces ${shown.join(", ")})`;
}

/** A member's name, or their id when the project doesn't know it. */
export function nameOf(names: ReadonlyMap<string, string>, key: unknown): string | null {
  if (key === null || key === undefined) {
    return null;
  }
  return names.get(String(key)) ?? String(key);
}

const RENAMES: ReadonlySet<string> = new Set(["WorkItemRenamed", "TaskRenamed"]);

/** Whether an event of `kind` sets a title. A timeline shows its title only if it set the current one. */
export function isRename(kind: string): boolean {
  return RENAMES.has(kind);
}

/**
 * One sentence for an event. `decisionChoices` quotes the choice of a
 * replaced decision, by its ID; one it leaves out shows as a short ID. With `text` false (the event is retracted, or a rename that does
 * not count) the sentence leaves out everything the event's author wrote.
 */
export function describeEvent(
  event: Event,
  names: ReadonlyMap<string, string>,
  decisionChoices: ReadonlyMap<string, string>,
  text = true,
): string {
  if (!text) {
    return describeWithoutText(event, names);
  }
  switch (event.kind) {
    case "MemberAdded":
      return `Added member: ${event.body.name}`;
    case "FactAdded":
      return `Recorded a fact: ${event.body.text}`;
    case "DecisionMade": {
      return `Recorded a decision: ${event.body.choice}${replacesText(event.body.supersedes ?? [], decisionChoices)}`;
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
    case "WorkItemRenamed":
      return `Renamed a work item to: ${event.body.title}`;
    case "TaskRenamed":
      return `Renamed a task to: ${event.body.title}`;
    case "TemplateChosen":
      return `Chose the template ${event.body.template} (version ${event.body.version})`;
    case "DeviceAdded":
      return `${nameOf(names, event.body.member)} added a device`;
    case "DeviceRemoved":
      return `Removed a device of ${nameOf(names, event.body.member)}, starting at key epoch ${event.body.fromEpoch}`;
    case "KeyRotated":
      return `Rotated the project key (epoch ${event.body.epoch})`;
    case "SourceItemSeen":
      return `Imported ${SOURCE_SYSTEM_NAMES[event.body.system]} ${SOURCE_TYPE_NAMES[event.body.type]}: ${event.body.title}`;
    case "UpdateProposed":
      return `Proposed an update to ${SOURCE_SYSTEM_NAMES[event.body.system]} ${event.body.externalId}: ${event.body.reason}`;
    case "UpdateDecided":
      return `${event.body.decision === "approved" ? "Approved" : "Dismissed"} a proposed update`;
    case "UpdateSent":
      return event.body.outcome === "sent"
        ? "Sent an approved update"
        : event.body.outcome === "stale"
          ? "Did not send an approved update: the item changed since"
          : "Could not send an approved update";
    case "SkillShared":
      return `Shared the skill ${event.body.name}: ${event.body.description}`;
    case "McpServerShared":
      return `Shared the MCP server ${event.body.name}: ${event.body.description}. It runs only on devices that approve it`;
    case "SetupRemoved":
      return "Removed a shared skill or MCP server";
    case "DecisionReaffirmed":
      return `Said a decision still holds: ${event.body.reason}`;
    default:
      // A kind from a newer version of Commons, stored but not projected.
      return `Recorded a ${(event as { kind: string }).kind} event`;
  }
}

function describeWithoutText(event: Event, names: ReadonlyMap<string, string>): string {
  switch (event.kind) {
    case "MemberAdded":
      return "Added a member";
    case "FactAdded":
      return "Recorded a fact";
    case "DecisionMade":
      return "Recorded a decision";
    case "WorkItemOpened":
      return "Opened a work item";
    case "TaskCreated":
      return "Created a task";
    case "HandedOff":
      return "Handed off a task";
    case "WorkItemRenamed":
      return "Renamed a work item";
    case "TaskRenamed":
      return "Renamed a task";
    case "SourceItemSeen":
      return "Imported an item";
    case "UpdateProposed":
      return "Proposed an update";
    case "SkillShared":
      return "Shared a skill";
    case "McpServerShared":
      return "Shared an MCP server";
    case "DecisionReaffirmed":
      return "Said a decision still holds";
    case "TaskStatusChanged":
    case "Claimed":
    case "Released":
    case "Retracted":
    case "WorkItemClosed":
    case "TemplateChosen":
    case "DeviceAdded":
    case "DeviceRemoved":
    case "KeyRotated":
    case "UpdateDecided":
    case "UpdateSent":
    case "SetupRemoved":
      // These sentences hold no text an author wrote.
      return describeEvent(event, names, new Map());
    default: {
      // A new kind fails to compile here until it is sorted into a case above.
      const unsorted: never = event;
      return `Recorded a ${(unsorted as { kind: string }).kind} event`;
    }
  }
}
