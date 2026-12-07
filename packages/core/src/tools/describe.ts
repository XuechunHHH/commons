// One sentence for an event, as an agent's brief and timeline show it, such
// as "Recorded a decision: use Stripe invoices (replaces 2026-12-03)".

import type { Event } from "../events.js";
import { showDate, showTime } from "./time.js";

/** A member's name, or their id when the project doesn't know it. */
export function nameOf(names: ReadonlyMap<string, string>, key: unknown): string | null {
  if (key === null || key === undefined) {
    return null;
  }
  return names.get(String(key)) ?? String(key);
}

/** One sentence for an event. `decisionDates` adds the date of a replaced decision. */
export function describeEvent(
  event: Event,
  names: ReadonlyMap<string, string>,
  decisionDates: ReadonlyMap<string, number>,
): string {
  switch (event.kind) {
    case "MemberAdded":
      return `Added member: ${event.body.name}`;
    case "FactAdded":
      return `Recorded a fact: ${event.body.text}`;
    case "DecisionMade": {
      const replaced = (event.body.supersedes ?? []).map((id) => {
        const date = decisionDates.get(id);
        return date === undefined ? id.slice(0, 8) : showDate(date);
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
    case "WorkItemRenamed":
      return `Renamed a work item to: ${event.body.title}`;
    case "TaskRenamed":
      return `Renamed a task to: ${event.body.title}`;
    case "TemplateChosen":
      return `Chose the template ${event.body.template} (version ${event.body.version})`;
    case "DeviceAdded":
      return `${nameOf(names, event.body.member)} added a device`;
    case "DeviceRemoved":
      return `Removed a device of ${nameOf(names, event.body.member)} from epoch ${event.body.fromEpoch}`;
    case "KeyRotated":
      return `Rotated the project key to epoch ${event.body.epoch}`;
    default:
      // A kind from a newer version of Commons, stored but not projected.
      return `Recorded a ${(event as { kind: string }).kind} event`;
  }
}
