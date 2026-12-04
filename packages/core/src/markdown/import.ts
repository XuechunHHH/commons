// Markdown import: turns a work item file into the events that bring the
// project in line with it. Items the file names by ID are compared with the
// project, and only differences become events, so importing a file that was
// just exported makes no events. Nothing is deleted: a task or decision
// missing from the file stays, and a changed decision becomes a new decision
// that replaces the old one.

import { compareCodeUnits } from "../canonical.js";
import { type Event, type EventBody, EventValidationError } from "../events.js";
import type { DecisionView } from "../projector.js";
import { type Drafted, draftEvent, type EventAuthor } from "../workitems/draft.js";
import {
  decisionsOf,
  findWorkItem,
  type ProjectView,
  SECTION_ENTITY_PREFIX,
  sectionsOf,
  tasksOf,
  WORK_ITEM_ENTITY_PREFIX,
} from "../workitems/view.js";
import { normalizeText, oneLine } from "./format.js";
import {
  MarkdownImportError,
  type MarkdownIssue,
  type ParsedWorkItem,
  parseWorkItem,
} from "./parse.js";

/** Where an imported file came from, cited as the source of every fact it adds. */
export type MarkdownSource = {
  /** The file's path, such as `work/2026-12-04-billing.md`. */
  path: string;
  /** The commit the file was read at, if it is in git. */
  commit?: string | undefined;
};

/** What importing one file produced. */
export type MarkdownImport = {
  /** The work item the file is about: its existing ID, or the ID of the new WorkItemOpened. */
  workItem: string;
  /** New events, in the order to apply them. Empty when the project already matches the file. */
  events: Event[];
  /** Things in the file that were left out or could not be changed, with their lines. */
  warnings: MarkdownIssue[];
};

/**
 * Reads a work item file and returns the events that make the project match
 * it. The events are not applied; pass them to `Projector.apply`.
 *
 * - The work item, tasks, and decisions the file names by ID are compared
 *   with `view`. A new task or decision (no ID, or an ID this project never
 *   had) is created; a task whose status or note differs gets a status
 *   change; a decision whose choice or reason differs gets a new decision
 *   that replaces it.
 * - Each section other than the decisions and the tasks, including sections
 *   the template does not name, is a fact about the work item and the
 *   section, sourced from `file:<path>@<commit>`. A section whose text
 *   differs gets a new fact; the old one stays as history.
 * - Titles cannot be renamed and work items are not closed by import; such
 *   differences are warnings.
 * - Items the project retracted are never written again.
 *
 * @throws MarkdownImportError if the file cannot be read or an item in it is invalid
 */
export async function importWorkItem(
  markdown: string,
  view: ProjectView,
  writer: EventAuthor,
  source: MarkdownSource,
): Promise<MarkdownImport> {
  const parsed = parseWorkItem(markdown);
  const warnings = [...parsed.warnings];
  const errors: MarkdownIssue[] = [];
  const events: Event[] = [];
  const draft = async <K extends Event["kind"]>(
    line: number,
    kind: K,
    body: EventBody<K>,
  ): Promise<Drafted<K> | undefined> => {
    try {
      const drafted = await draftEvent(writer, kind, body);
      events.push(drafted.event);
      return drafted;
    } catch (error) {
      if (error instanceof EventValidationError) {
        errors.push({ line, message: error.message });
        return undefined;
      }
      throw error;
    }
  };
  const workItem = await workItemOf(parsed, view, warnings, draft);
  await importSections(parsed, view, workItem, source, warnings, draft);
  await importTasks(parsed, view, workItem, warnings, draft);
  await importDecisions(parsed, view, workItem, warnings, errors, draft);
  if (errors.length > 0) {
    throw new MarkdownImportError(errors);
  }
  return { workItem, events, warnings };
}

type Draft = <K extends Event["kind"]>(
  line: number,
  kind: K,
  body: EventBody<K>,
) => Promise<Drafted<K> | undefined>;

