// The multi-source views (LLD-11) as the screens read them: the board, the
// milestones, one item with what the memory knows about it, and the home
// page's "From your sources". Each only reads. Core's views in
// `@commons/core/sources` decide the columns and the progress; this module
// adds the names, titles, and numbers the screens show.

import type { Projector, SourceItemView, TaskView } from "@commons/core";
import {
  BOARD_SOURCE_TYPES,
  type BoardCard,
  boardCards,
  fieldList,
  linkedSourceItem,
  milestones,
  openUpdateProposals,
  SOURCE_BOARD_COLUMNS,
  SOURCE_FIELDS,
  TASK_BOARD_COLUMNS,
} from "@commons/core/sources";
import type {
  BoardCardView,
  BoardContainer,
  BoardItemDetail,
  BoardView,
  LinkedCardView,
  LinkedItem,
  MilestoneRow,
  Person,
  SourceUpdate,
} from "../shared/protocol";
import { claimView, type ProjectGraph, type ProjectStore, personOf } from "./project";

/** How many items the home page keeps per project for "From your sources". */
export const SOURCE_UPDATES_PER_PROJECT = 12;

/** How many linked items the item panel lists each way. */
export const MAX_PANEL_LINKS = 64;

// "owner/repo#12" shows as "#12". A milestone, doc, or Notion item has no number.
const GITHUB_NUMBER = /#(\d+)$/;

/** The number an item's system shows, such as "#12", or null when it has none. */
export function itemNumber(item: Pick<SourceItemView, "system" | "externalId">): string | null {
  if (item.system !== "github") {
    return null;
  }
  const match = GITHUB_NUMBER.exec(item.externalId);
  return match === null ? null : `#${match[1]}`;
}

/**
 * The name a source system's assignee shows as: the member whose ID is that
 * login, or whose first name it is (GitHub login "ana" is "Ana Ruiz"), or
 * the assignee as the system gives it.
 */
export function assigneeName(names: Map<string, string>, assignee: string): string {
  const key = assignee.trim().toLowerCase();
  const byId = names.get(assignee);
  if (byId !== undefined) {
    return byId;
  }
  const matching = [...names.values()].filter(
    (name) => name.trim().split(/\s+/)[0]?.toLowerCase() === key,
  );
  return matching.length === 1 && matching[0] !== undefined ? matching[0] : assignee;
}

/** Every assignee by name, each once, in the order the system gives them. */
function assigneeNames(names: Map<string, string>, assignees: readonly string[]): string[] {
  return [...new Set(assignees.map((assignee) => assigneeName(names, assignee)))];
}

function linkedView(card: BoardCard, item: SourceItemView | undefined): LinkedCardView | null {
  const linked = card.linked;
  return linked === null
    ? null
    : {
        id: linked.id,
        origin: linked.system,
        type: linked.type,
        number: item === undefined ? null : itemNumber(item),
        url: linked.url,
        state: linked.state,
        container: linked.container,
      };
}

/** The items an open proposed update targets (LLD-12), by ID. */
export async function proposedTargets(projector: Projector): Promise<Set<string>> {
  return new Set((await openUpdateProposals(projector)).map((proposal) => proposal.target));
}

function cardView(
  card: BoardCard,
  items: Map<string, SourceItemView>,
  task: TaskView | undefined,
  graph: ProjectGraph,
  person: (id: string) => Person,
  proposed: Set<string>,
): BoardCardView {
  const item = items.get(card.id);
  return {
    id: card.id,
    origin: card.origin,
    type: card.type,
    title: card.title,
    column: card.column,
    state: card.state,
    url: card.url,
    number: item === undefined ? null : itemNumber(item),
    container: card.container,
    labels: card.labels,
    assignees: assigneeNames(graph.names, card.assignees),
    claims: card.claims.map((claim) => ({ member: person(claim.member), agent: claim.agent })),
    decisions: card.decisions,
    facts: card.facts,
    status: card.movable && task !== undefined ? task.status : null,
    linked: linkedView(card, card.linked === null ? undefined : items.get(card.linked.id)),
    proposed: proposed.has(card.id) || (card.linked !== null && proposed.has(card.linked.id)),
  };
}

