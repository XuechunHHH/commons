// One project's work as plain data: the Projector's views plus the links
// between them that its views do not carry yet. Work items, summaries, the
// markdown files, and the all-projects page are pure functions of this.

import { compareCodeUnits } from "../canonical.js";
import { compareHlc } from "../clock.js";
import { type Event, eventId, type UnknownEvent } from "../events.js";
import type {
  Contradiction,
  DecisionView,
  FactView,
  Projector,
  TaskView,
  WorkItemView,
} from "../projector.js";
import { readStoredEvents } from "../snapshots/export.js";
import type { GraphStore } from "../store.js";

/**
 * The entity a section fact is about, naming its work item:
 * `workitem:<work item id>`. Until FactAdded has a work item field, a section
 * of a work item (such as its requirements) is a fact about two entities,
 * this one and the section's.
 */
export const WORK_ITEM_ENTITY_PREFIX = "workitem:";

/** The entity a section fact is about, naming its section: `section:<heading>`. */
export const SECTION_ENTITY_PREFIX = "section:";

/**
 * The links the Projector's views do not carry, read from the stored events.
 * Each map is keyed by the ID of the node that holds the link.
 */
export type WorkLinks = {
  /** The work item each decision was made in (the DECIDED link). */
  decisionWorkItem: ReadonlyMap<string, string>;
  /** The facts each decision is based on (BASED_ON). */
  decisionBasedOn: ReadonlyMap<string, readonly string[]>;
  /** The task each fact was learned while doing (LEARNED_WHILE). */
  factTask: ReadonlyMap<string, string>;
  /** Where each closed work item's tasks went (CONTINUED_IN), as `from -> [to]`. */
  continuedIn: ReadonlyMap<string, readonly string[]>;
  /** The clock of the event that created each node, to order tasks as they were added. */
  createdHlc: ReadonlyMap<string, string>;
  /**
   * IDs a Retracted event targets. A retraction by someone who may not make
   * it has no effect, so this only says why an ID is missing from the views.
   */
  retractionTargets: ReadonlySet<string>;
};

/** One project's work: the Projector's views and the links between them. */
export type ProjectView = {
  workItems: readonly WorkItemView[];
  tasks: readonly TaskView[];
  decisions: readonly DecisionView[];
  facts: readonly FactView[];
  contradictions: readonly Contradiction[];
  links: WorkLinks;
};

/** The links in `events`. Events of kinds this code does not know are left out. */
export async function linksFromEvents(
  events: readonly (Event | UnknownEvent)[],
): Promise<WorkLinks> {
  const decisionWorkItem = new Map<string, string>();
  const decisionBasedOn = new Map<string, string[]>();
  const factTask = new Map<string, string>();
  const continuedIn = new Map<string, Set<string>>();
  const createdHlc = new Map<string, string>();
  const retractionTargets = new Set<string>();
  for (const stored of events) {
    if (stored.v !== 1) {
      continue;
    }
    const event = stored as Event;
    const id = await eventId(event);
    switch (event.kind) {
      case "DecisionMade":
        createdHlc.set(id, event.hlc);
        if (event.body.workItem !== undefined) {
          decisionWorkItem.set(id, event.body.workItem);
        }
        if (event.body.basedOn !== undefined) {
          decisionBasedOn.set(id, [...event.body.basedOn].sort(compareCodeUnits));
        }
        break;
      case "FactAdded":
        createdHlc.set(id, event.hlc);
        if (event.body.task !== undefined) {
          factTask.set(id, event.body.task);
        }
        break;
      case "WorkItemOpened":
      case "TaskCreated":
        createdHlc.set(id, event.hlc);
        break;
      case "WorkItemClosed": {
        const targets = continuedIn.get(event.body.workItem) ?? new Set<string>();
        for (const move of event.body.moves) {
          targets.add(move.to);
        }
        continuedIn.set(event.body.workItem, targets);
        break;
      }
      case "Retracted":
        retractionTargets.add(event.body.target);
        break;
      default:
        break;
    }
  }
  return {
    decisionWorkItem,
    decisionBasedOn,
    factTask,
    continuedIn: new Map(
      [...continuedIn].map(([from, to]) => [from, [...to].sort(compareCodeUnits)]),
    ),
    createdHlc,
    retractionTargets,
  };
}

