// The views of the work the memory knows about, from every source (LLD-11):
// one board of Commons tasks and imported items, the milestones and work
// items with their progress, and the open items an agent's brief lists.
// Each is computed from the Projector's reads, so the web and the daemon
// show the same thing.

import { compareCodeUnits } from "../canonical.js";
import {
  SOURCE_SYSTEMS,
  type SourceItemStatus,
  type SourceItemType,
  type SourceSystem,
  type TaskStatus,
} from "../events.js";
import type { Projector, SourceItemView } from "../projector.js";
import { fieldList, SOURCE_FIELDS } from "./item.js";
import { linkedSourceItem } from "./updates.js";

/** The board's columns, in order: To do, In progress, Done, and Closed. */
export const BOARD_COLUMNS = ["todo", "doing", "done", "closed"] as const;

/** A board column. */
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

/** The column of each Commons task status. */
export const TASK_BOARD_COLUMNS = {
  todo: "todo",
  doing: "doing",
  blocked: "doing",
  done: "done",
} as const satisfies Record<TaskStatus, BoardColumn>;

/** The column of each source item status. */
export const SOURCE_BOARD_COLUMNS = {
  open: "todo",
  doing: "doing",
  done: "done",
  closed: "closed",
} as const satisfies Record<SourceItemStatus, BoardColumn>;

/**
 * The kinds of source item that are cards on the board. A milestone is a
 * row of the milestones view, and a doc or page is something the memory
 * read, not work.
 */
export const BOARD_SOURCE_TYPES: readonly SourceItemType[] = [
  "issue",
  "pull",
  "project-item",
  "row",
];

/** Where a card or milestone comes from: Commons itself, or a source system. */
export type Origin = "commons" | SourceSystem;

/** Every origin, Commons first, then each source system in SOURCE_SYSTEMS order. */
export const ORIGINS: readonly Origin[] = ["commons", ...SOURCE_SYSTEMS];

/** One card on the board. */
export type BoardCard = {
  id: string;
  origin: Origin;
  /** "task" for a Commons task, otherwise the source item's type. */
  type: "task" | SourceItemType;
  title: string;
  column: BoardColumn;
  /** A task's status, or the source system's own word for its state. */
  state: string | null;
  /** The item's page in its system. Null for a Commons task. */
  url: string | null;
  /** The milestone or work item it is in, if that is visible. */
  container: string | null;
  labels: string[];
  /** The people the source system assigns it to. */
  assignees: string[];
  /** The live claims on a Commons task: who, and with which agent. */
  claims: { member: string; agent: string | null; until: number }[];
  /** How many visible decisions are based on it, or on facts learned while doing it. */
  decisions: number;
  /** How many visible facts cite it, or were learned while doing it. */
  facts: number;
  /** Only a Commons task can be moved; an imported card is changed in its system. */
  movable: boolean;
  /**
   * The source item a Commons task links to through its `source.ref`, when
   * that item is a board card. The two show as this one card, so the item
   * has no card of its own.
   */
  linked: LinkedCardItem | null;
};

/** The source item a task's card stands for too. */
export type LinkedCardItem = {
  id: string;
  system: SourceSystem;
  type: SourceItemType;
  url: string | null;
  /** The source system's own word for its state, such as "open". */
  state: string | null;
  /** The milestone or database it is in, if that is visible. */
  container: string | null;
};

/** One milestone or work item, with its progress. */
export type MilestoneView = {
  id: string;
  origin: Origin;
  title: string;
  url: string | null;
  /** Its due date as its system gives it, such as "2026-12-18". */
  due: string | null;
  status: "open" | "closed";
  /** How many items under it are finished (done or closed), out of `total`. */
  done: number;
  total: number;
  /** The items under it that are not finished, sorted by ID. */
  open: string[];
};

/** An open item an agent's brief lists, with the milestone or container it is in. */
export type CurrentSourceItem = {
  item: SourceItemView;
  container: { id: string; title: string; due: string | null };
};

const isFinished = (column: BoardColumn) => column === "done" || column === "closed";

/**
 * Every card on the board: visible Commons tasks and the board's kinds of
 * source item. A task linked to a source item (its `source.ref`) and that
 * item are one card: the task's, with the item's labels and assignees, and
 * what the memory knows about either.
 */