/** The board: every card from every source, and the containers the filter offers. */
export async function boardView(
  store: ProjectStore,
  graph: ProjectGraph,
  now: number,
  me: Person,
): Promise<BoardView> {
  const projector = store.projector;
  const [cards, items, tasks, proposed] = await Promise.all([
    boardCards(projector, now),
    projector.sourceItems(),
    projector.tasks(),
    proposedTargets(projector),
  ]);
  const byId = new Map(items.map((item) => [item.id, item]));
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  const person = (id: string) => personOf(graph.names, id, me);
  const containers = new Map<string, BoardContainer>();
  for (const container of cards.flatMap((card) => [card.container, card.linked?.container])) {
    if (container === null || container === undefined || containers.has(container)) {
      continue;
    }
    const workItem = graph.workItems.get(container);
    const parent = byId.get(container);
    if (workItem !== undefined) {
      containers.set(container, {
        id: workItem.id,
        title: workItem.title,
        origin: "commons",
      });
    } else if (parent !== undefined) {
      containers.set(container, { id: parent.id, title: parent.title, origin: parent.system });
    }
  }
  return {
    cards: cards.map((card) =>
      cardView(card, byId, tasksById.get(card.id), graph, person, proposed),
    ),
    containers: [...containers.values()].sort((a, b) => a.title.localeCompare(b.title)),
  };
}

function linkedSource(item: SourceItemView): LinkedItem {
  return {
    id: item.id,
    title: item.title,
    origin: item.system,
    type: item.type,
    number: itemNumber(item),
    column: SOURCE_BOARD_COLUMNS[item.status],
  };
}

/** Every milestone and work item with its progress, and the open items under it. */
export async function milestoneRows(store: ProjectStore): Promise<MilestoneRow[]> {
  const [rows, items, tasks] = await Promise.all([
    milestones(store.projector),
    store.projector.sourceItems(),
    store.projector.tasks(),
  ]);
  const byId = new Map(items.map((item) => [item.id, item]));
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  return rows.map((row) => ({
    id: row.id,
    origin: row.origin,
    title: row.title,
    url: row.url,
    due: row.due,
    status: row.status,
    done: row.done,
    total: row.total,
    open: row.open.flatMap((id): LinkedItem[] => {
      const item = byId.get(id);
      if (item !== undefined) {
        return [linkedSource(item)];
      }
      const task = tasksById.get(id);
      return task === undefined
        ? []
        : [
            {
              id: task.id,
              title: task.title,
              origin: "commons",
              type: "task",
              number: null,
              column: TASK_BOARD_COLUMNS[task.status],
            },
          ];
    }),
  }));
}

const newestFirst = (a: { at: number }, b: { at: number }) => b.at - a.at;

/**
 * One card with everything the memory knows about it, or null when no
 * visible task or source item has that ID.
 */
