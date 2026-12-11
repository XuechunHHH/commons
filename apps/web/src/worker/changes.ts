// Turns events into the lines of "what changed", for the brief and for the
// time slider's difference between two hours. Each line reads its names and
// links from the current graph, so a renamed member or a later decision shows
// up correctly, and a retracted item is left out.

import { EVENT_KINDS, type Event, parseHlc, type UnknownEvent } from "@commons/core";
import type { ChangeItem, Person } from "../shared/protocol";
import { claimView, type ProjectGraph, personOf } from "./project";

/**
 * The lines for `events` whose clock time is in `[from, to)`, newest first.
 * Each event comes with its ID, because a line looks up what the event made.
 * Members, devices, keys, releases, retractions, template choices, imports,
 * proposed updates, and kinds this code doesn't know make no line.
 */
export function changeLines(
  events: readonly { event: Event | UnknownEvent; id: string }[],
  graph: ProjectGraph,
  me: Person,
  window: { from: number; to: number },
  options: { includeTaskCreated: boolean },
): ChangeItem[] {
  const person = (id: string) => personOf(graph.names, id, me);
  const lines: ChangeItem[] = [];
  for (const { event, id } of events) {
    if (!(EVENT_KINDS as readonly string[]).includes(event.kind)) {
      continue;
    }
    const at = parseHlc(event.hlc).ms;
    if (at < window.from || at >= window.to) {
      continue;
    }
    const known = event as Event;
    switch (known.kind) {
      case "DecisionMade": {
        const decision = graph.decisions.get(id);
        if (decision !== undefined) {
          const replaces = (graph.supersedes.get(id) ?? []).flatMap((old) => {
            const card = graph.decisions.get(old);
            return card === undefined ? [] : [card];
          });
          lines.push({ kind: "decision", at, decision, replaces });
        }
        break;
      }
      case "FactAdded": {
        const fact = graph.facts.get(id);
        if (fact !== undefined) {
          lines.push({ kind: "fact", at, fact });
        }
        break;
      }
      case "TaskCreated":
      case "TaskStatusChanged": {
        if (known.kind === "TaskCreated" && !options.includeTaskCreated) {
          break;
        }
        const taskId = known.kind === "TaskCreated" ? id : known.body.task;
        const task = graph.tasks.get(taskId);
        if (task !== undefined) {
          lines.push({
            kind: "task",
            at,
            task: { id: task.id, title: task.title },
            status: known.kind === "TaskCreated" ? "todo" : known.body.status,
            note: known.kind === "TaskCreated" ? null : (known.body.note ?? null),
            author: person(known.author),
            agent: known.agent ?? null,
            factsLearned: task.factsLearned,
          });
        }
        break;
      }
      case "Claimed": {
        const claim = graph.claims.find((row) => row.id === id);
        const task = graph.tasks.get(known.body.task);
        if (claim !== undefined && task !== undefined) {
          lines.push({
            kind: "claim",
            at,
            claim: claimView(claim, person),
            task: { id: task.id, title: task.title },
          });
        }
        break;
      }
      case "HandedOff": {
        const handoff = graph.handoffs.find((row) => row.id === id);
        if (handoff !== undefined) {
          lines.push({ kind: "handoff", at, handoff });
        }
        break;
      }
      case "WorkItemOpened":
      case "WorkItemClosed": {
        const workItemId = known.kind === "WorkItemOpened" ? id : known.body.workItem;
        const workItem = graph.workItems.get(workItemId);
        if (workItem !== undefined) {
          lines.push({
            kind: "workItem",
            at,
            workItem: { id: workItem.id, title: workItem.title },
            change: known.kind === "WorkItemOpened" ? "opened" : "closed",
            author: person(known.author),
          });
        }
        break;
      }
      case "WorkItemRenamed":
      case "TaskRenamed": {
        const target = known.kind === "WorkItemRenamed" ? "workItem" : "task";
        const item =
          known.kind === "WorkItemRenamed"
            ? graph.workItems.get(known.body.workItem)
            : graph.tasks.get(known.body.task);
        // Only the rename that set the current title makes a line. One the
        // graph does not count (by someone who may not rename, or retracted),
        // and an earlier rename since replaced, make none: the line shows the
        // current title anyway.
        if (item !== undefined && graph.renames.get(id) === "current") {
          lines.push({
            kind: "renamed",
            at,
            target,
            item: { id: item.id, title: item.title },
            author: person(known.author),
          });
        }
        break;
      }
      case "TemplateChosen":
      case "MemberAdded":
      case "DeviceAdded":
      case "DeviceRemoved":
      case "KeyRotated":
      case "Released":
      case "Retracted":
      // Imports reach the change feed with the Sources screen (LLD-11).
      case "SourceItemSeen":
      // Proposed updates reach the change feed with the Updates tab (LLD-12).
      case "UpdateProposed":
      case "UpdateDecided":
      case "UpdateSent":
      // A reaffirmed decision shows in the Brief's "To check" card (LLD-14).
      case "DecisionReaffirmed":
        break;
      // Shared setup (LLD-13): a share names its version; a removal the version it removed.
      case "SkillShared":
      case "McpServerShared": {
        lines.push({
          kind: "setup",
          at,
          id,
          what: known.kind === "SkillShared" ? "skill" : "server",
          change: known.body.replaces === undefined ? "shared" : "updated",
          name: known.body.name,
          author: person(known.author),
        });
        break;
      }
      case "SetupRemoved": {
        const target = graph.setup.get(known.body.target);
        // A removal by someone who may not remove it hides nothing, so it makes no line.
        if (
          target !== undefined &&
          (known.author === target.author || known.author === graph.creator)
        ) {
          lines.push({
            kind: "setup",
            at,
            id,
            what: target.what,
            change: "removed",
            name: target.name,
            author: person(known.author),
          });
        }
        break;
      }
      default: {
        const unhandled: never = known;
        void unhandled;
      }
    }
  }
  return lines.sort((a, b) => b.at - a.at);
}