export async function boardCards(projector: Projector, now: number): Promise<BoardCard[]> {
  const [tasks, items, facts, decisions, claims] = await Promise.all([
    projector.tasks(),
    projector.sourceItems(),
    projector.facts(),
    projector.decisions(),
    projector.liveClaims(now),
  ]);
  const visibleItems = new Set(items.map((item) => item.id));
  const workItems = new Set((await projector.workItems()).map((item) => item.id));
  const containerOf = (item: SourceItemView) =>
    item.parent !== null && visibleItems.has(item.parent) ? item.parent : null;
  const merged = new Set<string>();
  const cards: BoardCard[] = [];
  for (const task of tasks) {
    const found = await linkedSourceItem(projector, task);
    const item = found !== null && BOARD_SOURCE_TYPES.includes(found.type) ? found : null;
    const learned = new Set(facts.filter((fact) => fact.task === task.id).map((fact) => fact.id));
    const based = new Set(
      decisions
        .filter((decision) => decision.basedOn.some((id) => learned.has(id)))
        .map((decision) => decision.id),
    );
    if (item !== null) {
      merged.add(item.id);
      for (const id of item.facts) {
        learned.add(id);
      }
      for (const id of item.decisions) {
        based.add(id);
      }
    }
    cards.push({
      id: task.id,
      origin: "commons",
      type: "task",
      title: task.title,
      column: TASK_BOARD_COLUMNS[task.status],
      state: task.status,
      url: null,
      container: task.workItem !== null && workItems.has(task.workItem) ? task.workItem : null,
      labels: item === null ? [] : fieldList(item.fields, SOURCE_FIELDS.labels),
      assignees: item === null ? [] : fieldList(item.fields, SOURCE_FIELDS.assignees),
      claims: claims
        .filter((claim) => claim.task === task.id)
        .map(({ member, agent, until }) => ({ member, agent, until })),
      decisions: based.size,
      facts: learned.size,
      movable: true,
      linked:
        item === null
          ? null
          : {
              id: item.id,
              system: item.system,
              type: item.type,
              url: item.url,
              state: item.state,
              container: containerOf(item),
            },
    });
  }
  for (const item of items) {
    if (!BOARD_SOURCE_TYPES.includes(item.type) || merged.has(item.id)) {
      continue;
    }
    cards.push({
      id: item.id,
      origin: item.system,
      type: item.type,
      title: item.title,
      column: SOURCE_BOARD_COLUMNS[item.status],
      state: item.state,
      url: item.url,
      container: containerOf(item),
      labels: fieldList(item.fields, SOURCE_FIELDS.labels),
      assignees: fieldList(item.fields, SOURCE_FIELDS.assignees),
      claims: [],
      decisions: item.decisions.length,
      facts: item.facts.length,
      movable: false,
      linked: null,
    });
  }
  return cards.sort(
    (a, b) =>
      BOARD_COLUMNS.indexOf(a.column) - BOARD_COLUMNS.indexOf(b.column) ||
      compareCodeUnits(a.title, b.title) ||
      compareCodeUnits(a.id, b.id),
  );
}

/**
 * Every GitHub milestone and Commons work item, with its progress: open
 * ones first, soonest due first, then by title.
 */
export async function milestones(projector: Projector): Promise<MilestoneView[]> {
  const [items, workItems, tasks] = await Promise.all([
    projector.sourceItems(),
    projector.workItems(),
    projector.tasks(),
  ]);
  const rows: MilestoneView[] = [];
  for (const milestone of items.filter((item) => item.type === "milestone")) {
    const under = items.filter((item) => item.parent === milestone.id);
    const unfinished = under.filter((item) => !isFinished(SOURCE_BOARD_COLUMNS[item.status]));
    rows.push({
      id: milestone.id,
      origin: milestone.system,
      title: milestone.title,
      url: milestone.url,
      due: milestone.fields[SOURCE_FIELDS.due] ?? null,
      status: isFinished(SOURCE_BOARD_COLUMNS[milestone.status]) ? "closed" : "open",
      done: under.length - unfinished.length,
      total: under.length,
      open: unfinished.map((item) => item.id).sort(compareCodeUnits),
    });
  }
  for (const workItem of workItems) {
    const under = tasks.filter((task) => task.workItem === workItem.id);
    const unfinished = under.filter((task) => task.status !== "done");
    rows.push({
      id: workItem.id,
      origin: "commons",
      title: workItem.title,
      url: null,
      due: null,
      status: workItem.status,
      done: under.length - unfinished.length,
      total: under.length,
      open: unfinished.map((task) => task.id).sort(compareCodeUnits),
    });
  }
  return rows.sort(
    (a, b) =>
      Number(a.status === "closed") - Number(b.status === "closed") ||
      compareDue(a.due, b.due) ||
      compareCodeUnits(a.title, b.title) ||
      compareCodeUnits(a.id, b.id),
  );
}

/**
 * The open board items in an open milestone or other open container (such
 * as a Notion task database), for an agent's brief: soonest-due container
 * first, then the most recently updated item.
 */
export async function currentSourceItems(projector: Projector): Promise<CurrentSourceItem[]> {
  const items = await projector.sourceItems();
  const byId = new Map(items.map((item) => [item.id, item]));
  const rows: CurrentSourceItem[] = [];
  for (const item of items) {
    const parent = item.parent === null ? undefined : byId.get(item.parent);
    if (
      parent === undefined ||
      !BOARD_SOURCE_TYPES.includes(item.type) ||
      isFinished(SOURCE_BOARD_COLUMNS[item.status]) ||
      isFinished(SOURCE_BOARD_COLUMNS[parent.status])
    ) {
      continue;
    }
    rows.push({
      item,
      container: {
        id: parent.id,
        title: parent.title,
        due: parent.fields[SOURCE_FIELDS.due] ?? null,
      },
    });
  }
  return rows.sort(
    (a, b) =>
      compareDue(a.container.due, b.container.due) ||
      compareCodeUnits(a.container.id, b.container.id) ||
      Date.parse(b.item.updatedAt) - Date.parse(a.item.updatedAt) ||
      compareCodeUnits(a.item.id, b.item.id),
  );
}

// Due dates as text, earliest first, with no due date last.
function compareDue(a: string | null, b: string | null): number {
  if (a === b) {
    return 0;
  }
  if (a === null) {
    return 1;
  }
  if (b === null) {
    return -1;
  }
  return compareCodeUnits(a, b);
}
