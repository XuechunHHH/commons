// One project's work as plain data, read from the Projector's read methods.
// Work items, summaries, the markdown files, and the all-projects page are
// pure functions of this.

import { compareEventOrder } from "../events.js";
import type {
  Contradiction,
  DecisionView,
  FactView,
  MemberView,
  Projector,
  TaskView,
  TemplateChoiceView,
  WorkItemView,
} from "../projector.js";
import { oneLine } from "./text.js";

/** One project's work. */
export type ProjectView = {
  workItems: readonly WorkItemView[];
  tasks: readonly TaskView[];
  decisions: readonly DecisionView[];
  facts: readonly FactView[];
  contradictions: readonly Contradiction[];
  members: readonly MemberView[];
  /** The template the project's creator chose, if any. */
  template: TemplateChoiceView | null;
  /**
   * IDs a Retracted event targets. A retraction by someone who may not make
   * it has no effect, so this only says why an ID is missing from the views,
   * and that import must not write it again.
   */
  retracted: ReadonlySet<string>;
  /**
   * The member reading the view, or null for no one in particular. A
   * private fact is part of a work item's sections and the summary only for
   * its own author (`canSee`), so an export never carries another member's
   * private facts.
   */
  viewer: string | null;
  /** The member who created the project: their renames, like an item's author's, count. */
  creator: string;
};

/**
 * Reads one project's work through its Projector's read methods, for
 * `viewer`, the member who reads it (see ProjectView.viewer).
 */
export async function readProjectView(
  projector: Projector,
  viewer: string | null = null,
): Promise<ProjectView> {
  const [workItems, tasks, decisions, facts, disagreements, members, template, retracted] =
    await Promise.all([
      projector.workItems(),
      projector.tasks(),
      projector.decisions(),
      projector.facts(),
      // `now` only affects claim overlaps, which this view does not use.
      projector.disagreements(0),
      projector.members(),
      projector.template(),
      projector.retractedTargets(),
    ]);
  return {
    workItems,
    tasks,
    decisions,
    facts,
    contradictions: disagreements.contradictions,
    members,
    template,
    retracted: new Set(retracted),
    viewer,
    creator: projector.creator,
  };
}

/**
 * Whether `viewer` may see `fact` in sections, summaries, and exports: a
 * project fact, or a private one of the viewer's own.
 */
export function canSee(fact: FactView, viewer: string | null): boolean {
  return fact.scope === "project" || (viewer !== null && fact.author === viewer);
}

/** The work item with this ID, if it is visible. */
export function findWorkItem(view: ProjectView, id: string): WorkItemView | undefined {
  return view.workItems.find((workItem) => workItem.id === id);
}

/** The tasks a work item holds now, after every move, in the order they were created. */
export function tasksOf(view: Pick<ProjectView, "tasks">, workItem: string): TaskView[] {
  return view.tasks.filter((task) => task.workItem === workItem).sort(compareEventOrder);
}

/** The decisions made in a work item, oldest first. */
export function decisionsOf(
  view: Pick<ProjectView, "decisions">,
  workItem: string,
): DecisionView[] {
  return view.decisions
    .filter((decision) => decision.workItem === workItem)
    .sort(compareEventOrder);
}

/** A section fact's work item and heading, or undefined if the fact is not a section. */
export function sectionOf(fact: FactView): { workItem: string; heading: string } | undefined {
  return fact.workItem === null || fact.section === null
    ? undefined
    : { workItem: fact.workItem, heading: fact.section };
}

/**
 * The key two headings share when they name the same section: one line,
 * single spaces, and lowercase, so `## Open  questions` and
 * `## open questions` are one section.
 */
export function sectionKey(heading: string): string {
  return oneLine(heading).toLowerCase();
}

/**
 * A work item's sections, as heading and the latest visible fact for it, in
 * the order each section first appeared. A section written twice keeps its
 * history as two facts; the later one is the section's text. Headings that
 * differ only in case or spacing are one section, named as its latest fact
 * names it.
 */
export function sectionsOf(
  view: Pick<ProjectView, "facts" | "viewer">,
  workItem: string,
): { heading: string; fact: FactView }[] {
  const facts = view.facts
    .filter((fact) => sectionOf(fact)?.workItem === workItem && canSee(fact, view.viewer))
    // By clock, not by millisecond: two facts of one millisecond differ in the counter.
    .sort(compareEventOrder);
  const sections = new Map<string, FactView>();
  // A Map keeps each key where it was first set, so sections stay in the
  // order they first appeared while the latest fact replaces the value.
  for (const fact of facts) {
    sections.set(sectionKey(fact.section ?? ""), fact);
  }
  return [...sections.values()].map((fact) => ({
    heading: oneLine(fact.section ?? ""),
    fact,
  }));
}

/** A member's name, or their member id when no MemberAdded named them. */
export function memberName(view: Pick<ProjectView, "members">, member: string): string {
  return view.members.find((candidate) => candidate.id === member)?.name ?? member;
}
