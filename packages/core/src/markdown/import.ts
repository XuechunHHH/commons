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
import { oneLine } from "../workitems/text.js";
import {
  decisionsOf,
  findWorkItem,
  type ProjectView,
  sectionKey,
  sectionsOf,
  tasksOf,
} from "../workitems/view.js";
import { MARKDOWN_FORMAT, normalizeText } from "./format.js";
import {
  MarkdownImportError,
  type MarkdownIssue,
  type ParsedWorkItem,
  parseWorkItem,
  type Seen,
} from "./parse.js";

/** Where an imported file came from, cited as the source of every event it writes. */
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
 *   with `view`. An item without a marker, or with an ID this project never
 *   had, matches by title (work items and tasks) or text (decisions), and is
 *   created only if nothing matches. A changed title is a rename, a changed
 *   status or note is a status change, and a changed decision is a new
 *   decision that replaces it.
 * - Each section other than the decisions and the tasks, including sections
 *   the template does not name, is a fact that is part of the work item,
 *   sourced from `file:<path>@<commit>`. A section whose text differs gets
 *   a new fact; the old one stays as history.
 * - The file changes an item only if the project still has what the file
 *   last saw (its markers' `named`, `seen`, and `fact`). Otherwise someone
 *   changed it since the file was written, and the line is a conflict
 *   warning, so an older file never undoes newer work.
 * - A line that names a task or decision of another work item is left out.
 * - In a closed work item, import adds no tasks and reopens none; reopen
 *   them in Commons, which asks where they go. Import never closes a work
 *   item or changes its goal.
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
  const fileSource = {
    kind: "file" as const,
    ref: source.commit === undefined ? source.path : `${source.path}@${source.commit}`,
  };
  const exported = parsed.id !== null && findWorkItem(view, parsed.id) !== undefined;
  const context: Context = { view, warnings, draft, source: fileSource, exported, writer };
  const workItem = await workItemOf(parsed, context);
  const closed = findWorkItem(view, workItem)?.status === "closed";
  await importSections(parsed, workItem, closed, context);
  await importTasks(parsed, workItem, closed, context);
  await importDecisions(parsed, workItem, closed, errors, context);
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

type Context = {
  view: ProjectView;
  warnings: MarkdownIssue[];
  draft: Draft;
  source: { kind: "file"; ref: string };
  /** Whether the file named the work item by an ID this project has: an export. */
  exported: boolean;
  writer: EventAuthor;
};

/**
 * What the file last saw of an item, against the project's current event.
 * An item is "marked" when its marker carries what it saw, or names an ID
 * this project has; a stale value is a conflict even when the item was
 * matched by title, such as in a file from another project.
 * The outcomes:
 * `current` when they agree, or when the item has no marker at all (a
 * hand-written line); `conflict` when someone changed the item since;
 * `unknown` when the item has a marker but it does not say what it saw (a
 * file exported before markers carried it), so no one can tell.
 */
function seenCheck(
  seen: Seen,
  current: string,
  marked: boolean,
): "current" | "conflict" | "unknown" {
  if (!marked) {
    return "current";
  }
  if (seen === null) {
    return "unknown";
  }
  return seen === current ? "current" : "conflict";
}

// The warning for a change import left out because of what the file saw.
function seenWarning(check: "conflict" | "unknown", what: string): string {
  return check === "conflict"
    ? `${what} was ${CONFLICT}`
    : `the file does not say which version of ${what} it last saw (an older export); export it again, then edit`;
}

// Renames count only by the item's author or the project creator (LLD-02),
// so import writes none the graph would ignore.
function mayRename(context: Context, itemAuthor: string): boolean {
  const writer = context.writer.author;
  return writer === itemAuthor || writer === context.view.creator;
}

const RENAME_REFUSED = (what: string) =>
  `only the ${what}'s author or the project's creator can rename it, so the title is left as it is`;

const CLOSED =
  "the work item is closed, so import leaves out changes to it; reopen it in Commons to change it";

const CONFLICT = "changed in Commons since this file was written, so the file's change is left out";

// The work item's ID; a new work item when the file names none this project
// has. A file without a marker, or with an ID this project never had (such
// as a file exported from another project), is the work item with the same
// title, if exactly one has it, so importing such a file twice opens it once.
async function workItemOf(parsed: ParsedWorkItem, context: Context): Promise<string> {
  const { view, warnings, draft } = context;
  const line = parsed.titleLine;
  const byId = parsed.id === null ? undefined : findWorkItem(view, parsed.id);
  const retracted = parsed.id !== null && view.retracted.has(parsed.id);
  if (byId === undefined && retracted) {
    throw new MarkdownImportError([
      { line, message: "this work item was retracted, so import does not write it again" },
    ]);
  }
  const existing =
    byId ?? only(view.workItems.filter((w) => oneLine(w.title) === oneLine(parsed.title)));
  if (existing !== undefined) {
    if (oneLine(existing.title) !== oneLine(parsed.title)) {
      const check = seenCheck(
        parsed.named,
        existing.titleEvent,
        parsed.named !== null || byId !== undefined,
      );
      // Only an item found by its ID can differ in title: one matched by title has the same one.
      if (existing.status === "closed") {
        warnings.push({ line, message: CLOSED });
      } else if (!mayRename(context, existing.author)) {
        warnings.push({ line, message: RENAME_REFUSED("work item") });
      } else if (check === "current") {
        await draft(line, "WorkItemRenamed", { workItem: existing.id, title: parsed.title });
      } else {
        warnings.push({ line, message: seenWarning(check, "the title") });
      }
    }
    if (normalizeText(existing.goal ?? "") !== parsed.goal) {
      warnings.push({ line, message: "the goal differs, and import does not change goals" });
    }
    if (parsed.status === "closed" && existing.status === "open") {
      warnings.push({
        line,
        message:
          "the file says closed; close the work item in Commons, which asks where its open tasks go",
      });
    }
    if (parsed.status === "open" && existing.status === "closed") {
      warnings.push({
        line,
        message:
          "the file says open, but the work item is closed in Commons; import does not reopen it",
      });
    }
    return existing.id;
  }
  if (parsed.status === "closed") {
    warnings.push({ line, message: "the work item is imported as open; close it in Commons" });
  }
  const opened = await draft(line, "WorkItemOpened", {
    title: parsed.title,
    ...(parsed.goal === "" ? {} : { goal: parsed.goal }),
    source: context.source,
  });
  if (opened === undefined) {
    // The title is invalid; nothing else can refer to the work item.
    throw new MarkdownImportError([{ line, message: "the work item's title is invalid" }]);
  }
  return opened.id;
}

async function importSections(
  parsed: ParsedWorkItem,
  workItem: string,
  closed: boolean,
  context: Context,
): Promise<void> {
  const { view, warnings, draft } = context;
  // Headings that differ only in case or spacing are one section.
  const current = new Map(
    sectionsOf(view, workItem).map(({ heading, fact }) => [sectionKey(heading), { heading, fact }]),
  );
  for (const section of parsed.sections) {
    if (section.fact !== null && view.retracted.has(section.fact)) {
      warnings.push({
        line: section.line,
        message: "left out a section whose text was retracted",
      });
      continue;
    }
    const existing = current.get(sectionKey(section.heading));
    const fact = existing?.fact;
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
    if (closed) {
      warnings.push({ line: section.line, message: CLOSED });
      continue;
    }
    // A section the work item already has, in an exported file, carries the
    // fact it last saw; one the work item does not have yet is new.
    const check =
      fact === undefined
        ? "current"
        : seenCheck(section.fact, fact.id, section.fact !== null || context.exported);
    // Today's format writes a marker for every section that had text when
    // it was exported. So in such a file, a section without one either was
    // empty then (and Commons gained it since) or lost its marker by hand:
    // either way the file cannot say it saw Commons' text.
    if (check === "unknown" && parsed.format === MARKDOWN_FORMAT) {
      warnings.push({
        line: section.line,
        message:
          "this section has no marker, and Commons has text under this heading; edit it in Commons, or export again and edit that",
      });
      continue;
    }
    if (check !== "current") {
      warnings.push({ line: section.line, message: seenWarning(check, "the section") });
      continue;
    }
    await draft(section.line, "FactAdded", {
      text: section.text,
      sources: [context.source],
      workItem,
      // Keep the spelling the section already has.
      section: existing?.heading ?? section.heading,
      scope: "project",
    });
  }
}

async function importTasks(
  parsed: ParsedWorkItem,
  workItem: string,
  closed: boolean,
  context: Context,
): Promise<void> {
  const { view, warnings, draft } = context;
  // A task without a marker, or with an ID this project never had, is the
  // work item's task with the same title, if exactly one has it and no other
  // line of the file names it.
  const named = new Set(parsed.tasks.map((task) => task.id));
  const unclaimed = tasksOf(view, workItem).filter((t) => !named.has(t.id));
  for (const task of parsed.tasks) {
    const byId = task.id === null ? undefined : view.tasks.find((t) => t.id === task.id);
    if (byId === undefined && task.id !== null && view.retracted.has(task.id)) {
      warnings.push({ line: task.line, message: "left out a task that was retracted" });
      continue;
    }
    if (byId !== undefined && byId.workItem !== workItem) {
      warnings.push({
        line: task.line,
        message: "left out a task of another work item; change it in that work item's file",
      });
      continue;
    }
    const existing =
      byId ?? only(unclaimed.filter((t) => oneLine(t.title) === oneLine(task.title)));
    // A task named by its marker is never in `unclaimed`.
    const index = existing === undefined ? -1 : unclaimed.indexOf(existing);
    if (index >= 0) {
      unclaimed.splice(index, 1);
    }
    if (existing === undefined) {
      if (closed) {
        warnings.push({
          line: task.line,
          message: "left out a new task: the work item is closed; add it to an open one",
        });
        continue;
      }
      const created = await draft(task.line, "TaskCreated", {
        title: task.title,
        workItem,
        source: context.source,
      });
      if (created !== undefined && (task.status !== "todo" || task.note !== null)) {
        await draft(task.line, "TaskStatusChanged", {
          task: created.id,
          status: task.status,
          ...(task.note === null ? {} : { note: task.note }),
        });
      }
      continue;
    }
    if (oneLine(existing.title) !== oneLine(task.title)) {
      const check = seenCheck(
        task.named,
        existing.titleEvent,
        task.named !== null || byId !== undefined,
      );
      // Only a task found by its ID can differ in title: one matched by title has the same one.
      if (closed) {
        warnings.push({ line: task.line, message: CLOSED });
      } else if (!mayRename(context, existing.author)) {
        warnings.push({ line: task.line, message: RENAME_REFUSED("task") });
      } else if (check === "current") {
        await draft(task.line, "TaskRenamed", { task: existing.id, title: task.title });
      } else {
        warnings.push({ line: task.line, message: seenWarning(check, "the task's title") });
      }
    }
    const note = existing.statusNote === null ? null : normalizeText(existing.statusNote);
    if (existing.status === task.status && note === task.note) {
      continue;
    }
    const statusCheck = seenCheck(
      task.seen,
      existing.statusEvent,
      task.seen !== null || byId !== undefined,
    );
    if (statusCheck !== "current") {
      warnings.push({ line: task.line, message: seenWarning(statusCheck, "the task's status") });
      continue;
    }
    if (closed && existing.status === "done" && task.status !== "done") {
      warnings.push({
        line: task.line,
        message: "left out reopening a task: the work item is closed; reopen it in Commons",
      });
      continue;
    }
    await draft(task.line, "TaskStatusChanged", {
      task: existing.id,
      status: task.status,
      ...(task.note === null ? {} : { note: task.note }),
    });
  }
}

async function importDecisions(
  parsed: ParsedWorkItem,
  workItem: string,
  closed: boolean,
  errors: MarkdownIssue[],
  context: Context,
): Promise<void> {
  const { view, warnings, draft } = context;
  const visible = new Map(view.decisions.map((decision) => [decision.id, decision]));
  // What a new decision in this file may replace: this work item's current decisions.
  const ofWorkItem = new Map(
    decisionsOf(view, workItem).map((decision) => [decision.id, decision]),
  );
  const replaceable = new Map([...ofWorkItem].filter(([, decision]) => decision.current));
  // Decisions this import made, by choice, so a later `replaces:` line can
  // name one. A list, so two new decisions with one choice are ambiguous.
  const madeHere = new Map<string, string[]>();
  // Decisions this import replaced: like ones replaced in Commons, no later
  // decision of the file may replace them again.
  const replacedHere = new Set<string>();
  // Every decision this import made, by choice, replaced since or not, so a
  // `replaces:` line naming one replaced since is stale, not unknown.
  const madeAll = new Map<string, string[]>();
  // A decision this file names by an ID the project does not have follows
  // the decision it became; later decisions that name the old ID follow it.
  const renamed = new Map<string, string>();
  // The decisions that replaced each decision, in Commons or in this file.
  const replacedBy = new Map<string, string[]>();
  const link = (old: string, by: string) =>
    replacedBy.set(old, [...(replacedBy.get(old) ?? []), by]);
  for (const decision of view.decisions) {
    for (const old of decision.supersedes) {
      link(old, decision.id);
    }
  }
  // What a decision this file made replaced is no longer current, here as in Commons.
  const made = (id: string, choice: string, supersedes: readonly string[]) => {
    madeHere.set(choice, [...(madeHere.get(choice) ?? []), id]);
    madeAll.set(choice, [...(madeAll.get(choice) ?? []), id]);
    for (const old of supersedes) {
      link(old, id);
      replaceable.delete(old);
      replacedHere.add(old);
      for (const [key, ids] of madeHere) {
        madeHere.set(
          key,
          ids.filter((other) => other !== old),
        );
      }
    }
  };
  for (const decision of parsed.decisions) {
    const existing = decision.id === null ? undefined : visible.get(decision.id);
    if (existing === undefined && decision.id !== null && view.retracted.has(decision.id)) {
      warnings.push({ line: decision.line, message: "left out a decision that was retracted" });
      continue;
    }
    if (existing !== undefined && existing.workItem !== workItem) {
      warnings.push({
        line: decision.line,
        message: "left out a decision of another work item; change it in that work item's file",
      });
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
      if (!existing.current || replacedHere.has(existing.id)) {
        warnings.push({
          line: decision.line,
          message:
            "left out an edit to a decision that was replaced; edit the decision that replaced it",
        });
        continue;
      }
      if (closed) {
        warnings.push({ line: decision.line, message: CLOSED });
        continue;
      }
      // Decisions never change: the new text is a new decision that replaces the old one.
      const edited = await draft(decision.line, "DecisionMade", {
        choice: decision.choice,
        reason: decision.reason,
        supersedes: [existing.id],
        workItem,
        source: context.source,
      });
      if (edited !== undefined) {
        made(edited.id, oneLine(decision.choice), [existing.id]);
      }
      continue;
    }
    // A decision without a marker, or with an ID this project never had,
    // that the work item already has, from an earlier import.
    const match = decisionsOf(view, workItem).find((other) => sameText(other, decision));
    if (match !== undefined) {
      if (decision.id !== null) {
        renamed.set(decision.id, match.id);
      }
      continue;
    }
    if (closed) {
      warnings.push({ line: decision.line, message: CLOSED });
      continue;
    }
    const { supersedes, stale } = supersededBy(
      decision,
      { replaceable, ofWorkItem, renamed, madeHere, madeAll, replacedHere },
      decision.line,
      warnings,
    );
    // Each stale target must be replaced, directly or through later
    // decisions, by one this decision keeps; otherwise the target's line
    // would fork into two current decisions.
    const covered = stale.every((old) => {
      const seen = new Set<string>();
      const next = [...(replacedBy.get(old) ?? [])];
      for (let id = next.pop(); id !== undefined; id = next.pop()) {
        if (supersedes.includes(id)) {
          return true;
        }
        if (!seen.has(id)) {
          seen.add(id);
          next.push(...(replacedBy.get(id) ?? []));
        }
      }
      return false;
    });
    if (!covered) {
      // Writing it without the link would leave two current decisions that
      // do not point at each other.
      warnings.push({
        line: decision.line,
        message:
          "left out a decision that replaces one replaced since; edit the decision that replaced it",
      });
      continue;
    }
    if (stale.length > 0) {
      // It also replaces what replaced the stale one, so the history stays linked.
      warnings.push({
        line: decision.line,
        message:
          "left out the link to a decision replaced since; the decision keeps its other links",
      });
    }
    const drafted = await draft(decision.line, "DecisionMade", {
      choice: decision.choice,
      reason: decision.reason,
      ...(supersedes.length === 0 ? {} : { supersedes }),
      workItem,
      source: context.source,
    });
    if (drafted !== undefined) {
      if (decision.id !== null) {
        renamed.set(decision.id, drafted.id);
      }
      made(drafted.id, oneLine(decision.choice), supersedes);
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
// hand-written decision, the decisions whose choice its `replaces:` lines
// name. Only current decisions: of this work item (`replaceable`), or made
// by this file and not replaced in it since. So a file never replaces
// another work item's decision, nor one that was already replaced. `stale`
// lists the targets replaced since, in Commons or earlier in this file.
function supersededBy(
  decision: ParsedWorkItem["decisions"][number],
  known: {
    replaceable: ReadonlyMap<string, DecisionView>;
    ofWorkItem: ReadonlyMap<string, DecisionView>;
    renamed: ReadonlyMap<string, string>;
    madeHere: ReadonlyMap<string, readonly string[]>;
    madeAll: ReadonlyMap<string, readonly string[]>;
    replacedHere: ReadonlySet<string>;
  },
  line: number,
  warnings: MarkdownIssue[],
): { supersedes: string[]; stale: string[] } {
  const { replaceable, ofWorkItem, renamed, madeHere, madeAll, replacedHere } = known;
  const found = new Set<string>();
  const stale: string[] = [];
  const isStale = (id: string) => replacedHere.has(id) || ofWorkItem.get(id)?.current === false;
  if (decision.supersedes.length > 0) {
    for (const id of decision.supersedes) {
      const mapped = renamed.get(id) ?? id;
      const target =
        replaceable.has(mapped) || (renamed.has(id) && !replacedHere.has(mapped))
          ? mapped
          : undefined;
      if (target === undefined && isStale(mapped)) {
        stale.push(mapped);
      } else if (target === undefined) {
        warnings.push({
          line,
          message: "left out a replaced decision that is not a current decision of this work item",
        });
      } else {
        found.add(target);
      }
    }
  } else {
    for (const text of decision.replaces) {
      // Export writes `choice (date)`; a person may write just the choice.
      const choice = oneLine(text.replace(/ \(\d{4}-\d{2}-\d{2}\)$/, ""));
      const matches = [
        ...[...replaceable.values()]
          .filter((other) => oneLine(other.choice) === choice)
          .map((other) => other.id),
        ...(madeHere.get(choice) ?? []),
      ];
      // Decisions with that choice replaced since, in Commons or in this file.
      const replaced = [
        ...[...ofWorkItem.values()]
          .filter((other) => isStale(other.id) && oneLine(other.choice) === choice)
          .map((other) => other.id),
        ...(madeAll.get(choice) ?? []).filter((id) => replacedHere.has(id)),
      ];
      if (matches.length === 1) {
        found.add(matches[0] as string);
      } else if (matches.length === 0 && replaced.length > 0) {
        stale.push(...replaced);
      } else {
        warnings.push({
          line,
          message:
            matches.length === 0
              ? "no current decision of this work item, or new one in this file, has the choice a replaces line names"
              : "more than one current decision of this work item, or new one in this file, has the choice a replaces line names",
        });
      }
    }
  }
  return { supersedes: [...found].sort(compareCodeUnits), stale };
}