// The work item's ID; a new work item when the file names none this project
// has. A file without a marker, or with an ID this project never had (such
// as a file exported from another project), is the work item with the same
// title, if exactly one has it, so importing such a file twice opens it once.
async function workItemOf(
  parsed: ParsedWorkItem,
  view: ProjectView,
  warnings: MarkdownIssue[],
  draft: Draft,
): Promise<string> {
  const byId = parsed.id === null ? undefined : findWorkItem(view, parsed.id);
  const retracted = parsed.id !== null && view.links.retractionTargets.has(parsed.id);
  const existing =
    byId ??
    (retracted
      ? undefined
      : only(view.workItems.filter((w) => oneLine(w.title) === oneLine(parsed.title))));
  if (existing !== undefined) {
    if (oneLine(existing.title) !== oneLine(parsed.title)) {
      warnings.push({
        line: 1,
        message: "the title differs, and import does not rename work items",
      });
    }
    if (normalizeText(existing.goal ?? "") !== parsed.goal) {
      warnings.push({ line: 1, message: "the goal differs, and import does not change goals" });
    }
    if (parsed.status === "closed" && existing.status === "open") {
      warnings.push({
        line: 1,
        message:
          "the file says closed; close the work item in Commons, which asks where its open tasks go",
      });
    }
    return existing.id;
  }
  if (parsed.id !== null && view.links.retractionTargets.has(parsed.id)) {
    throw new MarkdownImportError([
      { line: 1, message: "this work item was retracted, so import does not write it again" },
    ]);
  }
  if (parsed.status === "closed") {
    warnings.push({ line: 1, message: "the work item is imported as open; close it in Commons" });
  }
  const opened = await draft(1, "WorkItemOpened", {
    title: parsed.title,
    ...(parsed.goal === "" ? {} : { goal: parsed.goal }),
  });
  if (opened === undefined) {
    // The title is invalid; nothing else can refer to the work item.
    throw new MarkdownImportError([{ line: 1, message: "the work item's title is invalid" }]);
  }
  return opened.id;
}

async function importSections(
  parsed: ParsedWorkItem,
  view: ProjectView,
  workItem: string,
  source: MarkdownSource,
  warnings: MarkdownIssue[],
  draft: Draft,
): Promise<void> {
  const current = new Map(
    sectionsOf(view, workItem).map(({ heading, fact }) => [oneLine(heading), fact]),
  );
  const ref = source.commit === undefined ? source.path : `${source.path}@${source.commit}`;
  for (const section of parsed.sections) {
    const fact = current.get(section.heading);
    if (section.text === "") {
      if (fact !== undefined) {
        warnings.push({
          line: section.line,
          message: "the section is empty here; import keeps its earlier text as history",
        });
      }
      continue;
    }
    if (fact !== undefined && normalizeText(fact.text) === section.text) {
      continue;
    }
    await draft(section.line, "FactAdded", {
      text: section.text,
      sources: [{ kind: "file", ref }],
      about: [
        `${WORK_ITEM_ENTITY_PREFIX}${workItem}`,
        `${SECTION_ENTITY_PREFIX}${section.heading}`,
      ],
      scope: "project",
    });
  }
}

async function importTasks(
  parsed: ParsedWorkItem,
  view: ProjectView,
  workItem: string,
  warnings: MarkdownIssue[],
  draft: Draft,
): Promise<void> {
  // A task without a marker, or with an ID this project never had, is the
  // work item's task with the same title, if exactly one has it and no other
  // line of the file names it.
  const named = new Set(parsed.tasks.map((task) => task.id));
  const unclaimed = tasksOf(view, workItem).filter((t) => !named.has(t.id));
  for (const task of parsed.tasks) {
    const byId = task.id === null ? undefined : view.tasks.find((t) => t.id === task.id);
    const retracted = task.id !== null && view.links.retractionTargets.has(task.id);
    const existing =
      byId ??
      (retracted
        ? undefined
        : only(unclaimed.filter((t) => oneLine(t.title) === oneLine(task.title))));
    // A task named by its marker is never in `unclaimed`.
    const index = existing === undefined ? -1 : unclaimed.indexOf(existing);
    if (index >= 0) {
      unclaimed.splice(index, 1);
    }
    if (existing === undefined && task.id !== null && view.links.retractionTargets.has(task.id)) {
      warnings.push({ line: task.line, message: "left out a task that was retracted" });
      continue;
    }
    let id: string;
    let status: string;
    let note: string | null;
    if (existing === undefined) {
      const created = await draft(task.line, "TaskCreated", { title: task.title, workItem });
      if (created === undefined) {
        continue;
      }
      id = created.id;
      status = "todo";
      note = null;
    } else {
      if (oneLine(existing.title) !== oneLine(task.title)) {
        warnings.push({
          line: task.line,
          message: "the task's title differs, and import does not rename tasks",
        });
      }
      if (existing.workItem !== workItem) {
        warnings.push({ line: task.line, message: "the task is in another work item now" });
      }
      id = existing.id;
      status = existing.status;
      note = existing.statusNote === null ? null : normalizeText(existing.statusNote);
    }
    if (status !== task.status || note !== task.note) {
      await draft(task.line, "TaskStatusChanged", {
        task: id,
        status: task.status,
        ...(task.note === null ? {} : { note: task.note }),
      });
    }
  }
}

