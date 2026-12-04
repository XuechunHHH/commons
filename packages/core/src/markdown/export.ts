// Markdown export: one file per work item, `<date>-<slug>.md`, with the
// template's sections, the decisions as a list, and the tasks as a checklist.
// See format.ts for the shape.

import type { DecisionView, TaskView } from "../projector.js";
import { DECISIONS_SECTION, TASKS_SECTION, type Template } from "../templates/template.js";
import { isoDate } from "../workitems/summary.js";
import {
  decisionsOf,
  findWorkItem,
  type ProjectView,
  sectionsOf,
  tasksOf,
} from "../workitems/view.js";
import {
  escapeLine,
  formatMarker,
  ITEM_MARKER_INDENT,
  itemLines,
  oneLine,
  SUB_ITEM_PREFIX,
  slugOf,
} from "./format.js";

/** One exported file. */
export type MarkdownFile = {
  /** The file name, `<date>-<slug>.md`. */
  path: string;
  text: string;
  /** Sections left out of the file, and why. */
  warnings: string[];
};

/** Thrown when a work item to export is not in the view. */
export class MarkdownExportError extends Error {
  override readonly name = "MarkdownExportError";
}

/** Whether a heading names the decisions list. */
export function isDecisionsHeading(heading: string): boolean {
  return heading.trim().toLowerCase() === DECISIONS_SECTION.toLowerCase();
}

/** Whether a heading names the task checklist. */
export function isTasksHeading(heading: string): boolean {
  return heading.trim().toLowerCase() === TASKS_SECTION.toLowerCase();
}

/**
 * Exports one work item as markdown. The template's sections come first, in
 * its order, then the decisions and tasks if the template does not place
 * them, then any other sections the work item has, in the order they were
 * first written.
 *
 * @throws MarkdownExportError if the work item is not in the view
 */
export function exportWorkItem(view: ProjectView, id: string, template: Template): MarkdownFile {
  const workItem = findWorkItem(view, id);
  if (workItem === undefined) {
    throw new MarkdownExportError(`work item ${id} is not in this project`);
  }
  const warnings: string[] = [];
  const sections = sectionsOf(view, id);
  const headings = [...template.workItemSections];
  if (!headings.some(isDecisionsHeading)) {
    headings.push(DECISIONS_SECTION);
  }
  if (!headings.some(isTasksHeading)) {
    headings.push(TASKS_SECTION);
  }
  for (const { heading } of sections) {
    const line = oneLine(heading);
    if (isDecisionsHeading(line) || isTasksHeading(line)) {
      warnings.push(`left out a text section named "${line}", which would read as a list`);
    } else if (!headings.includes(line)) {
      headings.push(line);
    }
  }
  const lines = [
    formatMarker("work-item", { id, status: workItem.status }),
    `# ${oneLine(workItem.title)}`,
  ];
  if (workItem.goal !== null) {
    lines.push("", ...workItem.goal.split("\n").map(escapeLine));
  }
  for (const heading of headings) {
    lines.push("", `## ${heading}`);
    let body: string[];
    if (isDecisionsHeading(heading)) {
      body = decisionsOf(view, id).flatMap((decision) => decisionLines(view, decision));
    } else if (isTasksHeading(heading)) {
      body = tasksOf(view, id).flatMap(taskLines);
    } else {
      const fact = sections.find((section) => oneLine(section.heading) === heading)?.fact;
      body = fact === undefined ? [] : fact.text.split("\n").map(escapeLine);
    }
    if (body.length > 0) {
      lines.push("", ...body);
    }
  }
  return {
    path: `${isoDate(workItem.opened)}-${slugOf(workItem.title) || id.slice(0, 12)}.md`,
    text: `${lines.join("\n")}\n`,
    warnings,
  };
}

/**
 * Exports every work item in the view, oldest first. Two files that would
 * have the same name get the start of the work item's ID added.
 */
export function exportProject(view: ProjectView, template: Template): MarkdownFile[] {
  const files = [...view.workItems]
    .sort((a, b) => a.opened - b.opened || (a.id < b.id ? -1 : 1))
    .map((workItem) => ({ id: workItem.id, file: exportWorkItem(view, workItem.id, template) }));
  const counts = new Map<string, number>();
  for (const { file } of files) {
    counts.set(file.path, (counts.get(file.path) ?? 0) + 1);
  }
  return files.map(({ id, file }) =>
    (counts.get(file.path) ?? 0) > 1
      ? { ...file, path: file.path.replace(/\.md$/, `-${id.slice(0, 8)}.md`) }
      : file,
  );
}

function taskLines(task: TaskView): string[] {
  const lines = itemLines(task.status === "done" ? "- [x] " : "- [ ] ", task.title);
  if (task.status === "blocked" || task.status === "doing") {
    lines.push(
      ...(task.statusNote === null
        ? [`${SUB_ITEM_PREFIX}${task.status}`]
        : itemLines(`${SUB_ITEM_PREFIX}${task.status}: `, task.statusNote)),
    );
  } else if (task.statusNote !== null) {
    lines.push(...itemLines(`${SUB_ITEM_PREFIX}note: `, task.statusNote));
  }
  lines.push(`${ITEM_MARKER_INDENT}${formatMarker("task", { id: task.id })}`);
  return lines;
}

function decisionLines(view: ProjectView, decision: DecisionView): string[] {
  const replaced = decision.supersedes
    .map((old) => view.decisions.find((other) => other.id === old))
    .filter((old): old is DecisionView => old !== undefined);
  return [
    ...itemLines("- ", decision.choice),
    `${SUB_ITEM_PREFIX}by: ${decision.author}`,
    `${SUB_ITEM_PREFIX}date: ${isoDate(decision.at)}`,
    ...itemLines(`${SUB_ITEM_PREFIX}reason: `, decision.reason),
    ...replaced.map(
      (old) => `${SUB_ITEM_PREFIX}replaces: ${oneLine(old.choice)} (${isoDate(old.at)})`,
    ),
    ...(decision.current
      ? []
      : [`${SUB_ITEM_PREFIX}replaced: no longer current, see the decisions that replace it`]),
    `${ITEM_MARKER_INDENT}${formatMarker("decision", {
      id: decision.id,
      supersedes: decision.supersedes.join(","),
    })}`,
  ];
}
