// The all-projects page: every project on this device at a glance. Each
// project keeps its own store; this reads each one through its Projector and
// combines the answers in memory, so it needs no server.

import { compareCodeUnits } from "../canonical.js";
import type { DecisionView, Projector, TaskView, WorkItemView } from "../projector.js";
import { type StaleReason, type Summary, summaryStaleness } from "../workitems/summary.js";
import type { ProjectView } from "../workitems/view.js";

/** How far back "this week" reaches: the last 7 days. */
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** The page's sections, most urgent first. Items are sorted in this order. */
export const OVERVIEW_KINDS = [
  "blocked-task",
  "decision-this-week",
  "task-left-in-closed-work",
  "stale-summary",
  "open-work-item",
] as const;

/** One project for the page. */
export type OverviewProject = {
  /** The project's id. */
  project: string;
  /** The project's name, for display. */
  name: string;
  projector: Projector;
  /**
   * Summaries built earlier (by `buildSummary`) and still shown somewhere,
   * such as in an exported file. Each is checked for staleness. Core keeps
   * no summaries yet, so the caller passes the ones it kept.
   */
  summaries?: readonly Summary[] | undefined;
};

type Base = { project: string; projectName: string };

/** One row of the page. */
export type OverviewItem = Base &
  (
    | { kind: "blocked-task"; task: TaskView; why: string | null; workItem: WorkItemView | null }
    | { kind: "decision-this-week"; decision: DecisionView }
    | { kind: "task-left-in-closed-work"; task: TaskView; workItem: WorkItemView }
    | { kind: "stale-summary"; summary: Summary; reasons: StaleReason[] }
    | { kind: "open-work-item"; workItem: WorkItemView; openTasks: number; blockedTasks: number }
  );

/** The page: its rows, and the projects that could not be read. */
export type Overview = {
  items: OverviewItem[];
  /** Projects whose store failed. The message is the error's, which names no project data. */
  failures: { project: string; message: string }[];
};

/**
 * Reads every project and returns the page's rows, most urgent first:
 * blocked tasks, current decisions made in the last 7 days before `now`, open tasks
 * left in closed work items, stale summaries, then open work items. A project
 * that fails to read is listed in `failures`, and the others still show.
 */
export async function allProjects(
  projects: readonly OverviewProject[],
  now: number,
): Promise<Overview> {
  const results = await Promise.allSettled(
    projects.map(async (project) =>
      itemsOf(project, await readOverviewView(project.projector), now),
    ),
  );
  const items: OverviewItem[] = [];
  const failures: Overview["failures"] = [];
  results.forEach((result, index) => {
    const project = projects[index] as OverviewProject;
    if (result.status === "fulfilled") {
      items.push(...result.value);
    } else {
      failures.push({
        project: project.project,
        message: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  });
  return { items: items.sort(compareItems), failures };
}

// The parts of a ProjectView the page needs, from the Projector's read
// methods alone. The page never reads stored events.
async function readOverviewView(projector: Projector): Promise<OverviewView> {
  const [workItems, tasks, decisions, facts, disagreements] = await Promise.all([
    projector.workItems(),
    projector.tasks(),
    projector.decisions(),
    projector.facts(),
    projector.disagreements(0),
  ]);
  return { workItems, tasks, decisions, facts, contradictions: disagreements.contradictions };
}

type OverviewView = Pick<
  ProjectView,
  "workItems" | "tasks" | "decisions" | "facts" | "contradictions"
>;

/** The page's rows for one project, unsorted. Exported for callers that already hold a view. */
export function itemsOf(project: OverviewProject, view: OverviewView, now: number): OverviewItem[] {
  const base: Base = { project: project.project, projectName: project.name };
  const workItems = new Map(view.workItems.map((workItem) => [workItem.id, workItem]));
  const items: OverviewItem[] = [];
  for (const task of view.tasks) {
    const workItem = task.workItem === null ? null : (workItems.get(task.workItem) ?? null);
    if (task.status === "blocked") {
      items.push({ ...base, kind: "blocked-task", task, why: task.statusNote, workItem });
    }
    if (task.status !== "done" && workItem?.status === "closed") {
      items.push({ ...base, kind: "task-left-in-closed-work", task, workItem });
    }
  }
  for (const decision of view.decisions) {
    // Only current decisions: one replaced since shows through the decision that replaced it.
    if (decision.current && decision.at > now - WEEK_MS && decision.at <= now) {
      items.push({ ...base, kind: "decision-this-week", decision });
    }
  }
  for (const summary of project.summaries ?? []) {
    const reasons = summaryStaleness(summary, view);
    if (reasons.length > 0) {
      items.push({ ...base, kind: "stale-summary", summary, reasons });
    }
  }
  for (const workItem of view.workItems) {
    if (workItem.status !== "open") {
      continue;
    }
    const tasks = view.tasks.filter((task) => task.workItem === workItem.id);
    items.push({
      ...base,
      kind: "open-work-item",
      workItem,
      openTasks: tasks.filter((task) => task.status !== "done").length,
      blockedTasks: tasks.filter((task) => task.status === "blocked").length,
    });
  }
  return items;
}

// Section order first; within a section, newest decisions first, then by
// project name and title, so the order never depends on read order.
function compareItems(a: OverviewItem, b: OverviewItem): number {
  return (
    OVERVIEW_KINDS.indexOf(a.kind) - OVERVIEW_KINDS.indexOf(b.kind) ||
    timeOf(b) - timeOf(a) ||
    compareCodeUnits(a.projectName, b.projectName) ||
    compareCodeUnits(a.project, b.project) ||
    compareCodeUnits(labelOf(a), labelOf(b))
  );
}

function timeOf(item: OverviewItem): number {
  switch (item.kind) {
    case "decision-this-week":
      return item.decision.at;
    case "open-work-item":
      return item.workItem.opened;
    default:
      return 0;
  }
}

function labelOf(item: OverviewItem): string {
  switch (item.kind) {
    case "blocked-task":
    case "task-left-in-closed-work":
      return `${item.task.title}\u0000${item.task.id}`;
    case "decision-this-week":
      return item.decision.id;
    case "stale-summary":
      return item.summary.kind;
    case "open-work-item":
      return item.workItem.id;
  }
}