async function importDecisions(
  parsed: ParsedWorkItem,
  view: ProjectView,
  workItem: string,
  warnings: MarkdownIssue[],
  errors: MarkdownIssue[],
  draft: Draft,
): Promise<void> {
  const visible = new Map(view.decisions.map((decision) => [decision.id, decision]));
  // A decision new in this file gets a new ID; later decisions that name its old ID follow it.
  const renamed = new Map<string, string>();
  for (const decision of parsed.decisions) {
    const existing = decision.id === null ? undefined : visible.get(decision.id);
    if (
      existing === undefined &&
      decision.id !== null &&
      view.links.retractionTargets.has(decision.id)
    ) {
      warnings.push({ line: decision.line, message: "left out a decision that was retracted" });
      continue;
    }
    if (decision.reason === null) {
      if (existing === undefined) {
        errors.push({ line: decision.line, message: "a decision needs a reason line" });
      } else {
        warnings.push({
          line: decision.line,
          message: "the reason is missing here; the decision is unchanged",
        });
      }
      continue;
    }
    if (existing !== undefined) {
      // Unchanged, or changed in an earlier import of this file.
      if (
        sameText(existing, decision) ||
        view.decisions.some(
          (other) => other.supersedes.includes(existing.id) && sameText(other, decision),
        )
      ) {
        continue;
      }
      // Decisions never change: the new text is a new decision that replaces the old one.
      await draft(decision.line, "DecisionMade", {
        choice: decision.choice,
        reason: decision.reason,
        supersedes: [existing.id],
        workItem,
      });
      continue;
    }
    // A decision without a marker, or with an ID this project never had,
    // that the work item already has, from an earlier import.
    if (decisionsOf(view, workItem).some((other) => sameText(other, decision))) {
      continue;
    }
    const supersedes = supersededBy(decision, visible, renamed, decision.line, warnings);
    const made = await draft(decision.line, "DecisionMade", {
      choice: decision.choice,
      reason: decision.reason,
      ...(supersedes.length === 0 ? {} : { supersedes }),
      workItem,
    });
    if (made !== undefined && decision.id !== null) {
      renamed.set(decision.id, made.id);
    }
  }
}

function sameText(
  existing: DecisionView,
  decision: { choice: string; reason: string | null },
): boolean {
  return (
    normalizeText(existing.choice) === decision.choice &&
    normalizeText(existing.reason) === decision.reason
  );
}

function only<T>(items: T[]): T | undefined {
  return items.length === 1 ? items[0] : undefined;
}

// The decisions a new decision replaces: the marker's IDs, or for a
// hand-written decision, the visible decisions whose choice its `replaces:`
// lines name.
function supersededBy(
  decision: ParsedWorkItem["decisions"][number],
  visible: ReadonlyMap<string, DecisionView>,
  renamed: ReadonlyMap<string, string>,
  line: number,
  warnings: MarkdownIssue[],
): string[] {
  const found = new Set<string>();
  if (decision.supersedes.length > 0) {
    for (const id of decision.supersedes) {
      const target = renamed.get(id) ?? (visible.has(id) ? id : undefined);
      if (target === undefined) {
        warnings.push({ line, message: "left out a replaced decision this project does not have" });
      } else {
        found.add(target);
      }
    }
  } else {
    for (const text of decision.replaces) {
      // Export writes `choice (date)`; a person may write just the choice.
      const choice = oneLine(text.replace(/ \(\d{4}-\d{2}-\d{2}\)$/, ""));
      const matches = [...visible.values()].filter((other) => oneLine(other.choice) === choice);
      if (matches.length === 1) {
        found.add((matches[0] as DecisionView).id);
      } else {
        warnings.push({
          line,
          message:
            matches.length === 0
              ? "no decision has the choice a replaces line names"
              : "more than one decision has the choice a replaces line names",
        });
      }
    }
  }
  return [...found].sort(compareCodeUnits);
}