/**
 * Reads one project's work from its Projector and the store under it. The
 * nodes, their status, and what is visible come from the Projector's read
 * methods; only the links in WorkLinks come from the stored events.
 */
export async function readProjectView(
  projector: Projector,
  store: GraphStore,
): Promise<ProjectView> {
  const [workItems, tasks, decisions, facts, disagreements, events] = await Promise.all([
    projector.workItems(),
    projector.tasks(),
    projector.decisions(),
    projector.facts(),
    // `now` only affects claim overlaps, which this view does not use.
    projector.disagreements(0),
    readStoredEvents(store),
  ]);
  return {
    workItems,
    tasks,
    decisions,
    facts,
    contradictions: disagreements.contradictions,
    links: await linksFromEvents(events),
  };
}

/** The work item with this ID, if it is visible. */
export function findWorkItem(view: ProjectView, id: string): WorkItemView | undefined {
  return view.workItems.find((workItem) => workItem.id === id);
}

/** The tasks a work item holds now, after every move, in the order they were created. */
export function tasksOf(view: ProjectView, workItem: string): TaskView[] {
  return byCreation(
    view,
    view.tasks.filter((task) => task.workItem === workItem),
  );
}

/** The decisions made in a work item, oldest first. */
export function decisionsOf(view: ProjectView, workItem: string): DecisionView[] {
  return view.decisions
    .filter((decision) => view.links.decisionWorkItem.get(decision.id) === workItem)
    .sort((a, b) => a.at - b.at || compareCodeUnits(a.id, b.id));
}

/** A section fact's work item and heading, or undefined if the fact is not a section. */
export function sectionOf(fact: FactView): { workItem: string; heading: string } | undefined {
  const workItem = fact.about.find((name) => name.startsWith(WORK_ITEM_ENTITY_PREFIX));
  const section = fact.about.find((name) => name.startsWith(SECTION_ENTITY_PREFIX));
  if (workItem === undefined || section === undefined) {
    return undefined;
  }
  return {
    workItem: workItem.slice(WORK_ITEM_ENTITY_PREFIX.length),
    heading: section.slice(SECTION_ENTITY_PREFIX.length),
  };
}

/**
 * A work item's sections, as heading and the latest visible fact for it, in
 * the order each section first appeared. A section written twice keeps its
 * history as two facts; the later one is the section's text.
 */
export function sectionsOf(
  view: ProjectView,
  workItem: string,
): { heading: string; fact: FactView }[] {
  const facts = view.facts
    .filter((fact) => sectionOf(fact)?.workItem === workItem)
    .sort((a, b) => a.at - b.at || compareCodeUnits(a.id, b.id));
  const sections = new Map<string, FactView>();
  for (const fact of facts) {
    const heading = sectionOf(fact)?.heading ?? "";
    sections.set(heading, fact);
  }
  const firstSeen = new Map<string, number>();
  facts.forEach((fact, index) => {
    const heading = sectionOf(fact)?.heading ?? "";
    if (!firstSeen.has(heading)) {
      firstSeen.set(heading, index);
    }
  });
  return [...sections]
    .sort(([a], [b]) => (firstSeen.get(a) ?? 0) - (firstSeen.get(b) ?? 0))
    .map(([heading, fact]) => ({ heading, fact }));
}

function byCreation<T extends { id: string }>(view: ProjectView, items: T[]): T[] {
  const hlc = (id: string) => view.links.createdHlc.get(id) ?? "";
  return items.sort((a, b) => compareHlc(hlc(a.id), hlc(b.id)) || compareCodeUnits(a.id, b.id));
}