export async function boardItem(
  store: ProjectStore,
  graph: ProjectGraph,
  id: string,
  me: Person,
): Promise<BoardItemDetail | null> {
  const projector = store.projector;
  const person = (member: string) => personOf(graph.names, member, me);
  const lookup = async (ids: readonly string[]) =>
    (await Promise.all(ids.slice(0, MAX_PANEL_LINKS).map((other) => projector.sourceItem(other))))
      .filter((other): other is SourceItemView => other !== null)
      .map(linkedSource);
  const task = graph.tasks.get(id);
  if (task !== undefined) {
    const [facts, decisions, taskViews] = await Promise.all([
      projector.facts(),
      projector.decisions(),
      projector.tasks(),
    ]);
    const view = taskViews.find((candidate) => candidate.id === id);
    const found = view === undefined ? null : await linkedSourceItem(projector, view);
    // The item the task links to shares its card, so the panel shows both.
    const item = found !== null && BOARD_SOURCE_TYPES.includes(found.type) ? found : null;
    const learned = new Set(facts.filter((fact) => fact.task === id).map((fact) => fact.id));
    const based = decisions.filter(
      (decision) =>
        decision.basedOn.some((f) => learned.has(f)) || item?.decisions.includes(decision.id),
    );
    for (const fact of item?.facts ?? []) {
      learned.add(fact);
    }
    const [parent, links, referredBy] =
      item === null
        ? [null, [], []]
        : await Promise.all([
            item.parent === null ? null : projector.sourceItem(item.parent),
            lookup(item.links),
            lookup(item.referredBy),
          ]);
    const claims = graph.claims
      .filter((claim) => claim.task === id)
      .map((claim) => claimView(claim, person))
      .sort(newestFirst);
    const workItem = task.workItem === null ? undefined : graph.workItems.get(task.workItem);
    return {
      card: {
        id,
        origin: "commons",
        type: "task",
        title: task.title,
        column: TASK_BOARD_COLUMNS[task.status],
        state: task.status,
        url: null,
        number: null,
        container: workItem?.id ?? null,
        labels: item === null ? [] : fieldList(item.fields, SOURCE_FIELDS.labels),
        assignees:
          item === null
            ? []
            : assigneeNames(graph.names, fieldList(item.fields, SOURCE_FIELDS.assignees)),
        claims: claims
          .filter((claim) => claim.live)
          .map((claim) => ({ member: claim.member, agent: claim.agent })),
        decisions: based.length,
        facts: learned.size,
        status: task.status,
        linked:
          item === null
            ? null
            : {
                id: item.id,
                origin: item.system,
                type: item.type,
                number: itemNumber(item),
                url: item.url,
                state: item.state,
                container: parent?.id ?? null,
              },
        proposed: item !== null && (await proposedTargets(projector)).has(item.id),
      },
      excerpt: task.statusNote ?? item?.excerpt ?? null,
      updatedAt: item?.updatedAt ?? null,
      containerTitle: workItem?.title ?? null,
      decisions: cards(
        based.map((decision) => decision.id),
        graph.decisions,
      ),
      facts: cards([...learned], graph.facts),
      claims,
      handoffs: graph.handoffs.filter((handoff) => handoff.task.id === id).sort(newestFirst),
      links,
      referredBy,
      task,
      closedIn:
        workItem?.status === "closed"
          ? {
              workItem: workItem.id,
              targets: [...graph.workItems.values()]
                .filter((other) => other.status === "open")
                .map((other) => ({ id: other.id, title: other.title })),
            }
          : null,
    };
  }
  const item = await projector.sourceItem(id);
  if (item === null) {
    return null;
  }
  const [parent, links, referredBy] = await Promise.all([
    item.parent === null ? null : projector.sourceItem(item.parent),
    lookup(item.links),
    lookup(item.referredBy),
  ]);
  const labels = fieldList(item.fields, SOURCE_FIELDS.labels);
  const assignees = assigneeNames(graph.names, fieldList(item.fields, SOURCE_FIELDS.assignees));
  const decisions = cards(item.decisions, graph.decisions);
  const facts = cards(item.facts, graph.facts);
  return {
    card: {
      id,
      origin: item.system,
      type: item.type,
      title: item.title,
      column: SOURCE_BOARD_COLUMNS[item.status],
      state: item.state,
      url: item.url,
      number: itemNumber(item),
      container: parent?.id ?? null,
      labels,
      assignees,
      claims: [],
      decisions: decisions.length,
      facts: facts.length,
      status: null,
      linked: null,
      proposed: (await proposedTargets(projector)).has(id),
    },
    excerpt: item.excerpt,
    updatedAt: item.updatedAt,
    containerTitle: parent?.title ?? null,
    decisions,
    facts,
    claims: [],
    handoffs: [],
    links,
    referredBy,
    task: null,
    closedIn: null,
  };
}

// The visible cards of `ids`, newest first.
function cards<T extends { at: number }>(ids: readonly string[], from: Map<string, T>): T[] {
  return ids
    .flatMap((other) => {
      const found = from.get(other);
      return found === undefined ? [] : [found];
    })
    .sort(newestFirst);
}

/**
 * A project's newest board items, by when their version reached the
 * memory, for the home page. The page filters them by the last visit.
 */
export async function sourceUpdates(
  store: ProjectStore,
  project: { id: string; name: string },
): Promise<SourceUpdate[]> {
  const items = await store.projector.sourceItems();
  return items
    .filter((item) => BOARD_SOURCE_TYPES.includes(item.type))
    .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
    .slice(0, SOURCE_UPDATES_PER_PROJECT)
    .map((item) => ({
      project: project.id,
      projectName: project.name,
      item: {
        id: item.id,
        title: item.title,
        system: item.system,
        type: item.type,
        number: itemNumber(item),
        column: SOURCE_BOARD_COLUMNS[item.status],
        state: item.state,
        updatedAt: item.updatedAt,
        at: item.at,
      },
    }));
}
