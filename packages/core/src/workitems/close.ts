// Closing a work item. Every task that is not done must go to an open work
// item first, so no open task is left behind in closed work. The Projector
// turns each move into a CONTINUED_IN link.

import type { EventBody } from "../events.js";
import type { TaskView } from "../projector.js";
import { findWorkItem, type ProjectView, tasksOf } from "./view.js";

/** Why a work item cannot be closed as asked. */
export type CloseIssue =
  | { kind: "unknown-work-item"; workItem: string }
  | { kind: "already-closed"; workItem: string }
  | { kind: "no-destination"; task: string }
  | { kind: "bad-destination"; task: string; to: string; reason: string }
  | { kind: "not-open-here"; task: string };

/** Thrown by `closeWorkItem` when a close would leave work behind. */
export class CloseWorkItemError extends Error {
  override readonly name = "CloseWorkItemError";
  readonly issues: readonly CloseIssue[];

  constructor(issues: readonly CloseIssue[]) {
    super(`cannot close the work item: ${issues.map(describe).join("; ")}`);
    this.issues = issues;
  }
}

function describe(issue: CloseIssue): string {
  switch (issue.kind) {
    case "unknown-work-item":
      return `work item ${issue.workItem} does not exist`;
    case "already-closed":
      return `work item ${issue.workItem} is already closed`;
    case "no-destination":
      return `task ${issue.task} is open and needs an open work item to go to`;
    case "bad-destination":
      return `task ${issue.task} cannot go to ${issue.to}: ${issue.reason}`;
    case "not-open-here":
      return `task ${issue.task} is not an open task of this work item`;
  }
}

/** The tasks of a work item that are not done: the ones closing it must move. */
export function openTasks(view: ProjectView, workItem: string): TaskView[] {
  return tasksOf(view, workItem).filter((task) => task.status !== "done");
}

/**
 * The body of a WorkItemClosed event that closes `workItem` and moves each
 * open task to the work item `destinations` names for it. Ask the person
 * where each task in `openTasks` goes, then call this.
 *
 * @param destinations task ID to the ID of the open work item it goes to
 * @throws CloseWorkItemError if the work item is missing or closed, an open
 *   task has no destination, or a destination is not another open work item
 */
export function closeWorkItem(
  view: ProjectView,
  workItem: string,
  destinations: Readonly<Record<string, string>> | ReadonlyMap<string, string>,
): EventBody<"WorkItemClosed"> {
  const chosen = destinations instanceof Map ? destinations : new Map(Object.entries(destinations));
  const issues: CloseIssue[] = [];
  const closing = findWorkItem(view, workItem);
  if (closing === undefined) {
    throw new CloseWorkItemError([{ kind: "unknown-work-item", workItem }]);
  }
  if (closing.status === "closed") {
    throw new CloseWorkItemError([{ kind: "already-closed", workItem }]);
  }
  const open = openTasks(view, workItem);
  const openIds = new Set(open.map((task) => task.id));
  for (const task of chosen.keys()) {
    if (!openIds.has(task)) {
      issues.push({ kind: "not-open-here", task });
    }
  }
  const moves: { task: string; to: string }[] = [];
  for (const task of open) {
    const to = chosen.get(task.id);
    if (to === undefined) {
      issues.push({ kind: "no-destination", task: task.id });
      continue;
    }
    const target = findWorkItem(view, to);
    const reason =
      to === workItem
        ? "it is the work item being closed"
        : target === undefined
          ? "that work item does not exist"
          : target.status === "closed"
            ? "that work item is closed"
            : undefined;
    if (reason !== undefined) {
      issues.push({ kind: "bad-destination", task: task.id, to, reason });
      continue;
    }
    moves.push({ task: task.id, to });
  }
  if (issues.length > 0) {
    throw new CloseWorkItemError(issues);
  }
  return { workItem, moves };
}
