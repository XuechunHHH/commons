// Markdown export: one file per work item, `<date>-<slug>-<id>.md`, with the
// template's sections, the decisions as a list, and the tasks as a checklist.
// See format.ts for the shape.

import type { DecisionView, TaskView } from "../projector.js";
import { DECISIONS_SECTION, TASKS_SECTION, type Template } from "../templates/template.js";
import { isoDate, oneLine } from "../workitems/text.js";
import {
  decisionsOf,
  findWorkItem,
  memberName,
  type ProjectView,
  sectionKey,
  sectionsOf,
  tasksOf,
} from "../workitems/view.js";
import {
  blockLines,
  FILE_ID_LENGTH,
  formatMarker,
  ITEM_MARKER_INDENT,
  isDecisionsHeading,
  isTasksHeading,
  itemLines,
  MARKDOWN_FORMAT,
  SUB_ITEM_PREFIX,
  slugOf,
} from "./format.js";

/** One exported file. */
export type MarkdownFile = {
  /**
   * The file name, `<date>-<slug>-<id>.md`: the UTC date the work item was
   * opened, the slug of the title it was opened with, and the start of its
   * ID. It depends only on the work item's opening, so neither a rename nor
   * another work item ever moves the file.
   */
  path: string;
  text: string;
  /** Sections left out of the file, and why. */
  warnings: string[];
};

/** Thrown when a work item to export is not in the view. */
export class MarkdownExportError extends Error {
  override readonly name = "MarkdownExportError";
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
  // A template's own names are one section each when they share a key.
  const headings = template.workItemSections.filter(
    (heading, index, all) =>
      all.findIndex((other) => sectionKey(other) === sectionKey(heading)) === index,
  );
  if (!headings.some(isDecisionsHeading)) {
    headings.push(DECISIONS_SECTION);
  }
  if (!headings.some(isTasksHeading)) {
    headings.push(TASKS_SECTION);
  }
  // Headings that differ only in case or spacing are one section, written
  // as the template spells it.
  const keys = new Set(headings.map(sectionKey));
  for (const { heading } of sections) {
    if (isDecisionsHeading(heading) || isTasksHeading(heading)) {
      warnings.push(`left out a text section named "${heading}", which would read as a list`);
    } else if (!keys.has(sectionKey(heading))) {
      headings.push(heading);
      keys.add(sectionKey(heading));
    }
  }
  const lines = [
    formatMarker("work-item", {
      id,
      status: workItem.status,
      named: workItem.titleEvent,
      format: String(MARKDOWN_FORMAT),
    }),
    `# ${oneLine(workItem.title)}`,
  ];
  if (workItem.goal !== null) {
    lines.push("", ...blockLines(workItem.goal));
  }
  for (const heading of headings) {
    lines.push("", `## ${heading}`);
    let body: string[];
    if (isDecisionsHeading(heading)) {
      body = decisionsOf(view, id).flatMap((decision) => decisionLines(view, decision));
    } else if (isTasksHeading(heading)) {
      body = tasksOf(view, id).flatMap(taskLines);
    } else {
      const fact = sections.find(
        (section) => sectionKey(section.heading) === sectionKey(heading),
      )?.fact;
      if (fact !== undefined) {
        lines.push(formatMarker("section", { fact: fact.id }));
      }
      body = fact === undefined ? [] : blockLines(fact.text);
    }
    if (body.length > 0) {
      lines.push("", ...body);
    }
  }
  const slug = slugOf(workItem.openedTitle);
  const suffix = id.slice(0, FILE_ID_LENGTH);
  return {
    path: `${isoDate(workItem.opened)}-${slug === "" ? suffix : `${slug}-${suffix}`}.md`,
    text: `${lines.join("\n")}\n`,
    warnings,
  };
}

/** Exports every work item in the view, oldest first. */
export function exportProject(view: ProjectView, template: Template): MarkdownFile[] {
  return [...view.workItems]
    .sort((a, b) => a.opened - b.opened || (a.id < b.id ? -1 : 1))
    .map((workItem) => exportWorkItem(view, workItem.id, template));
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
  lines.push(
    `${ITEM_MARKER_INDENT}${formatMarker("task", {
      id: task.id,
      seen: task.statusEvent,
      named: task.titleEvent,
    })}`,
  );
  return lines;
}

function decisionLines(view: ProjectView, decision: DecisionView): string[] {
  const replaced = decision.supersedes
    .map((old) => view.decisions.find((other) => other.id === old))
    .filter((old): old is DecisionView => old !== undefined);
  return [
    ...itemLines("- ", decision.choice),
    `${SUB_ITEM_PREFIX}by: ${oneLine(memberName(view, decision.author))}`,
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
