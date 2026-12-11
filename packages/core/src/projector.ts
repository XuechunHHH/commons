// Builds a project's graph from its events. Every effect is a MERGE on a
// stable ID, a write that keeps the value of the latest clock, or a value
// recomputed from all the events it depends on, so the graph depends only on
// the set of events applied, never on their order, and applying an event
// twice changes nothing. The Projector never reads local time.

import { canonicalJson, compareCodeUnits } from "./canonical.js";
import { compareHlc, parseHlc } from "./clock.js";
import { verifyDeviceProof } from "./crypto/device-proof.js";
import {
  compareEventOrder,
  DEFAULT_FACT_SCOPE,
  type Event,
  type EventOf,
  eventId,
  eventIdText,
  INITIAL_TASK_STATUS,
  MAX_SHARED_MCP_SERVERS,
  MAX_SHARED_SKILLS,
  type ReadEvent,
  type RetractableKind,
  readEvent,
  type SourceItemStatus,
  type SourceItemType,
  type SourceSystem,
  type TaskStatus,
  type UpdateDecision,
  type UpdateIssueState,
  type WebSourceSystem,
} from "./events.js";
import { parseSourceRef, sourceEntityId } from "./sources/ids.js";
import { type ProjectedSourceItem, sourceContentHash } from "./sources/item.js";
import { MAX_OPEN_UPDATE_PROPOSALS, updateChangeKey } from "./sources/proposal-rules.js";
import type { GraphParams, GraphRun, GraphStore, GraphValue } from "./store.js";

/** Graph labels the Projector writes. */
export const GRAPH_LABELS = {
  event: "Event",
  member: "Member",
  device: "Device",
  deviceRemoval: "DeviceRemoval",
  keyEpoch: "KeyEpoch",
  fact: "Fact",
  entity: "Entity",
  source: "Source",
  decision: "Decision",
  workItem: "WorkItem",
  task: "Task",
  move: "Move",
  handoff: "Handoff",
  release: "Release",
  retraction: "Retraction",
  project: "Project",
  templateChoice: "TemplateChoice",
  nameClaim: "NameClaim",
  deviceClaim: "DeviceClaim",
  inviteSpend: "InviteSpend",
  removalClaim: "RemovalClaim",
  titleClaim: "TitleClaim",
  sourceItem: "SourceItem",
  sourceVersion: "SourceVersion",
  updateProposal: "UpdateProposal",
  updateDecision: "UpdateDecision",
  updateOutcome: "UpdateOutcome",
  skill: "Skill",
  mcpServer: "McpServer",
  setupRemoval: "SetupRemoval",
  reaffirmation: "Reaffirmation",
} as const;

/** Relationship types the Projector writes. */
export const RELATIONSHIPS = {
  by: "BY",
  about: "ABOUT",
  sourcedFrom: "SOURCED_FROM",
  contradicts: "CONTRADICTS",
  supersedes: "SUPERSEDES",
  basedOn: "BASED_ON",
  has: "HAS",
  decided: "DECIDED",
  continuedIn: "CONTINUED_IN",
  claimedBy: "CLAIMED_BY",
  learnedWhile: "LEARNED_WHILE",
  for: "FOR",
  to: "TO",
  partOf: "PART_OF",
  in: "IN",
  refersTo: "REFERS_TO",
  cites: "SOURCE",
  because: "BECAUSE",
  sharedBy: "SHARED_BY",
  replaces: "REPLACES",
  reaffirms: "REAFFIRMS",
} as const;

/**
 * How facts written before FactAdded had `workItem` and `section` named them
 * (LLD-08's first version): as entities `workitem:<id>` and
 * `section:<heading>` in `about`. `facts()` still reads them that way.
 */
export const LEGACY_WORK_ITEM_ENTITY_PREFIX = "workitem:";
export const LEGACY_SECTION_ENTITY_PREFIX = "section:";

// The ID of the one TemplateChoice node.
const TEMPLATE_CHOICE_ID = "project";

/** How many events one `apply` call may hold, unless `Projector.open` sets another limit. */
export const MAX_EVENTS_PER_CALL = 500;

const L = GRAPH_LABELS;
const R = RELATIONSHIPS;

// The label of the node each retractable kind creates. A claim is a
// CLAIMED_BY relationship, not a node.
const RETRACTABLE_NODE_LABELS = {
  FactAdded: L.fact,
  DecisionMade: L.decision,
  WorkItemOpened: L.workItem,
  TaskCreated: L.task,
  HandedOff: L.handoff,
} as const satisfies Partial<Record<RetractableKind, string>>;

// The properties a retraction removes from a node: the text people wrote.
// The ID, the links, and the `retracted` marker stay.
const PURGED_PROPERTIES: Partial<Record<string, readonly string[]>> = {
  [L.fact]: ["text"],
  [L.decision]: ["choice", "reason"],
  [L.titleClaim]: ["title"],
};

// The properties that identify a node of each label in a dump. A label not
// listed is identified by `id`.
const IDENTITY_PROPERTIES: Partial<Record<string, readonly string[]>> = {
  [L.member]: ["key"],
  [L.device]: ["key"],
  [L.entity]: ["name"],
};
const DEFAULT_IDENTITY = ["id"] as const;

// Indexes Projector.open creates: [label, property].
const INDEXES = [
  [L.event, "id"],
  [L.fact, "id"],
  [L.decision, "id"],
  [L.workItem, "id"],
  [L.task, "id"],
  [L.handoff, "id"],
  [L.release, "id"],
  [L.release, "claim"],
  [L.retraction, "id"],
  [L.retraction, "target"],
  [L.move, "id"],
  [L.move, "task"],
  [L.member, "key"],
  [L.device, "key"],
  [L.deviceRemoval, "id"],
  [L.keyEpoch, "id"],
  [L.entity, "name"],
  [L.source, "id"],
  [L.templateChoice, "id"],
  [L.nameClaim, "id"],
  [L.nameClaim, "member"],
  [L.deviceClaim, "id"],
  [L.deviceClaim, "device"],
  [L.inviteSpend, "id"],
  [L.inviteSpend, "invite"],
  [L.removalClaim, "id"],
  [L.titleClaim, "id"],
  [L.titleClaim, "node"],
  [L.nameClaim, "invite"],
  [L.deviceClaim, "invite"],
  [L.sourceItem, "id"],
  [L.sourceVersion, "id"],
  [L.sourceVersion, "item"],
  [L.updateProposal, "id"],
  [L.updateDecision, "id"],
  [L.updateOutcome, "id"],
  [L.skill, "id"],
  [L.skill, "name"],
  [L.mcpServer, "id"],
  [L.mcpServer, "name"],
  [L.setupRemoval, "id"],
  [L.reaffirmation, "id"],
] as const;

/**
 * The version of the graph this code builds from events. `Projector.open`
 * rebuilds a store whose graph an older version built, so every store holds
 * what this code would build. Version 2 added the membership claims
 * (NameClaim, DeviceClaim, InviteSpend) that make invite spends order-free;
 * version 3 added RemovalClaim and each epoch's admins; version 4 added
 * TitleClaim (renames by the item's author or the creator, retractable)
 * and each work item's opening title; version 5 purges the text of
 * retracted renames, which version 4 kept; version 6 added source items
 * (LLD-10), with the facts and decisions that cite them; version 7 added
 * proposed updates to GitHub and Notion (LLD-12), which older code stored
 * without projecting; version 8 added shared skills and MCP servers
 * (LLD-13), which older code stored the same way; version 9 added
 * reaffirmed decisions (LLD-14), stored the same way.
 */
export const GRAPH_VERSION = 9;

/**
 * Thrown by `Projector.open` when a newer version of Commons built the
 * store's graph, or when rebuilding an older graph failed. On a store with
 * transactions the store is left as it was, because the rebuild runs in one;
 * on one without, open it again to finish the rebuild.
 */
export class GraphVersionError extends Error {
  override readonly name = "GraphVersionError";
}

/**
 * A Cypher condition that is true when the node `alias` is visible: its own
 * event has arrived (a node made only by a reference has no `author`), and it
 * was not retracted. Every read method and disagreement uses it.
 */
export function visibleNode(alias: string): string {
  return `(${alias}.author IS NOT NULL AND ${alias}.retracted IS NULL)`;
}

/**
 * A Cypher condition that is true when the CLAIMED_BY relationship `alias` is
 * live at the time in parameter `$now`: not retracted, not released, and not
 * yet ended.
 */
export function liveClaim(alias: string): string {
  return `(${alias}.until > $now AND ${alias}.retracted IS NULL AND ${alias}.released IS NULL)`;
}

/** Thrown by `Projector.open` when the store already records another project or creator. */
export class ProjectMismatchError extends Error {
  override readonly name = "ProjectMismatchError";
}

/** Thrown when one `apply` call holds more events than the Projector's limit. */
export class TooManyEventsError extends Error {
  override readonly name = "TooManyEventsError";
}

/** Thrown by `rebuild` when a stored event no longer hashes to its ID. */
export class EventIntegrityError extends Error {
  override readonly name = "EventIntegrityError";
}

/** What `apply` did with one event. */
export type EventOutcome =
  /** New to this store, and projected into the graph. */
  | { status: "applied"; id: string }
  /** Already in this store, or an earlier copy in the same call. Nothing changed. */
  | { status: "duplicate"; id: string }
  /** Stored, but not projected: a newer schema version or a kind this code does not know. */
  | { status: "skipped"; id: string; reason: string }
  /** Not stored. `id` is null when the event is too malformed to have one. */
  | { status: "rejected"; id: string | null; reason: string };

/** What one `apply` call did: one outcome per event, in the order they were given. */
export type ApplyResult = { outcomes: EventOutcome[] };

/** What `rebuild` did. */
export type RebuildResult = {
  /** How many stored events were projected. */
  projected: number;
  /** Stored events this code does not project, with the reason. */
  skipped: { id: string; reason: string }[];
};

/** A decision that more than one current decision supersedes. */
export type SupersessionConflict = { decision: string; supersededBy: string[] };

/** A live claim on a task. */
export type LiveClaim = { claim: string; member: string; until: number };

/** A task with live claims from more than one member. */
export type ClaimOverlap = { task: string; claims: LiveClaim[] };

/** A fact that contradicts another. */
export type Contradiction = { fact: string; contradicts: string };

/** The disagreements the graph shows, derived by query each time. */
export type Disagreements = {
  supersessionConflicts: SupersessionConflict[];
  claimOverlaps: ClaimOverlap[];
  contradictions: Contradiction[];
};

/** Where a node's event says it came from. */
export type SourceView = { kind: string; ref: string };

/** A visible fact. */
export type FactView = {
  id: string;
  text: string;
  author: string;
  agent: string | null;
  at: number;
  scope: string;
  estimate: boolean;
  sources: SourceView[];
  about: string[];
  /** The task it was learned while doing (LEARNED_WHILE), if any. */
  task: string | null;
  /** The visible facts it contradicts, sorted. */
  contradicts: string[];
  /** The work item it is part of, from its event or, for older facts, its `about` entities. */
  workItem: string | null;
  /** The work item section it is, such as "Requirements", read the same way. */
  section: string | null;
  /** The clock of its event, to order facts written in one millisecond. */
  hlc: string;
  /** The visible source items it cites (SOURCE), sorted. */
  sourceItems: string[];
};

/** A visible decision. */
export type DecisionView = {
  id: string;
  choice: string;
  reason: string;
  author: string;
  at: number;
  supersedes: string[];
  current: boolean;
  /** The visible work item it was made in (DECIDED), if any. */
  workItem: string | null;
  /** The visible facts it is based on, sorted. */
  basedOn: string[];
  /** The visible source items it is based on, sorted. */
  basedOnSources: string[];
  source: SourceView | null;
  /** The clock of its event. */
  hlc: string;
};

/** A visible task. */
export type TaskView = {
  id: string;
  title: string;
  status: TaskStatus;
  statusNote: string | null;
  author: string;
  workItem: string | null;
  /** When it was created, in epoch milliseconds. */
  at: number;
  /** The clock of its TaskCreated, to order tasks created in one millisecond. */
  hlc: string;
  /** The event that set its status: its TaskCreated, or the winning TaskStatusChanged. */
  statusEvent: string;
  /** The event that set its title: its TaskCreated, or the winning TaskRenamed. */
  titleEvent: string;
  source: SourceView | null;
};

/** A visible work item. */
export type WorkItemView = {
  id: string;
  title: string;
  goal: string | null;
  status: "open" | "closed";
  opened: number;
  closed: number | null;
  /** The visible work items its tasks moved to when it closed (CONTINUED_IN), sorted. */
  continuedIn: string[];
  /** The event that set its title: its WorkItemOpened, or the winning WorkItemRenamed. */
  titleEvent: string;
  /** The title it was opened with, which no rename changes: its file name's slug. */
  openedTitle: string;
  /** The member who opened it: with the project creator, the only one whose renames count. */
  author: string;
  source: SourceView | null;
};

/** A member, by member id, with the name their latest accepted MemberAdded gave. */
export type MemberView = { id: string; name: string | null };

/** The project's template, as the creator's latest TemplateChosen names it. */
export type TemplateChoiceView = { template: string; version: number; at: number };

/**
 * A visible source item (LLD-10): the winning version of an item from
 * GitHub or Notion, with what the memory links to it.
 */
export type SourceItemView = {
  id: string;
  system: SourceSystem;
  externalId: string;
  type: SourceItemType;
  /** Its page on the web; null for a local folder's doc (LLD-10). */
  url: string | null;
  title: string;
  status: SourceItemStatus;
  /** The system's own word for its state, such as "merged". */
  state: string | null;
  /** The system's own updated time, as the winning version says. */
  updatedAt: string;
  excerpt: string | null;
  fields: Record<string, string>;
  /** The visible item it is in (IN), such as its milestone. */
  parent: string | null;
  /** The externalId of its parent, whether or not that is imported. */
  parentExternalId: string | null;
  /** The visible items it refers to (REFERS_TO), sorted. */
  links: string[];
  /** The visible items that refer to it, sorted. */
  referredBy: string[];
  /** The visible decisions based on it, sorted. */
  decisions: string[];
  /** The visible facts that cite it, sorted. */
  facts: string[];
  /** The member whose import wrote the winning version. */
  author: string;
  via: "browser" | "daemon";
  /** When the winning version was written, in epoch milliseconds. */
  at: number;
  /** The winning version's event. */
  versionEvent: string;
};

/** One change of a proposed update, as its event holds it. */
export type UpdateChange =
  | { op: "set-state"; to: UpdateIssueState }
  | { op: "set-status"; property: string; to: string }
  | { op: "comment"; text: string };

/**
 * Where a proposed update stands (LLD-12): `proposed` until a person
 * decides, then `approved` or `dismissed`; an approved one ends `sent`,
 * `stale`, or `failed`. `sent`, `dismissed`, `stale`, and `failed` are final.
 */
export const UPDATE_PROPOSAL_STATES = [
  "proposed",
  "approved",
  "dismissed",
  "sent",
  "stale",
  "failed",
] as const;

/** Where a proposed update stands. */
export type UpdateProposalState = (typeof UPDATE_PROPOSAL_STATES)[number];

/** The states of a proposal that is still open: not yet final. */
export const OPEN_UPDATE_PROPOSAL_STATES: readonly UpdateProposalState[] = ["proposed", "approved"];

/** A proposed update that counts: not refused as a duplicate, past the limit, or naming the wrong item. */
export type UpdateProposalView = {
  id: string;
  /** The source item's derived ID. */
  target: string;
  system: WebSourceSystem;
  externalId: string;
  baseUpdatedAt: string;
  /** The item's state or status when the proposal was made, if it had one. */
  baseState: string | null;
  change: UpdateChange[];
  /** The visible tasks, decisions, and facts it names as its reason, sorted. */
  because: string[];
  reason: string;
  author: string;
  agent: string | null;
  at: number;
  hlc: string;
  state: UpdateProposalState;
  /** The winning decision, who made it, and when, or null before anyone decides. */
  decision: UpdateDecision | null;
  decidedBy: string | null;
  decidedAt: number | null;
  /** The send that made it final: the GitHub comment URL, or why it failed. */
  detail: string | null;
  /** The member whose device recorded the send that made it final. */
  sentBy: string | null;
  sentAt: number | null;
};

/** A shared skill's current version (LLD-13). */
export type SharedSkillView = {
  /** The event ID of this version: what an approval or a removal names. */
  id: string;
  name: string;
  description: string;
  /** The markdown instructions. */
  body: string;
  /** The member who shared this version. */
  author: string;
  at: number;
  hlc: string;
  /** The earlier version it names as replaced, if any. */
  replaces: string | null;
};

/** How a shared MCP server is reached: a command over stdio, or an https URL. */
export type McpTransport =
  | { type: "stdio"; command: string; args: string[] }
  | { type: "http"; url: string };

/** A shared MCP server's current version (LLD-13). */
export type SharedMcpServerView = {
  /** The event ID of this version. A device approves exactly this ID. */
  id: string;
  name: string;
  description: string;
  transport: McpTransport;
  /** The names of the environment variables it needs. Never values. */
  env: string[];
  author: string;
  at: number;
  hlc: string;
  replaces: string | null;
};

/** Options for `Projector.open`. */
export type ProjectorOptions = {
  /** The project's id. Events of any other project are rejected. */
  project: string;
  /**
   * The member who created the project. Besides a member themselves, only
   * the creator may name a member, and retract or release anything. The
   * first open records it in the store, and later opens must match it.
   */
  creator: string;
  /** How many events one `apply` call may hold. MAX_EVENTS_PER_CALL by default. */
  maxEventsPerCall?: number;
};

type Prepared = {
  id: string;
  read: ReadEvent;
  hlc: string;
  sig: string | undefined;
};

// The parameters every effect statement uses.
type Base = {
  id: string;
  hlc: string;
  at: number;
  author: string;
  agent: string | null;
  creator: string;
};

// Keeps the value written by the latest clock, with ties broken by event ID.
// `prefix` names the bookkeeping properties, such as statusHlc and statusEvent.
const LATEST_WINS = (alias: string, prefix: string) =>
  `${alias}.${prefix}Hlc IS NULL OR $hlc > ${alias}.${prefix}Hlc OR ` +
  `($hlc = ${alias}.${prefix}Hlc AND $id > ${alias}.${prefix}Event)`;

// True when a Retraction of the node or claim `alias` exists and its author
// may retract it: the target's author, or the project creator.
const RETRACTION_EXISTS = (alias: string, kind: RetractableKind, targetAuthor: string) =>
  `EXISTS { MATCH (retraction:${L.retraction}) WHERE retraction.target = ${alias}.id ` +
  `AND retraction.targetKind = '${kind}' ` +
  `AND (retraction.author = ${targetAuthor} OR retraction.author = $creator) }`;

/**
 * Applies events to one project's graph in a GraphStore, and reads the graph
 * back. Create it with `Projector.open`. A member's `key` in the graph is
 * their member id.
 */
export class Projector {
  readonly #store: GraphStore;
  readonly #project: string;
  readonly #creator: string;
  readonly #maxEventsPerCall: number;

  private constructor(store: GraphStore, options: ProjectorOptions) {
    this.#store = store;
    this.#project = options.project;
    this.#creator = options.creator;
    this.#maxEventsPerCall = options.maxEventsPerCall ?? MAX_EVENTS_PER_CALL;
  }

  /** The member who created the project, as `Projector.open` recorded it. */
  get creator(): string {
    return this.#creator;
  }

  /** Opens a Projector on `store`, creating the indexes it needs. */
  /**
   * Opens a Projector on `store`, creating the indexes it needs. The first
   * open records the project and its creator in the store, as a `Project`
   * node; every later open must pass the same values, or it throws
   * ProjectMismatchError. So a store's graph depends only on its events and
   * that node, never on how a caller opens it. LLD-05 replaces the recorded
   * creator with a signed record.
   */
  static async open(store: GraphStore, options: ProjectorOptions): Promise<Projector> {
    for (const [label, property] of INDEXES) {
      await store.run(
        `CREATE INDEX ${label.toLowerCase()}_${property} IF NOT EXISTS FOR (n:${label}) ON (n.${property})`,
      );
    }
    const recorded = await store.transaction(async (run) => {
      const rows = await run(
        `MATCH (p:${L.project}) RETURN p.id AS id, p.creator AS creator, p.graphVersion AS version`,
      );
      if (rows.length === 0) {
        await run(`CREATE (:${L.project} {id: $id, creator: $creator, graphVersion: $version})`, {
          id: options.project,
          creator: options.creator,
          version: GRAPH_VERSION,
        });
        return { id: options.project, creator: options.creator, version: GRAPH_VERSION };
      }
      return {
        id: String(rows[0]?.id),
        creator: String(rows[0]?.creator),
        version: Number(rows[0]?.version ?? 1),
      };
    });
    if (recorded.id !== options.project || recorded.creator !== options.creator) {
      throw new ProjectMismatchError(
        "this store holds another project, or the same project with another creator",
      );
    }
    const projector = new Projector(store, options);
    if (recorded.version > GRAPH_VERSION) {
      throw new GraphVersionError(
        `a newer Commons built this store's graph (version ${recorded.version}); this one builds version ${GRAPH_VERSION}`,
      );
    }
    if (recorded.version < GRAPH_VERSION) {
      // An older version built this graph: build it again from the events.
      try {
        await projector.rebuild();
      } catch (error) {
        throw new GraphVersionError(
          `the store's graph is version ${recorded.version}, and rebuilding it as version ${GRAPH_VERSION} failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      await store.run(`MATCH (p:${L.project}) SET p.graphVersion = $version`, {
        version: GRAPH_VERSION,
      });
    }
    return projector;
  }

  /**
   * Validates and applies events, and reports what happened to each one in
   * its outcome. One bad event is rejected on its own and does not stop the
   * others. Events are applied in clock order, in one transaction.
   *
   * This method does not check signatures: the sync layer (LLD-04) and the
   * key layer (LLD-05) verify `sig` before they call `apply`.
   *
   * The Event node's `json` is the text the ID hashes, without `sig`. Copies
   * of one event can carry different signatures, so the node keeps the
   * smallest `sig` seen, which is the same whatever order copies arrive in.
   *
   * Each event's effects are written before its Event node, so on a store
   * without transactions, a call that fails halfway is finished by applying
   * the same events again.
   *
   * @param input one event, or an array of at most `maxEventsPerCall` events
   * @throws TooManyEventsError if the array is longer than the limit
   */
  async apply(input: unknown): Promise<ApplyResult> {
    const inputs: unknown[] = Array.isArray(input) ? input : [input];
    if (inputs.length > this.#maxEventsPerCall) {
      throw new TooManyEventsError(
        `one call may apply at most ${this.#maxEventsPerCall} events, not ${inputs.length}`,
      );
    }
    const outcomes: (EventOutcome | undefined)[] = inputs.map(() => undefined);
    const byId = new Map<string, { prepared: Prepared; indexes: number[] }>();
    for (const [index, item] of inputs.entries()) {
      const prepared = await this.#prepare(item);
      if ("reason" in prepared) {
        outcomes[index] = { status: "rejected", id: prepared.id, reason: prepared.reason };
        continue;
      }
      const group = byId.get(prepared.id);
      if (group === undefined) {
        byId.set(prepared.id, { prepared, indexes: [index] });
      } else {
        // A copy within one call: keep the smallest signature, as the store does across calls.
        group.indexes.push(index);
        if (isSmallerSig(prepared.sig, group.prepared.sig)) {
          group.prepared = { ...group.prepared, sig: prepared.sig };
        }
      }
    }
    const batch = [...byId.values()].sort((a, b) => compareEventOrder(a.prepared, b.prepared));
    await this.#store.transaction(async (run) => {
      for (const { prepared, indexes } of batch) {
        const [first, ...copies] = indexes as [number, ...number[]];
        for (const copy of copies) {
          outcomes[copy] = { status: "duplicate", id: prepared.id };
        }
        outcomes[first] = await this.#applyOne(run, prepared);
      }
    });
    return { outcomes: outcomes.map((outcome) => outcome as EventOutcome) };
  }

  /**
   * Deletes everything except the Event nodes and the Project node, and
   * projects the events again:
   * Retracted and Released events first, so a rebuild that stops partway
   * never shows something retracted or released; then the rest in clock
   * order. Events this code does not know are reported as skipped. On a
   * store without transactions, run `rebuild` again after any failure.
   */
  rebuild(): Promise<RebuildResult> {
    return this.#store.transaction(async (run) => {
      const rows = await run(
        `MATCH (e:${L.event}) RETURN e.id AS id, e.json AS json ORDER BY e.hlc, e.id`,
      );
      const known: { event: Event; id: string }[] = [];
      const skipped: RebuildResult["skipped"] = [];
      for (const row of rows) {
        const storedId = String(row.id);
        let read: ReadEvent;
        try {
          read = readEvent(JSON.parse(String(row.json)));
        } catch (error) {
          skipped.push({ id: storedId, reason: (error as Error).message });
          continue;
        }
        const id = await eventId(read.event);
        if (id !== storedId) {
          throw new EventIntegrityError(`stored event ${storedId} hashes to ${id}`);
        }
        if (read.known) {
          known.push({ event: read.event, id });
        } else {
          skipped.push({ id, reason: read.reason });
        }
      }
      await run(`MATCH (n) WHERE NOT n:${L.event} AND NOT n:${L.project} DETACH DELETE n`);
      const first = known.filter(({ event }) => isRetractionOrRelease(event));
      const rest = known.filter(({ event }) => !isRetractionOrRelease(event));
      for (const { event, id } of [...first, ...rest]) {
        await project(run, event, this.#base(event, id));
      }
      return { projected: known.length, skipped };
    });
  }

  /**
   * The whole graph as canonical JSON: nodes and relationships, each sorted
   * by its own canonical JSON. Two stores that hold the same events return
   * the same string.
   */
  dump(): Promise<string> {
    return this.#store.transaction(async (run) => {
      const nodeRows = await run(
        "MATCH (n) RETURN labels(n) AS labels, properties(n) AS properties",
      );
      const relationshipRows = await run(
        "MATCH (a)-[r]->(b) RETURN type(r) AS type, properties(r) AS properties, " +
          "labels(a) AS fromLabels, properties(a) AS fromProperties, " +
          "labels(b) AS toLabels, properties(b) AS toProperties",
      );
      const nodes = nodeRows.map((row) => ({
        labels: sortedLabels(row.labels),
        properties: row.properties,
      }));
      const relationships = relationshipRows.map((row) => ({
        type: row.type,
        from: identity(row.fromLabels, row.fromProperties),
        to: identity(row.toLabels, row.toProperties),
        properties: row.properties,
      }));
      return canonicalJson({
        nodes: sortCanonical(nodes),
        relationships: sortCanonical(relationships),
      });
    });
  }

  /**
   * The disagreements in the graph: decisions superseded by more than one
   * current decision, tasks with live claims from more than one member at
   * `now` (epoch milliseconds), and facts that contradict each other. Only
   * visible facts, decisions, tasks, and live claims count.
   */
  disagreements(now: number): Promise<Disagreements> {
    return this.#store.transaction(async (run) => {
      const supersessions = await run(
        `MATCH (old:${L.decision})<-[:${R.supersedes}]-(newer:${L.decision}) ` +
          `WHERE ${visibleNode("old")} AND ${visibleNode("newer")} AND ${NOT_SUPERSEDED("newer")} ` +
          "WITH old, collect(newer.id) AS by WHERE size(by) > 1 " +
          "RETURN old.id AS decision, by",
      );
      const claims = await run(
        `MATCH (t:${L.task})-[c:${R.claimedBy}]->(m:${L.member}) ` +
          `WHERE ${visibleNode("t")} AND ${liveClaim("c")} ` +
          "WITH t, collect({claim: c.id, member: m.key, until: c.until}) AS claims, " +
          "count(DISTINCT m.key) AS members WHERE members > 1 " +
          "RETURN t.id AS task, claims",
        { now },
      );
      const contradictions = await run(
        `MATCH (a:${L.fact})-[:${R.contradicts}]->(b:${L.fact}) ` +
          `WHERE ${visibleNode("a")} AND ${visibleNode("b")} ` +
          "RETURN a.id AS fact, b.id AS contradicts",
      );
      return {
        supersessionConflicts: supersessions
          .map((row) => ({
            decision: String(row.decision),
            supersededBy: strings(row.by).sort(compareCodeUnits),
          }))
          .sort((a, b) => compareCodeUnits(a.decision, b.decision)),
        claimOverlaps: claims
          .map((row) => ({
            task: String(row.task),
            claims: (row.claims as Record<string, unknown>[])
              .map((claim) => ({
                claim: String(claim.claim),
                member: String(claim.member),
                until: Number(claim.until),
              }))
              .sort((a, b) => compareCodeUnits(a.claim, b.claim)),
          }))
          .sort((a, b) => compareCodeUnits(a.task, b.task)),
        contradictions: contradictions
          .map((row) => ({ fact: String(row.fact), contradicts: String(row.contradicts) }))
          .sort(
            (a, b) =>
              compareCodeUnits(a.fact, b.fact) || compareCodeUnits(a.contradicts, b.contradicts),
          ),
      };
    });
  }

  /**
   * The IDs of current decisions: visible, and not superseded by a visible
   * decision. Two decisions that supersede the same one are both current.
   */
  async currentDecisions(): Promise<string[]> {
    const rows = await this.#store.run(
      `MATCH (d:${L.decision}) WHERE ${visibleNode("d")} AND ${NOT_SUPERSEDED("d")} RETURN d.id AS id`,
    );
    return rows.map((row) => String(row.id)).sort(compareCodeUnits);
  }

  /**
   * Every visible fact, sorted by ID. A fact written before FactAdded had
   * `workItem` and `section` gets them from its `workitem:` and `section:`
   * entities (LEGACY_WORK_ITEM_ENTITY_PREFIX), which stay in `about`.
   */
  async facts(): Promise<FactView[]> {
    const rows = await this.#store.run(
      `MATCH (f:${L.fact}) WHERE ${visibleNode("f")} ` +
        "RETURN f.id AS id, f.text AS text, f.author AS author, f.agent AS agent, f.at AS at, " +
        "f.scope AS scope, f.estimate AS estimate, f.section AS section, f.hlc AS hlc, " +
        `[(f)-[:${R.sourcedFrom}]->(s:${L.source}) | {kind: s.kind, ref: s.ref}] AS sources, ` +
        `[(f)-[:${R.about}]->(e:${L.entity}) | e.name] AS about, ` +
        `[(f)-[:${R.learnedWhile}]->(t:${L.task}) WHERE ${visibleNode("t")} | t.id] AS tasks, ` +
        `[(f)-[:${R.contradicts}]->(o:${L.fact}) WHERE ${visibleNode("o")} | o.id] AS contradicts, ` +
        `[(f)-[:${R.partOf}]->(w:${L.workItem}) WHERE ${visibleNode("w")} | w.id] AS workItems, ` +
        `[(f)-[:${R.cites}]->(s:${L.sourceItem}) WHERE ${visibleNode("s")} | s.id] AS sourceItems`,
    );
    return rows
      .map((row) => {
        const about = strings(row.about).sort(compareCodeUnits);
        const legacyWorkItem = withPrefix(about, LEGACY_WORK_ITEM_ENTITY_PREFIX);
        const legacySection = withPrefix(about, LEGACY_SECTION_ENTITY_PREFIX);
        const workItem = nullableString(strings(row.workItems)[0]);
        return {
          id: String(row.id),
          text: String(row.text),
          author: String(row.author),
          agent: nullableString(row.agent),
          at: Number(row.at),
          scope: String(row.scope),
          estimate: row.estimate === true,
          sources: sourcesOf(row.sources),
          about,
          task: nullableString(strings(row.tasks)[0]),
          contradicts: strings(row.contradicts).sort(compareCodeUnits),
          hlc: String(row.hlc),
          sourceItems: strings(row.sourceItems).sort(compareCodeUnits),
          workItem: workItem ?? (legacySection === null ? null : legacyWorkItem),
          section:
            workItem === null
              ? legacyWorkItem === null
                ? null
                : legacySection
              : nullableString(row.section),
        };
      })
      .sort((a, b) => compareCodeUnits(a.id, b.id));
  }

  /** Every visible decision, sorted by ID. `supersedes` lists only visible decisions. */
  async decisions(): Promise<DecisionView[]> {
    const rows = await this.#store.run(
      `MATCH (d:${L.decision}) WHERE ${visibleNode("d")} ` +
        "RETURN d.id AS id, d.choice AS choice, d.reason AS reason, d.author AS author, d.at AS at, " +
        "d.hlc AS hlc, " +
        `[(d)-[:${R.supersedes}]->(old:${L.decision}) WHERE ${visibleNode("old")} | old.id] AS supersedes, ` +
        `${NOT_SUPERSEDED("d")} AS current, ` +
        `[(w:${L.workItem})-[:${R.decided}]->(d) WHERE ${visibleNode("w")} | w.id] AS workItems, ` +
        `[(d)-[:${R.basedOn}]->(f:${L.fact}) WHERE ${visibleNode("f")} | f.id] AS basedOn, ` +
        `[(d)-[:${R.basedOn}]->(i:${L.sourceItem}) WHERE ${visibleNode("i")} | i.id] AS basedOnSources, ` +
        `[(d)-[:${R.sourcedFrom}]->(s:${L.source}) | {kind: s.kind, ref: s.ref}] AS sources`,
    );
    return rows
      .map((row) => ({
        id: String(row.id),
        choice: String(row.choice),
        reason: String(row.reason),
        author: String(row.author),
        at: Number(row.at),
        supersedes: strings(row.supersedes).sort(compareCodeUnits),
        current: row.current === true,
        workItem: nullableString(strings(row.workItems).sort(compareCodeUnits)[0]),
        basedOn: strings(row.basedOn).sort(compareCodeUnits),
        basedOnSources: strings(row.basedOnSources).sort(compareCodeUnits),
        source: sourcesOf(row.sources)[0] ?? null,
        hlc: String(row.hlc),
      }))
      .sort((a, b) => compareCodeUnits(a.id, b.id));
  }

  /** Every visible task, with the visible work item that holds it, sorted by ID. */
  async tasks(): Promise<TaskView[]> {
    const rows = await this.#store.run(
      `MATCH (t:${L.task}) WHERE ${visibleNode("t")} ` +
        "RETURN t.id AS id, t.title AS title, t.status AS status, t.statusNote AS statusNote, " +
        "t.author AS author, t.at AS at, t.hlc AS hlc, t.statusEvent AS statusEvent, " +
        "coalesce(t.titleEvent, t.id) AS titleEvent, " +
        `[(w:${L.workItem})-[:${R.has}]->(t) WHERE ${visibleNode("w")} | w.id] AS workItems, ` +
        `[(t)-[:${R.sourcedFrom}]->(s:${L.source}) | {kind: s.kind, ref: s.ref}] AS sources`,
    );
    return rows
      .map((row) => ({
        id: String(row.id),
        title: String(row.title),
        status: String(row.status) as TaskStatus,
        statusNote: nullableString(row.statusNote),
        author: String(row.author),
        workItem: nullableString(strings(row.workItems)[0]),
        at: Number(row.at),
        hlc: String(row.hlc),
        statusEvent: String(row.statusEvent),
        titleEvent: String(row.titleEvent),
        source: sourcesOf(row.sources)[0] ?? null,
      }))
      .sort((a, b) => compareCodeUnits(a.id, b.id));
  }

  /** Every visible work item, sorted by ID. */
  async workItems(): Promise<WorkItemView[]> {
    const rows = await this.#store.run(
      `MATCH (w:${L.workItem}) WHERE ${visibleNode("w")} ` +
        "RETURN w.id AS id, w.title AS title, w.goal AS goal, w.status AS status, " +
        "w.opened AS opened, w.closed AS closed, coalesce(w.titleEvent, w.id) AS titleEvent, " +
        "w.openedTitle AS openedTitle, w.author AS author, " +
        `[(w)-[:${R.continuedIn}]->(next:${L.workItem}) WHERE ${visibleNode("next")} | next.id] AS continuedIn, ` +
        `[(w)-[:${R.sourcedFrom}]->(s:${L.source}) | {kind: s.kind, ref: s.ref}] AS sources`,
    );
    return rows
      .map((row) => ({
        id: String(row.id),
        title: String(row.title),
        goal: nullableString(row.goal),
        status: row.status === "closed" ? ("closed" as const) : ("open" as const),
        opened: Number(row.opened),
        closed: row.closed === null || row.closed === undefined ? null : Number(row.closed),
        continuedIn: strings(row.continuedIn).sort(compareCodeUnits),
        titleEvent: String(row.titleEvent),
        openedTitle: String(row.openedTitle ?? row.title),
        author: String(row.author),
        source: sourcesOf(row.sources)[0] ?? null,
      }))
      .sort((a, b) => compareCodeUnits(a.id, b.id));
  }

  /**
   * Every member the graph knows, by member id, sorted: members named by a
   * MemberAdded, and authors of any event. `name` is null for a member no
   * accepted MemberAdded has named.
   */
  async members(): Promise<MemberView[]> {
    const rows = await this.#store.run(`MATCH (m:${L.member}) RETURN m.key AS id, m.name AS name`);
    return rows
      .map((row) => ({ id: String(row.id), name: nullableString(row.name) }))
      .sort((a, b) => compareCodeUnits(a.id, b.id));
  }

  /** The project's template, or null if the creator has not chosen one. */
  async template(): Promise<TemplateChoiceView | null> {
    const rows = await this.#store.run(
      `MATCH (t:${L.templateChoice} {id: $id}) WHERE t.template IS NOT NULL ` +
        "RETURN t.template AS template, t.version AS version, t.at AS at",
      { id: TEMPLATE_CHOICE_ID },
    );
    const row = rows[0];
    return row === undefined
      ? null
      : { template: String(row.template), version: Number(row.version), at: Number(row.at) };
  }

  /**
   * The live claims at `now` (epoch milliseconds) on visible tasks, with the
   * agent that made each, sorted by task and then claim.
   */
  async liveClaims(now: number): Promise<(LiveClaim & { task: string; agent: string | null })[]> {
    const rows = await this.#store.run(
      `MATCH (t:${L.task})-[c:${R.claimedBy}]->(m:${L.member}) ` +
        `WHERE ${visibleNode("t")} AND ${liveClaim("c")} ` +
        "RETURN t.id AS task, c.id AS claim, m.key AS member, c.until AS until, c.agent AS agent",
      { now },
    );
    return rows
      .map((row) => ({
        task: String(row.task),
        claim: String(row.claim),
        member: String(row.member),
        until: Number(row.until),
        agent: nullableString(row.agent),
      }))
      .sort((a, b) => compareCodeUnits(a.task, b.task) || compareCodeUnits(a.claim, b.claim));
  }

  /** Every visible source item, sorted by ID. */
  async sourceItems(): Promise<SourceItemView[]> {
    const rows = await this.#sourceItemRows("", {});
    return rows.sort((a, b) => compareCodeUnits(a.id, b.id));
  }

  /**
   * One visible source item, by its entity ID, or null when it isn't here
   * or is retracted. It reads through the SourceItem id index, so an item
   * panel or a citation check doesn't read every item.
   */
  async sourceItem(id: string): Promise<SourceItemView | null> {
    return (await this.#sourceItemRows("{id: $id}", { id }))[0] ?? null;
  }

  /**
   * The visible source items whose winning version was written by `at`
   * (epoch milliseconds) and whose title or excerpt holds any of `words`
   * (lowercase), sorted by ID. The match runs in the store, so `recall`
   * reads only the items it may return.
   */
  async sourceItemsMatching(words: readonly string[], at: number): Promise<SourceItemView[]> {
    const rows = await this.#sourceItemRows(
      "",
      { words: [...words], at },
      "AND n.at <= $at AND any(w IN $words WHERE toLower(n.title) CONTAINS w " +
        "OR toLower(coalesce(n.excerpt, '')) CONTAINS w)",
    );
    return rows.sort((a, b) => compareCodeUnits(a.id, b.id));
  }

  async #sourceItemRows(match: string, params: GraphParams, where = ""): Promise<SourceItemView[]> {
    const rows = await this.#store.run(
      `MATCH (n:${L.sourceItem} ${match}) WHERE ${visibleNode("n")} ${where} ` +
        "RETURN n.id AS id, n.system AS system, n.externalId AS externalId, n.type AS type, " +
        "n.url AS url, n.title AS title, n.status AS status, n.state AS state, " +
        "n.updatedAt AS updatedAt, n.excerpt AS excerpt, n.fields AS fields, " +
        "n.parentExternalId AS parentExternalId, n.author AS author, n.via AS via, n.at AS at, " +
        "n.versionEvent AS versionEvent, " +
        `[(n)-[:${R.in}]->(p:${L.sourceItem}) WHERE ${visibleNode("p")} | p.id] AS parents, ` +
        `[(n)-[:${R.refersTo}]->(o:${L.sourceItem}) WHERE ${visibleNode("o")} | o.id] AS links, ` +
        `[(o:${L.sourceItem})-[:${R.refersTo}]->(n) WHERE ${visibleNode("o")} | o.id] AS referredBy, ` +
        `[(d:${L.decision})-[:${R.basedOn}]->(n) WHERE ${visibleNode("d")} | d.id] AS decisions, ` +
        `[(f:${L.fact})-[:${R.cites}]->(n) WHERE ${visibleNode("f")} | f.id] AS facts`,
      params,
    );
    return rows.map((row) => ({
      id: String(row.id),
      system: String(row.system) as SourceSystem,
      externalId: String(row.externalId),
      type: String(row.type) as SourceItemType,
      url: nullableString(row.url),
      title: String(row.title),
      status: String(row.status) as SourceItemStatus,
      state: nullableString(row.state),
      updatedAt: String(row.updatedAt),
      excerpt: nullableString(row.excerpt),
      fields: parseFields(row.fields),
      parent: nullableString(strings(row.parents)[0]),
      parentExternalId: nullableString(row.parentExternalId),
      links: strings(row.links).sort(compareCodeUnits),
      referredBy: strings(row.referredBy).sort(compareCodeUnits),
      decisions: strings(row.decisions).sort(compareCodeUnits),
      facts: strings(row.facts).sort(compareCodeUnits),
      author: String(row.author),
      via: row.via === "browser" ? ("browser" as const) : ("daemon" as const),
      at: Number(row.at),
      versionEvent: String(row.versionEvent),
    }));
  }

  /**
   * Every proposed update that counts, sorted by clock, then ID. A
   * proposal refused because one with the same change was open, because
   * MAX_OPEN_UPDATE_PROPOSALS were open, or because its target is not the
   * item it names, is left out, and so are decisions and sends of it.
   */
  async updateProposals(): Promise<UpdateProposalView[]> {
    return this.#proposalRows("", {});
  }

  /** One proposed update that counts, by its event ID, or null. */
  async updateProposal(id: string): Promise<UpdateProposalView | null> {
    return (await this.#proposalRows("{id: $id}", { id }))[0] ?? null;
  }

  /**
   * The current version of each shared skill (LLD-13), sorted by name: the
   * latest version of the name by clock, unless a removal hides it, and
   * only the first MAX_SHARED_SKILLS names.
   */
  async sharedSkills(): Promise<SharedSkillView[]> {
    const rows = await this.#store.run(
      `MATCH (s:${L.skill}) WHERE s.current = true ` +
        "RETURN s.id AS id, s.name AS name, s.description AS description, s.body AS body, " +
        "s.author AS author, s.at AS at, s.hlc AS hlc, s.replaces AS replaces",
    );
    return rows
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        description: String(row.description),
        body: String(row.body),
        author: String(row.author),
        at: Number(row.at),
        hlc: String(row.hlc),
        replaces: nullableString(row.replaces),
      }))
      .sort((a, b) => compareCodeUnits(a.name, b.name));
  }

  /**
   * The current version of each shared MCP server (LLD-13), sorted by name,
   * by the same rules as `sharedSkills`, with MAX_SHARED_MCP_SERVERS names.
   */
  async sharedMcpServers(): Promise<SharedMcpServerView[]> {
    const rows = await this.#store.run(
      `MATCH (s:${L.mcpServer}) WHERE s.current = true ` +
        "RETURN s.id AS id, s.name AS name, s.description AS description, " +
        "s.transport AS transport, s.env AS env, s.author AS author, s.at AS at, s.hlc AS hlc, " +
        "s.replaces AS replaces",
    );
    return rows
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        description: String(row.description),
        transport: JSON.parse(String(row.transport)) as McpTransport,
        env: strings(row.env),
        author: String(row.author),
        at: Number(row.at),
        hlc: String(row.hlc),
        replaces: nullableString(row.replaces),
      }))
      .sort((a, b) => compareCodeUnits(a.name, b.name));
  }

  async #proposalRows(match: string, params: GraphParams): Promise<UpdateProposalView[]> {
    const rows = await this.#store.run(
      `MATCH (p:${L.updateProposal} ${match}) WHERE p.author IS NOT NULL AND p.refused IS NULL ` +
        "RETURN p.id AS id, p.target AS target, p.system AS system, p.externalId AS externalId, " +
        "p.baseUpdatedAt AS baseUpdatedAt, p.baseState AS baseState, p.change AS change, " +
        "p.reason AS reason, " +
        "p.author AS author, p.agent AS agent, p.at AS at, p.hlc AS hlc, p.state AS state, " +
        "p.decision AS decision, p.decidedBy AS decidedBy, p.decidedAt AS decidedAt, " +
        "p.detail AS detail, p.sentBy AS sentBy, p.sentAt AS sentAt, " +
        `[(p)-[:${R.because}]->(n) WHERE ${visibleNode("n")} | n.id] AS because`,
      params,
    );
    return rows
      .map((row) => ({
        id: String(row.id),
        target: String(row.target),
        system: String(row.system) as WebSourceSystem,
        externalId: String(row.externalId),
        baseUpdatedAt: String(row.baseUpdatedAt),
        baseState: nullableString(row.baseState),
        change: JSON.parse(String(row.change)) as UpdateChange[],
        because: strings(row.because).sort(compareCodeUnits),
        reason: String(row.reason),
        author: String(row.author),
        agent: nullableString(row.agent),
        at: Number(row.at),
        hlc: String(row.hlc),
        state: String(row.state ?? "proposed") as UpdateProposalState,
        decision: nullableString(row.decision) as UpdateDecision | null,
        decidedBy: nullableString(row.decidedBy),
        decidedAt:
          row.decidedAt === null || row.decidedAt === undefined ? null : Number(row.decidedAt),
        detail: nullableString(row.detail),
        sentBy: nullableString(row.sentBy),
        sentAt: row.sentAt === null || row.sentAt === undefined ? null : Number(row.sentAt),
      }))
      .sort((a, b) => compareHlc(a.hlc, b.hlc) || compareCodeUnits(a.id, b.id));
  }

  /** The entity ID of the item `externalId` in `system`, in this project (`sourceEntityId`). */
  sourceItemId(system: SourceSystem, externalId: string): Promise<string> {
    return sourceEntityId(this.#project, system, externalId);
  }

  /**
   * What the project has of one item, for a connector's `needsWrite`: null
   * when no version of it is here, `retracted` when a retraction hid it.
   */
  async projectedSourceItem(
    system: SourceSystem,
    externalId: string,
  ): Promise<ProjectedSourceItem | null> {
    const id = await this.sourceItemId(system, externalId);
    const rows = await this.#store.run(
      `MATCH (n:${L.sourceItem} {id: $id}) WHERE n.retracted = true OR n.versionEvent IS NOT NULL ` +
        "RETURN n.retracted AS retracted, n.updatedAt AS updatedAt, n.contentHash AS contentHash, " +
        "n.fields AS fields",
      { id },
    );
    const row = rows[0];
    if (row === undefined) {
      return null;
    }
    return row.retracted === true
      ? { retracted: true }
      : {
          retracted: false,
          updatedAt: String(row.updatedAt),
          contentHash: String(row.contentHash),
          fields: parseFields(row.fields),
        };
  }

  /**
   * Whether a connector must skip the item `externalId` in `system`: a
   * Retracted names it, so an item shared by mistake never comes back. Any
   * retraction counts here, even one that has not taken effect, because
   * skipping only writes less.
   */
  async skipsExternalId(system: SourceSystem, externalId: string): Promise<boolean> {
    const id = await this.sourceItemId(system, externalId);
    const rows = await this.#store.run(
      `MATCH (r:${L.retraction}) WHERE r.target = $id AND r.targetKind = $kind RETURN count(r) AS n`,
      { id, kind: SOURCE_ITEM_KIND },
    );
    return Number(rows[0]?.n ?? 0) > 0;
  }

  /**
   * The IDs that a Retracted event targets, sorted. A retraction by someone
   * who may not make it has no effect, so this only says why an ID is not
   * visible, and that its content must not be written again.
   */
  async retractedTargets(): Promise<string[]> {
    const rows = await this.#store.run(
      `MATCH (r:${L.retraction}) WHERE r.target IS NOT NULL RETURN DISTINCT r.target AS target`,
    );
    return rows.map((row) => String(row.target)).sort(compareCodeUnits);
  }

  /**
   * The renames that count, by event ID: not retracted, by the item's author
   * or the project's creator (the rule `placeTitle` applies), of an item
   * that is visible. "current" marks the one that set the item's title.
   * Any other rename is absent. Only `ids`, when given.
   */
  async renames(ids?: readonly string[]): Promise<Map<string, "current" | "counted">> {
    const found = new Map<string, "current" | "counted">();
    for (const label of [L.workItem, L.task]) {
      // Two texts, not `$ids IS NULL OR ...`, so the planner may use the
      // TitleClaim.id index when asked by ID.
      const rows = await this.#store.run(
        `MATCH (c:${L.titleClaim}) WHERE ${ids === undefined ? "" : "c.id IN $ids AND "}` +
          "c.rename = true AND c.label = $label AND c.retracted IS NULL " +
          `MATCH (n:${label}) WHERE n.id = c.node AND ${visibleNode("n")} ` +
          "AND (c.author = n.author OR c.author = $creator) " +
          "RETURN c.id AS id, n.titleEvent = c.id AS current",
        { label, ids: ids === undefined ? null : [...ids], creator: this.#creator },
      );
      for (const row of rows) {
        found.set(String(row.id), row.current === true ? "current" : "counted");
      }
    }
    return found;
  }

  /**
   * The retractions that name `target`, with the kind each names and its
   * author, whether or not the target is in the graph. Sync's intake asks
   * this when the target arrives (`EventSink.retractionsOf`).
   */
  async retractionsOf(target: string): Promise<{ kind: string; author: string }[]> {
    const rows = await this.#store.run(
      `MATCH (r:${L.retraction}) WHERE r.target = $target AND r.author IS NOT NULL ` +
        "RETURN r.targetKind AS kind, r.author AS author",
      { target },
    );
    return rows.map((row) => ({ kind: String(row.kind), author: String(row.author) }));
  }

  async #prepare(input: unknown): Promise<Prepared | { id: string | null; reason: string }> {
    let read: ReadEvent;
    try {
      read = readEvent(input);
    } catch (error) {
      return { id: null, reason: (error as Error).message };
    }
    const id = await eventId(read.event);
    if (read.event.project !== this.#project) {
      return { id, reason: "the event belongs to another project" };
    }
    return { id, read, hlc: read.event.hlc, sig: read.event.sig };
  }

  async #applyOne(run: GraphRun, prepared: Prepared): Promise<EventOutcome> {
    const { id, read } = prepared;
    const seen = await run(`MATCH (e:${L.event} {id: $id}) RETURN count(e) AS n`, { id });
    if (Number(seen[0]?.n ?? 0) > 0) {
      await keepSmallestSig(run, id, prepared.sig);
      return { status: "duplicate", id };
    }
    if (read.known) {
      await project(run, read.event, this.#base(read.event, id));
    }
    await run(`CREATE (:${L.event} {id: $id, v: $v, kind: $kind, hlc: $hlc, json: $json})`, {
      id,
      v: read.event.v,
      kind: read.event.kind,
      hlc: read.event.hlc,
      json: eventIdText(read.event),
    });
    await keepSmallestSig(run, id, prepared.sig);
    return read.known ? { status: "applied", id } : { status: "skipped", id, reason: read.reason };
  }

  #base(event: Event, id: string): Base {
    return {
      id,
      hlc: event.hlc,
      at: parseHlc(event.hlc).ms,
      author: event.author,
      agent: event.agent ?? null,
      creator: this.#creator,
    };
  }
}

// True when no visible decision supersedes the decision `alias`.
const NOT_SUPERSEDED = (alias: string) =>
  `NOT EXISTS { MATCH (${alias})<-[:${R.supersedes}]-(newest:${L.decision}) WHERE ${visibleNode("newest")} }`;

function isRetractionOrRelease(event: Event): boolean {
  return event.kind === "Retracted" || event.kind === "Released";
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function sourcesOf(value: unknown): SourceView[] {
  return (Array.isArray(value) ? (value as { kind: unknown; ref: unknown }[]) : [])
    .map((source) => ({ kind: String(source.kind), ref: String(source.ref) }))
    .sort((a, b) => compareCodeUnits(a.kind, b.kind) || compareCodeUnits(a.ref, b.ref));
}

// The rest of the first name in `names` that starts with `prefix`, or null.
function withPrefix(names: readonly string[], prefix: string): string | null {
  const found = names.find((name) => name.startsWith(prefix));
  return found === undefined ? null : found.slice(prefix.length);
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

// A source item's fields, which the graph keeps as canonical JSON text.
function parseFields(value: unknown): Record<string, string> {
  if (typeof value !== "string") {
    return {};
  }
  const parsed = JSON.parse(value) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(parsed).map(([name, item]) => [name, String(item)]));
}

function sortedLabels(labels: unknown): string[] {
  return strings(labels).sort(compareCodeUnits);
}

function identity(labels: unknown, properties: unknown): Record<string, unknown> {
  const sorted = sortedLabels(labels);
  const record = properties as Record<string, unknown>;
  const keys = IDENTITY_PROPERTIES[sorted[0] ?? ""] ?? DEFAULT_IDENTITY;
  const key: Record<string, unknown> = {};
  for (const name of keys) {
    key[name] = record[name];
  }
  return { labels: sorted, key };
}

function sortCanonical<T>(items: T[]): T[] {
  return items
    .map((item) => ({ item, text: canonicalJson(item) }))
    .sort((a, b) => compareCodeUnits(a.text, b.text))
    .map(({ item }) => item);
}

// Whether signature `a` should replace `b`: any signature beats none.
function isSmallerSig(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && (b === undefined || a < b);
}

// Keeps the smallest signature among the copies of one event, so the stored
// value does not depend on which copy arrived first.
async function keepSmallestSig(run: GraphRun, id: string, sig: string | undefined): Promise<void> {
  if (sig === undefined) {
    return;
  }
  await run(`MATCH (e:${L.event} {id: $id}) WHERE e.sig IS NULL OR $sig < e.sig SET e.sig = $sig`, {
    id,
    sig,
  });
}

// Writes the graph effects of one event. Every statement is safe to repeat.
async function project(run: GraphRun, event: Event, base: Base): Promise<void> {
  switch (event.kind) {
    case "MemberAdded":
      return memberAdded(run, event, base);
    case "DeviceAdded":
      return deviceAdded(run, event.project, event.body.member, event.body.device, base);
    case "DeviceRemoved":
      return deviceRemoved(run, event, base);
    case "KeyRotated":
      return keyRotated(run, event, base);
    case "FactAdded":
      return factAdded(run, event, base);
    case "DecisionMade":
      return decisionMade(run, event, base);
    case "WorkItemOpened":
      return workItemOpened(run, event, base);
    case "WorkItemClosed":
      return workItemClosed(run, event, base);
    case "TaskCreated":
      return taskCreated(run, event, base);
    case "TaskStatusChanged":
      return setTaskStatus(run, base, event.body.task, event.body.status, event.body.note ?? null);
    case "Claimed":
      return claimed(run, event, base);
    case "Released":
      return released(run, event, base);
    case "HandedOff":
      return handedOff(run, event, base);
    case "Retracted":
      return retracted(run, event, base);
    case "WorkItemRenamed":
      return renamed(run, L.workItem, event.body.workItem, event.body.title, base);
    case "TaskRenamed":
      return renamed(run, L.task, event.body.task, event.body.title, base);
    case "TemplateChosen":
      return templateChosen(run, event, base);
    case "SourceItemSeen":
      return sourceItemSeen(run, event, base);
    case "UpdateProposed":
      return updateProposed(run, event, base);
    case "UpdateDecided":
      return updateDecided(run, event, base);
    case "UpdateSent":
      return updateSent(run, event, base);
    case "SkillShared":
      return skillShared(run, event, base);
    case "McpServerShared":
      return mcpServerShared(run, event, base);
    case "SetupRemoved":
      return setupRemoved(run, event, base);
    case "DecisionReaffirmed":
      return decisionReaffirmed(run, event, base);
    default: {
      const unhandled: never = event;
      throw new Error(`no projection for event kind ${(unhandled as Event).kind}`);
    }
  }
}

const AUTHORED_BY = (alias: string) =>
  `WITH ${alias} MERGE (author:${L.member} {key: $author}) MERGE (${alias})-[:${R.by}]->(author)`;

// Applies a retraction that arrived before the node it targets.
async function applyEarlierRetraction(
  run: GraphRun,
  kind: keyof typeof RETRACTABLE_NODE_LABELS,
  base: Base,
): Promise<void> {
  const label = RETRACTABLE_NODE_LABELS[kind];
  await run(
    `MATCH (n:${label} {id: $id}) WHERE ${RETRACTION_EXISTS("n", kind, "n.author")} ` +
      `SET n.retracted = true${purgeClause("n", label)}`,
    { id: base.id, creator: base.creator },
  );
}

function purgeClause(alias: string, label: string): string {
  const properties = PURGED_PROPERTIES[label] ?? [];
  return properties.length === 0
    ? ""
    : ` REMOVE ${properties.map((property) => `${alias}.${property}`).join(", ")}`;
}

// Keeps the value written by the earliest clock, with ties broken by event ID.
const EARLIEST_WINS = (alias: string, prefix: string) =>
  `${alias}.${prefix}Hlc IS NULL OR $hlc < ${alias}.${prefix}Hlc OR ` +
  `($hlc = ${alias}.${prefix}Hlc AND $id < ${alias}.${prefix}Event)`;

// A claim counts unless an invite it spent was spent by a lower event ID: of
// several MemberAdded events one invite key signed, only the lowest counts
// (LLD-04), whatever order peers saw them in.
const CLAIM_COUNTS = (alias: string) =>
  `(${alias}.invite IS NULL OR NOT EXISTS { MATCH (other:${L.inviteSpend}) ` +
  `WHERE other.invite = ${alias}.invite AND other.id < ${alias}.id })`;

async function memberAdded(run: GraphRun, event: EventOf<"MemberAdded">, base: Base) {
  const { member, name, device, invite } = event.body;
  // Only the member, or the project creator, may name a member. A name from
  // anyone else is stored as history and has no effect. The check is here,
  // not in apply, so a rebuild (which may project events stored by older
  // code) applies the same rule, and every peer stores the same events.
  await run(`MERGE (:${L.member} {key: $member})`, { member });
  const self = base.author === member;
  if (invite !== undefined && self) {
    await run(`MERGE (s:${L.inviteSpend} {id: $id}) SET s.invite = $invite`, {
      id: base.id,
      invite,
    });
  }
  if (self || base.author === base.creator) {
    await run(
      `MERGE (c:${L.nameClaim} {id: $id}) ` +
        "SET c.member = $member, c.name = $name, c.hlc = $hlc, c.invite = $invite",
      { id: base.id, member, name, hlc: base.hlc, invite: self ? (invite ?? null) : null },
    );
  }
  if (device !== undefined) {
    await recordDeviceClaim(
      run,
      event.project,
      member,
      device,
      base,
      self ? (invite ?? null) : null,
    );
  }
  // What this event can change: its own member and device, or, for an
  // invite spend, every member and device that spends the same invite.
  const members = new Set([member]);
  const devices = new Set(device === undefined ? [] : [device.sign]);
  if (invite !== undefined && self) {
    for (const row of await run(
      `MATCH (c:${L.nameClaim}) WHERE c.invite = $invite RETURN DISTINCT c.member AS member`,
      { invite },
    )) {
      members.add(String(row.member));
    }
    for (const row of await run(
      `MATCH (c:${L.deviceClaim}) WHERE c.invite = $invite RETURN DISTINCT c.device AS device`,
      { invite },
    )) {
      devices.add(String(row.device));
    }
  }
  for (const key of members) {
    await placeMemberName(run, key);
  }
  for (const key of devices) {
    await placeDevice(run, key);
  }
  await placeRemovals(run);
}

// A member's name is the counting name claim with the latest clock, ties
// broken by event ID. Recomputed from every claim, so it does not depend on
// event order.
async function placeMemberName(run: GraphRun, member: string): Promise<void> {
  const rows = await run(
    `MATCH (c:${L.nameClaim} {member: $member}) WHERE ${CLAIM_COUNTS("c")} ` +
      "RETURN c.id AS id, c.hlc AS hlc, c.name AS name",
    { member },
  );
  const best = rows
    .map((row) => ({ id: String(row.id), hlc: String(row.hlc), name: String(row.name) }))
    .sort(compareEventOrder)
    .at(-1);
  await run(
    best === undefined
      ? `MATCH (m:${L.member} {key: $member}) REMOVE m.name, m.nameHlc, m.nameEvent`
      : `MATCH (m:${L.member} {key: $member}) SET m.name = $name, m.nameHlc = $hlc, m.nameEvent = $id`,
    best === undefined ? { member } : { member, name: best.name, hlc: best.hlc, id: best.id },
  );
}

// Records which member a device belongs to. Only the member's own event
// counts, and only with the device's proof that it holds the signing key, so
// no one can claim another member's device. Which device may sign is still
// decided by crypto's MembershipLog.
async function recordDeviceClaim(
  run: GraphRun,
  project: string,
  member: string,
  device: { sign: string; box: string; proof: string },
  base: Base,
  invite: string | null,
): Promise<void> {
  if (base.author !== member || !(await verifyDeviceProof(project, member, device))) {
    return;
  }
  await run(
    `MERGE (c:${L.deviceClaim} {id: $id}) ` +
      "SET c.device = $sign, c.member = $member, c.box = $box, c.hlc = $hlc, c.invite = $invite",
    { id: base.id, sign: device.sign, member, box: device.box, hlc: base.hlc, invite },
  );
}

// If one key is claimed twice (only its holder can), the earliest counting
// claim wins, so the result does not depend on event order. `Device.member`
// and `Device.box` come from that claim; a device no claim counts for has no
// node.
async function placeDevice(run: GraphRun, sign: string): Promise<void> {
  const rows = await run(
    `MATCH (c:${L.deviceClaim} {device: $sign}) WHERE ${CLAIM_COUNTS("c")} ` +
      "RETURN c.id AS id, c.hlc AS hlc, c.member AS member, c.box AS box",
    { sign },
  );
  const first = rows
    .map((row) => ({
      id: String(row.id),
      hlc: String(row.hlc),
      member: String(row.member),
      box: String(row.box),
    }))
    .sort(compareEventOrder)[0];
  if (first === undefined) {
    await run(`MATCH (d:${L.device} {key: $sign}) DETACH DELETE d`, { sign });
    return;
  }
  await run(
    `MERGE (d:${L.device} {key: $sign}) ` +
      "SET d.member = $member, d.box = $box, d.claimHlc = $hlc, d.claimEvent = $id",
    { sign, member: first.member, box: first.box, hlc: first.hlc, id: first.id },
  );
}

async function deviceAdded(
  run: GraphRun,
  project: string,
  member: string,
  device: { sign: string; box: string; proof: string },
  base: Base,
) {
  await recordDeviceClaim(run, project, member, device, base, null);
  await placeDevice(run, device.sign);
  await placeRemovals(run);
}

// Records a removal claim. Which claims count is recomputed by
// `placeRemovals` whenever membership changes, because whether the author
// was an admin can depend on a KeyRotated or a device claim that arrives
// later.
async function deviceRemoved(run: GraphRun, event: EventOf<"DeviceRemoved">, base: Base) {
  await run(
    `MERGE (c:${L.removalClaim} {id: $id}) ` +
      "SET c.member = $member, c.device = $device, c.fromEpoch = $fromEpoch, c.author = $author",
    {
      id: base.id,
      member: event.body.member,
      device: event.body.device,
      fromEpoch: event.body.fromEpoch,
      author: base.author,
    },
  );
  await placeRemovals(run);
}

/**
 * One `DeviceRemoval {member, device, fromEpoch}` per (member, device) pair
 * that a counting claim removes, with the earliest epoch. A claim counts
 * when its author is the member, or an admin of the manifest for
 * `fromEpoch`, as LLD-05's MembershipLog requires.
 *
 * The Projector reads an epoch's admins from the KeyRotated events of that
 * epoch: a member is an admin when a device the graph gives them is in the
 * `admins` of every KeyRotated manifest claimed for the epoch. `fromEpoch`
 * is at least 1, so the genesis manifest (epoch 0, which is no event) never
 * decides. What the Projector cannot check, because it sees events and not
 * their envelopes: which device signed the removal, and that it was sealed
 * in `fromEpoch`. The MembershipLog checks those before a removal stops a
 * device from signing; the graph only records which claims an author was
 * allowed to make.
 *
 * A removal counts only where its member is the device's member, so naming
 * another member's device has no effect: read it as `MATCH (d:Device),
 * (r:DeviceRemoval) WHERE r.device = d.key AND r.member = d.member`.
 */
async function placeRemovals(run: GraphRun): Promise<void> {
  const claims = await run(
    `MATCH (c:${L.removalClaim}) ` +
      "RETURN c.member AS member, c.device AS device, c.fromEpoch AS fromEpoch, c.author AS author",
  );
  const placed = await run(`MATCH (r:${L.deviceRemoval}) RETURN r.id AS id`);
  if (claims.length === 0 && placed.length === 0) {
    return;
  }
  const epochs = await run(`MATCH (k:${L.keyEpoch}) RETURN k.epoch AS epoch, k.admins AS admins`);
  const devices = await run(
    `MATCH (d:${L.device}) WHERE d.member IS NOT NULL RETURN d.key AS key, d.member AS member`,
  );
  const memberOf = new Map(devices.map((row) => [String(row.key), String(row.member)]));
  const adminSets = new Map<number, Set<string>[]>();
  for (const row of epochs) {
    const epoch = Number(row.epoch);
    const admins = Array.isArray(row.admins) ? row.admins.map(String) : [];
    adminSets.set(epoch, [...(adminSets.get(epoch) ?? []), new Set(admins)]);
  }
  const isAdmin = (member: string, epoch: number): boolean => {
    const sets = adminSets.get(epoch) ?? [];
    return (
      sets.length > 0 &&
      sets.every((admins) => [...admins].some((device) => memberOf.get(device) === member))
    );
  };
  const earliest = new Map<string, { member: string; device: string; fromEpoch: number }>();
  for (const row of claims) {
    const member = String(row.member);
    const device = String(row.device);
    const fromEpoch = Number(row.fromEpoch);
    const author = String(row.author);
    if (author !== member && !isAdmin(author, fromEpoch)) {
      continue;
    }
    const key = `${member}:${device}`;
    const known = earliest.get(key);
    if (known === undefined || fromEpoch < known.fromEpoch) {
      earliest.set(key, { member, device, fromEpoch });
    }
  }
  // Removal nodes are derived, like the claims' winners: rewrite them all.
  await run(`MATCH (r:${L.deviceRemoval}) DELETE r`);
  for (const [id, removal] of earliest) {
    await run(
      `CREATE (:${L.deviceRemoval} {id: $id, member: $member, device: $device, fromEpoch: $fromEpoch})`,
      { id, ...removal },
    );
  }
}

// One node per (key ID, epoch) a KeyRotated claims, with the rotation's
// signer and its manifest's admins. The Projector does not verify rotations;
// crypto's MembershipLog decides which one counts. The earliest claim sets
// the author, time, signer, and admins, so the result does not depend on
// event order.
async function keyRotated(run: GraphRun, event: EventOf<"KeyRotated">, base: Base) {
  const signer = event.body.rotation.signer;
  const admins = event.body.manifest.admins;
  await run(
    `MERGE (k:${L.keyEpoch} {id: $keyEpochId}) WITH k ` +
      `WHERE ${EARLIEST_WINS("k", "claim")} ` +
      "SET k.keyId = $keyId, k.epoch = $epoch, k.at = $at, k.author = $author, " +
      "k.signer = $signer, k.admins = $admins, k.claimHlc = $hlc, k.claimEvent = $id",
    {
      ...base,
      keyEpochId: `${event.body.keyId}/${event.body.epoch}`,
      keyId: event.body.keyId,
      epoch: event.body.epoch,
      signer: typeof signer === "string" ? signer : null,
      admins: Array.isArray(admins)
        ? admins.filter((admin): admin is string => typeof admin === "string")
        : [],
    },
  );
  await placeRemovals(run);
}

// Links a node to its sources with SOURCED_FROM.
async function linkSources(
  run: GraphRun,
  label: string,
  id: string,
  sources: readonly { kind: string; ref: string }[],
): Promise<void> {
  await run(
    `MATCH (n:${label} {id: $id}) UNWIND $sources AS s ` +
      // One key property, so the MERGE uses the Source.id index. A MERGE on
      // {kind, ref} scans every Source node, and apply time grew with the graph.
      `MERGE (source:${L.source} {id: s.kind + ':' + s.ref}) ` +
      "ON CREATE SET source.kind = s.kind, source.ref = s.ref " +
      `MERGE (n)-[:${R.sourcedFrom}]->(source)`,
    { id, sources: sources.map((source) => ({ kind: source.kind, ref: source.ref })) },
  );
}

// Keeps the title with the latest clock. A node's own open or create counts
// as its first title, so a rename that arrives first still wins.
async function setTitle(run: GraphRun, label: string, node: string, title: string, base: Base) {
  // The open or create is the node's first title claim; its ID is the node's.
  await run(
    `MERGE (c:${L.titleClaim} {id: $id}) ` +
      "SET c.node = $node, c.label = $label, c.title = $title, c.hlc = $hlc, " +
      "c.author = $author, c.rename = false",
    { id: base.id, node, label, title, hlc: base.hlc, author: base.author },
  );
  await placeTitle(run, label, node, base.creator);
}

// A rename counts when its author wrote the item or created the project,
// and it is not retracted. A retraction may have arrived first.
async function renamed(run: GraphRun, label: string, node: string, title: string, base: Base) {
  const kind = label === L.workItem ? "WorkItemRenamed" : "TaskRenamed";
  await run(`MERGE (:${label} {id: $node})`, { node });
  await run(
    `MERGE (c:${L.titleClaim} {id: $id}) ` +
      "SET c.node = $node, c.label = $label, c.title = $title, c.hlc = $hlc, " +
      "c.author = $author, c.rename = true, c.kind = $kind",
    { id: base.id, node, label, title, hlc: base.hlc, author: base.author, kind },
  );
  await run(
    `MATCH (c:${L.titleClaim} {id: $id}) ` +
      `WHERE EXISTS { MATCH (r:${L.retraction}) WHERE r.target = c.id ` +
      "AND r.targetKind = c.kind AND (r.author = c.author OR r.author = $creator) } " +
      // A retraction purges the text, as it does for facts and decisions.
      `SET c.retracted = true${purgeClause("c", L.titleClaim)}`,
    { id: base.id, creator: base.creator },
  );
  await placeTitle(run, label, node, base.creator);
}

// A node's title is its counting title claim with the latest clock, ties
// broken by event ID. Recomputed from every claim, so it does not depend on
// the order events arrive in.
async function placeTitle(run: GraphRun, label: string, node: string, creator: string) {
  const owners = await run(`MATCH (n:${label} {id: $node}) RETURN n.author AS author`, { node });
  const owner = nullableString(owners[0]?.author);
  const claims = await run(
    `MATCH (c:${L.titleClaim} {node: $node}) WHERE c.label = $label AND c.retracted IS NULL ` +
      "RETURN c.id AS id, c.hlc AS hlc, c.title AS title, c.author AS author, c.rename AS rename",
    { node, label },
  );
  const best = claims
    .map((row) => ({
      id: String(row.id),
      hlc: String(row.hlc),
      title: String(row.title),
      author: String(row.author),
      rename: row.rename === true,
    }))
    .filter((claim) => !claim.rename || claim.author === owner || claim.author === creator)
    .sort(compareEventOrder)
    .at(-1);
  await run(
    best === undefined
      ? `MATCH (n:${label} {id: $node}) REMOVE n.title, n.titleHlc, n.titleEvent`
      : `MATCH (n:${label} {id: $node}) SET n.title = $title, n.titleHlc = $hlc, n.titleEvent = $id`,
    best === undefined ? { node } : { node, title: best.title, hlc: best.hlc, id: best.id },
  );
}

// Only the project creator chooses the template, and the latest choice wins.
async function templateChosen(run: GraphRun, event: EventOf<"TemplateChosen">, base: Base) {
  await run(
    `MERGE (t:${L.templateChoice} {id: $choice}) WITH t ` +
      `WHERE $author = $creator AND (${LATEST_WINS("t", "choice")}) ` +
      "SET t.template = $template, t.version = $version, t.at = $at, " +
      "t.choiceHlc = $hlc, t.choiceEvent = $id",
    {
      ...base,
      choice: TEMPLATE_CHOICE_ID,
      template: event.body.template,
      version: event.body.version,
    },
  );
}

async function factAdded(run: GraphRun, event: EventOf<"FactAdded">, base: Base) {
  const { body } = event;
  await run(
    `MERGE (f:${L.fact} {id: $id}) SET f.text = $text, f.at = $at, f.hlc = $hlc, f.author = $author, ` +
      "f.agent = $agent, f.scope = $scope, f.estimate = $estimate " +
      AUTHORED_BY("f"),
    {
      ...base,
      text: body.text,
      scope: body.scope ?? DEFAULT_FACT_SCOPE,
      estimate: body.estimate ?? false,
    },
  );
  await linkSources(run, L.fact, base.id, body.sources);
  // A source whose ref is a source reference, such as github:owner/repo#12,
  // cites that item, imported yet or not.
  const cited = await citedSourceItems(event.project, body.sources);
  if (cited.length > 0) {
    await run(
      `MATCH (f:${L.fact} {id: $id}) UNWIND $items AS item ` +
        `MERGE (s:${L.sourceItem} {id: item}) MERGE (f)-[:${R.cites}]->(s)`,
      { id: base.id, items: cited },
    );
    await adoptFactStubs(run, cited);
  }
  if (body.workItem !== undefined) {
    await run(
      `MATCH (f:${L.fact} {id: $id}) SET f.section = $section ` +
        `WITH f MERGE (w:${L.workItem} {id: $workItem}) MERGE (f)-[:${R.partOf}]->(w)`,
      { id: base.id, workItem: body.workItem, section: body.section ?? null },
    );
  }
  if (body.about !== undefined) {
    await run(
      `MATCH (f:${L.fact} {id: $id}) UNWIND $names AS name ` +
        `MERGE (e:${L.entity} {name: name}) MERGE (f)-[:${R.about}]->(e)`,
      { id: base.id, names: body.about },
    );
  }
  if (body.task !== undefined) {
    await run(
      `MATCH (f:${L.fact} {id: $id}) MERGE (t:${L.task} {id: $task}) ` +
        `MERGE (f)-[:${R.learnedWhile}]->(t)`,
      { id: base.id, task: body.task },
    );
  }
  if (body.contradicts !== undefined) {
    await run(
      `MATCH (f:${L.fact} {id: $id}) UNWIND $others AS other ` +
        `MERGE (o:${L.fact} {id: other}) MERGE (f)-[:${R.contradicts}]->(o)`,
      { id: base.id, others: body.contradicts },
    );
  }
  await linkProposalReasons(run, L.fact, base.id);
  await applyEarlierRetraction(run, "FactAdded", base);
}

async function decisionMade(run: GraphRun, event: EventOf<"DecisionMade">, base: Base) {
  const { body } = event;
  await run(
    `MERGE (d:${L.decision} {id: $id}) ` +
      "SET d.choice = $choice, d.reason = $reason, d.at = $at, d.hlc = $hlc, d.author = $author, " +
      "d.agent = $agent " +
      AUTHORED_BY("d"),
    { ...base, choice: body.choice, reason: body.reason },
  );
  if (body.supersedes !== undefined) {
    await run(
      `MATCH (d:${L.decision} {id: $id}) UNWIND $old AS oldId ` +
        `MERGE (old:${L.decision} {id: oldId}) MERGE (d)-[:${R.supersedes}]->(old)`,
      { id: base.id, old: body.supersedes },
    );
  }
  if (body.basedOn !== undefined) {
    // An ID may name a source item (LLD-10): its ID is derived, so a node of
    // it may be here before its import is. An ID no SourceItem node has yet
    // is taken as a fact; `adoptFactStubs` moves the link if it turns out
    // to be a source item, so the graph does not depend on arrival order.
    const items = new Set(
      (
        await run(`MATCH (s:${L.sourceItem}) WHERE s.id IN $ids RETURN s.id AS id`, {
          ids: body.basedOn,
        })
      ).map((row) => String(row.id)),
    );
    await run(
      `MATCH (d:${L.decision} {id: $id}) UNWIND $facts AS fact ` +
        `MERGE (f:${L.fact} {id: fact}) MERGE (d)-[:${R.basedOn}]->(f)`,
      { id: base.id, facts: body.basedOn.filter((id) => !items.has(id)) },
    );
    await run(
      `MATCH (d:${L.decision} {id: $id}) UNWIND $items AS item ` +
        `MATCH (s:${L.sourceItem} {id: item}) MERGE (d)-[:${R.basedOn}]->(s)`,
      { id: base.id, items: [...items] },
    );
  }
  if (body.workItem !== undefined) {
    await run(
      `MATCH (d:${L.decision} {id: $id}) MERGE (w:${L.workItem} {id: $workItem}) ` +
        `MERGE (w)-[:${R.decided}]->(d)`,
      { id: base.id, workItem: body.workItem },
    );
  }
  if (body.source !== undefined) {
    await linkSources(run, L.decision, base.id, [body.source]);
  }
  await linkProposalReasons(run, L.decision, base.id);
  await applyEarlierRetraction(run, "DecisionMade", base);
}

async function workItemOpened(run: GraphRun, event: EventOf<"WorkItemOpened">, base: Base) {
  // A WorkItemClosed may already have been applied, so `open` never overwrites `closed`.
  await run(
    `MERGE (w:${L.workItem} {id: $id}) ` +
      "SET w.goal = $goal, w.opened = $at, w.author = $author, w.openedTitle = $title, " +
      "w.status = coalesce(w.status, 'open') " +
      AUTHORED_BY("w"),
    { ...base, goal: event.body.goal ?? null, title: event.body.title },
  );
  await setTitle(run, L.workItem, base.id, event.body.title, base);
  if (event.body.source !== undefined) {
    await linkSources(run, L.workItem, base.id, [event.body.source]);
  }
  await applyEarlierRetraction(run, "WorkItemOpened", base);
}

async function workItemClosed(run: GraphRun, event: EventOf<"WorkItemClosed">, base: Base) {
  const { body } = event;
  // If two members close the same work item, the earlier close time is kept.
  await run(
    `MERGE (w:${L.workItem} {id: $workItem}) ` +
      "SET w.status = 'closed', " +
      "w.closed = CASE WHEN w.closed IS NULL OR $at < w.closed THEN $at ELSE w.closed END",
    { ...base, workItem: body.workItem },
  );
  // Each move is a Move node, and CONTINUED_IN keeps where the work went.
  await run(
    `MATCH (w:${L.workItem} {id: $workItem}) UNWIND $moves AS move ` +
      `MERGE (next:${L.workItem} {id: move.to}) MERGE (w)-[:${R.continuedIn}]->(next) ` +
      `MERGE (m:${L.move} {id: $id + ':' + move.task}) ` +
      "SET m.task = move.task, m.from = $workItem, m.to = move.to, m.hlc = $hlc, m.event = $id",
    { id: base.id, hlc: base.hlc, workItem: body.workItem, moves: body.moves },
  );
  for (const move of body.moves) {
    await placeTask(run, move.task);
  }
}

// Puts a task's HAS link on the work item it is in now: the one it was
// created in, followed through every move out of that work item. If one work
// item was closed twice with different moves for the task, the move with the
// earliest clock (then event ID) counts. Recomputed from all the moves, so the
// order they arrived in does not matter.
async function placeTask(run: GraphRun, task: string): Promise<void> {
  const origins = await run(`MATCH (t:${L.task} {id: $task}) RETURN t.origin AS origin`, { task });
  const moves = await run(
    `MATCH (m:${L.move} {task: $task}) RETURN m.from AS from, m.to AS to, m.hlc AS hlc, m.event AS event`,
    { task },
  );
  const ordered = moves
    .map((row) => ({
      from: String(row.from),
      to: String(row.to),
      hlc: String(row.hlc),
      id: String(row.event),
    }))
    .sort(compareEventOrder);
  let current = nullableString(origins[0]?.origin);
  const visited = new Set<string>();
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    const from: string = current;
    current = ordered.find((move) => move.from === from)?.to ?? current;
    if (current === from) {
      break;
    }
  }
  await run(`MATCH (:${L.workItem})-[h:${R.has}]->(t:${L.task} {id: $task}) DELETE h`, { task });
  if (current !== null) {
    await run(
      `MATCH (t:${L.task} {id: $task}) MERGE (w:${L.workItem} {id: $workItem}) ` +
        `MERGE (w)-[:${R.has}]->(t)`,
      { task, workItem: current },
    );
  }
}

async function taskCreated(run: GraphRun, event: EventOf<"TaskCreated">, base: Base) {
  await run(
    `MERGE (t:${L.task} {id: $id}) SET t.at = $at, t.hlc = $hlc, t.author = $author, ` +
      "t.agent = $agent, t.origin = $origin " +
      AUTHORED_BY("t"),
    { ...base, origin: event.body.workItem ?? null },
  );
  await setTitle(run, L.task, base.id, event.body.title, base);
  if (event.body.source !== undefined) {
    await linkSources(run, L.task, base.id, [event.body.source]);
  }
  await placeTask(run, base.id);
  // Creation counts as the first status write, so a later change wins over it.
  await setTaskStatus(run, base, base.id, INITIAL_TASK_STATUS, null);
  await linkProposalReasons(run, L.task, base.id);
  await applyEarlierRetraction(run, "TaskCreated", base);
}

// Task status keeps the value of the latest clock, with ties broken by event
// ID. Taking a maximum gives the same answer in any order, so an event that
// arrives late never forces a replay.
async function setTaskStatus(
  run: GraphRun,
  base: Base,
  task: string,
  status: TaskStatus,
  note: string | null,
) {
  await run(
    `MERGE (t:${L.task} {id: $task}) WITH t WHERE ${LATEST_WINS("t", "status")} ` +
      "SET t.status = $status, t.statusNote = $note, t.statusHlc = $hlc, t.statusEvent = $id",
    { id: base.id, hlc: base.hlc, task, status, note },
  );
}

async function claimed(run: GraphRun, event: EventOf<"Claimed">, base: Base) {
  await run(
    `MERGE (t:${L.task} {id: $task}) MERGE (m:${L.member} {key: $author}) ` +
      `MERGE (t)-[c:${R.claimedBy} {id: $id}]->(m) SET c.until = $until, c.at = $at, c.agent = $agent`,
    { ...base, task: event.body.task, until: event.body.until },
  );
  // A release or retraction may have arrived first.
  await run(
    `MATCH (:${L.task})-[c:${R.claimedBy} {id: $id}]->(m:${L.member}) ` +
      `WHERE EXISTS { MATCH (r:${L.release}) WHERE r.claim = $id ` +
      "AND (r.author = m.key OR r.author = $creator) } SET c.released = true",
    { id: base.id, creator: base.creator },
  );
  await run(
    `MATCH (:${L.task})-[c:${R.claimedBy} {id: $id}]->(m:${L.member}) ` +
      `WHERE ${RETRACTION_EXISTS("c", "Claimed", "m.key")} SET c.retracted = true`,
    { id: base.id, creator: base.creator },
  );
}

async function released(run: GraphRun, event: EventOf<"Released">, base: Base) {
  // A Release node, so a release that arrives before its claim still counts.
  // Only the claim's member or the project creator can release it.
  await run(
    `MERGE (r:${L.release} {id: $id}) SET r.claim = $claim, r.at = $at, r.author = $author ` +
      AUTHORED_BY("r"),
    { ...base, claim: event.body.claim },
  );
  await run(
    `MATCH (:${L.task})-[c:${R.claimedBy} {id: $claim}]->(m:${L.member}) ` +
      "WHERE m.key = $author OR $author = $creator SET c.released = true",
    { claim: event.body.claim, author: base.author, creator: base.creator },
  );
}

async function handedOff(run: GraphRun, event: EventOf<"HandedOff">, base: Base) {
  const { body } = event;
  await run(
    `MERGE (h:${L.handoff} {id: $id}) ` +
      "SET h.done = $done, h.remaining = $remaining, h.at = $at, h.author = $author, h.agent = $agent " +
      `WITH h MERGE (t:${L.task} {id: $task}) MERGE (h)-[:${R.for}]->(t) ` +
      AUTHORED_BY("h"),
    { ...base, task: body.task, done: body.done, remaining: body.remaining },
  );
  if (body.to !== undefined) {
    await run(
      `MATCH (h:${L.handoff} {id: $id}) MERGE (m:${L.member} {key: $to}) ` +
        `MERGE (h)-[:${R.to}]->(m)`,
      { id: base.id, to: body.to },
    );
  }
  await applyEarlierRetraction(run, "HandedOff", base);
}

async function retracted(run: GraphRun, event: EventOf<"Retracted">, base: Base) {
  const { target, targetKind, reason } = event.body;
  // The Retraction node stays as history. It takes effect only when its
  // author wrote the target or created the project; that is checked here if
  // the target is already in the graph, and when the target arrives if not.
  await run(
    `MERGE (r:${L.retraction} {id: $id}) ` +
      "SET r.target = $target, r.targetKind = $targetKind, r.reason = $reason, r.at = $at, " +
      "r.author = $author " +
      AUTHORED_BY("r"),
    { ...base, target, targetKind, reason },
  );
  const params = { target, author: base.author, creator: base.creator };
  if (targetKind === "Claimed") {
    await run(
      `MATCH (:${L.task})-[c:${R.claimedBy} {id: $target}]->(m:${L.member}) ` +
        "WHERE m.key = $author OR $author = $creator SET c.retracted = true",
      params,
    );
    return;
  }
  if (targetKind === "WorkItemRenamed" || targetKind === "TaskRenamed") {
    // A rename's author, or the creator, takes it back; the title before it returns.
    const rows = await run(
      `MATCH (c:${L.titleClaim} {id: $target}) WHERE c.rename = true AND c.kind = $kind ` +
        "AND (c.author = $author OR $author = $creator) " +
        `SET c.retracted = true${purgeClause("c", L.titleClaim)} RETURN c.node AS node`,
      { ...params, kind: targetKind },
    );
    const node = rows[0]?.node;
    if (node !== undefined && node !== null) {
      await placeTitle(
        run,
        targetKind === "WorkItemRenamed" ? L.workItem : L.task,
        String(node),
        base.creator,
      );
    }
    return;
  }
  if (targetKind === SOURCE_ITEM_KIND) {
    await placeSourceRetraction(run, target, base.creator);
    return;
  }
  const label = RETRACTABLE_NODE_LABELS[targetKind];
  await run(
    `MATCH (n:${label} {id: $target}) WHERE n.author IS NOT NULL ` +
      "AND (n.author = $author OR $author = $creator) " +
      `SET n.retracted = true${purgeClause("n", label)}`,
    params,
  );
}

// The kind a source item's events and retractions name.
const SOURCE_ITEM_KIND = "SourceItemSeen" satisfies RetractableKind;

// What a source item node holds besides its ID and `retracted`. A retraction
// removes all of it, so the node is the same whether the retraction arrived
// before or after any version.
const SOURCE_ITEM_CONTENT = [
  "system",
  "externalId",
  "type",
  "url",
  "title",
  "status",
  "state",
  "updatedAt",
  "updatedAtMs",
  "excerpt",
  "fields",
  "parentExternalId",
  "via",
  "author",
  "at",
  "contentHash",
  "versionHlc",
  "versionEvent",
  "embedding",
  "embeddingFailed",
] as const;

// The entity IDs of the source items that `sources` cite by reference.
async function citedSourceItems(
  project: string,
  sources: readonly { ref: string }[],
): Promise<string[]> {
  const ids = new Set<string>();
  for (const source of sources) {
    const ref = parseSourceRef(source.ref);
    if (ref !== null) {
      ids.add(await sourceEntityId(project, ref.system, ref.externalId));
    }
  }
  return [...ids].sort(compareCodeUnits);
}

/** Version `a` of a source item beats version `b`: the later `updatedAt`, then the later clock, then the lower event ID. */
export function sourceVersionWins(
  a: { ms: number; hlc: string; id: string },
  b: { ms: number; hlc: string; id: string },
): boolean {
  if (a.ms !== b.ms) {
    return a.ms > b.ms;
  }
  const byClock = compareHlc(a.hlc, b.hlc);
  return byClock !== 0 ? byClock > 0 : compareCodeUnits(a.id, b.id) < 0;
}

// A decision's basedOn ID that had no SourceItem node yet was linked to a
// Fact stub. Once a SourceItem node of that ID exists, the link moves to it,
// and a stub with nothing else on it goes. Run wherever a SourceItem node
// may be created, so the result is the same in any order.
async function adoptFactStubs(run: GraphRun, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await run(
    `MATCH (d:${L.decision})-[r:${R.basedOn}]->(f:${L.fact}) WHERE f.id IN $ids AND f.author IS NULL ` +
      `MATCH (s:${L.sourceItem} {id: f.id}) MERGE (d)-[:${R.basedOn}]->(s) DELETE r`,
    { ids: [...ids] },
  );
  await run(
    `MATCH (f:${L.fact}) WHERE f.id IN $ids AND f.author IS NULL ` +
      `AND EXISTS { MATCH (s:${L.sourceItem}) WHERE s.id = f.id } ` +
      "AND NOT EXISTS { MATCH (f)--() } DELETE f",
    { ids: [...ids] },
  );
}

// Hides a source item and every version of it, when a retraction of it
// counts: by the project creator, or by a member who imported a version of
// it, once a version is here. Returns whether the item is retracted.
async function placeSourceRetraction(
  run: GraphRun,
  item: string,
  creator: string,
): Promise<boolean> {
  const rows = await run(
    `MATCH (r:${L.retraction}) WHERE r.target = $item AND r.targetKind = $kind ` +
      `AND EXISTS { MATCH (v:${L.sourceVersion}) WHERE v.item = $item } ` +
      `AND (r.author = $creator OR EXISTS { MATCH (v:${L.sourceVersion}) WHERE v.item = $item AND v.author = r.author }) ` +
      "RETURN count(r) AS n",
    { item, kind: SOURCE_ITEM_KIND, creator },
  );
  if (Number(rows[0]?.n ?? 0) === 0) {
    return false;
  }
  await run(
    `MATCH (n:${L.sourceItem} {id: $item}) SET n.retracted = true ` +
      `REMOVE ${SOURCE_ITEM_CONTENT.map((property) => `n.${property}`).join(", ")}`,
    { item },
  );
  await clearSourceEdges(run, item);
  await run(`MATCH (v:${L.sourceVersion}) WHERE v.item = $item SET v.retracted = true`, { item });
  return true;
}

// Removes the IN and REFERS_TO links out of a source item.
async function clearSourceEdges(run: GraphRun, item: string): Promise<void> {
  for (const type of [R.in, R.refersTo]) {
    await run(`MATCH (n:${L.sourceItem} {id: $item})-[r:${type}]->() DELETE r`, { item });
  }
}

// One version of a source item. Every version is kept as a SourceVersion
// (its event ID, item, and author); the item node holds the winner's
// content, its IN link to its parent, and its REFERS_TO links. Winning is a
// maximum, so the item is the same whatever order versions arrive in.
async function sourceItemSeen(run: GraphRun, event: EventOf<"SourceItemSeen">, base: Base) {
  const { body } = event;
  const item = await sourceEntityId(event.project, body.system, body.externalId);
  const updatedAtMs = Date.parse(body.updatedAt);
  await run(
    `MERGE (v:${L.sourceVersion} {id: $id}) ` +
      "SET v.item = $item, v.author = $author, v.hlc = $hlc, v.at = $at, v.updatedAtMs = $updatedAtMs",
    { ...base, item, updatedAtMs },
  );
  const parent =
    body.parent === undefined
      ? null
      : await sourceEntityId(event.project, body.system, body.parent);
  const links = new Set<string>();
  for (const link of body.links ?? []) {
    links.add(await sourceEntityId(event.project, body.system, link));
  }
  // Every version's parent and links get a node, winning or not, so which
  // nodes exist does not depend on which version arrived first.
  const nodes = [item, ...(parent === null ? [] : [parent]), ...links];
  await run(`UNWIND $nodes AS node MERGE (:${L.sourceItem} {id: node})`, { nodes });
  await adoptFactStubs(run, nodes);
  if (await placeSourceRetraction(run, item, base.creator)) {
    return;
  }
  const current = (
    await run(
      `MATCH (n:${L.sourceItem} {id: $item}) ` +
        "RETURN n.updatedAtMs AS ms, n.versionHlc AS hlc, n.versionEvent AS event",
      { item },
    )
  )[0];
  if (
    current?.event !== null &&
    current?.event !== undefined &&
    !sourceVersionWins(
      { ms: updatedAtMs, hlc: base.hlc, id: base.id },
      { ms: Number(current.ms), hlc: String(current.hlc), id: String(current.event) },
    )
  ) {
    return;
  }
  // A new winner is embedded again (LLD-10), so its old embedding goes.
  await run(
    `MATCH (n:${L.sourceItem} {id: $item}) ` +
      "SET n.system = $system, n.externalId = $externalId, n.type = $type, n.url = $url, " +
      "n.title = $title, n.status = $status, n.state = $state, n.updatedAt = $updatedAt, " +
      "n.updatedAtMs = $updatedAtMs, n.excerpt = $excerpt, n.fields = $fields, " +
      "n.parentExternalId = $parentExternalId, n.via = $via, n.author = $author, n.at = $at, " +
      "n.contentHash = $contentHash, n.versionHlc = $hlc, n.versionEvent = $id " +
      "REMOVE n.embedding, n.embeddingFailed",
    {
      ...base,
      item,
      system: body.system,
      externalId: body.externalId,
      type: body.type,
      url: body.url ?? null,
      title: body.title,
      status: body.status,
      state: body.state ?? null,
      updatedAt: body.updatedAt,
      updatedAtMs,
      excerpt: body.excerpt ?? null,
      fields: body.fields === undefined ? null : canonicalJson(body.fields),
      parentExternalId: body.parent ?? null,
      via: body.via,
      contentHash: await sourceContentHash(body),
    },
  );
  await clearSourceEdges(run, item);
  if (parent !== null) {
    await run(
      `MATCH (n:${L.sourceItem} {id: $item}) MATCH (p:${L.sourceItem} {id: $parent}) ` +
        `MERGE (n)-[:${R.in}]->(p)`,
      { item, parent },
    );
  }
  if (links.size > 0) {
    await run(
      `MATCH (n:${L.sourceItem} {id: $item}) UNWIND $links AS link ` +
        `MATCH (o:${L.sourceItem} {id: link}) MERGE (n)-[:${R.refersTo}]->(o)`,
      { item, links: [...links].sort(compareCodeUnits) },
    );
  }
}

// ---- Proposed updates (LLD-12) ----

// The labels a proposal's `because` may name.
const PROPOSAL_REASON_LABELS = [L.task, L.decision, L.fact] as const;

// A task, decision, or fact that arrives after a proposal naming it as its
// reason gets the proposal's BECAUSE link, so the links do not depend on
// arrival order.
async function linkProposalReasons(run: GraphRun, label: string, id: string): Promise<void> {
  await run(
    `MATCH (p:${L.updateProposal}) WHERE p.because IS NOT NULL AND p.valid = true ` +
      `AND $id IN p.because MATCH (n:${label} {id: $id}) MERGE (p)-[:${R.because}]->(n)`,
    { id },
  );
}

async function updateProposed(run: GraphRun, event: EventOf<"UpdateProposed">, base: Base) {
  const { body } = event;
  // The target must be the item it names, so a proposal cannot show one
  // item to the person and change another. A proposal that names another
  // makes no link and no source item node.
  const valid = (await sourceEntityId(event.project, body.system, body.externalId)) === body.target;
  const because = body.because ?? [];
  await run(
    `MERGE (p:${L.updateProposal} {id: $id}) ` +
      "SET p.target = $target, p.system = $system, p.externalId = $externalId, " +
      "p.baseUpdatedAt = $baseUpdatedAt, p.baseState = $baseState, p.change = $change, " +
      "p.changeKey = $changeKey, p.because = $because, p.reason = $reason, " +
      "p.author = $author, p.agent = $agent, p.at = $at, p.hlc = $hlc, p.valid = $valid " +
      AUTHORED_BY("p"),
    {
      ...base,
      target: body.target,
      system: body.system,
      externalId: body.externalId,
      baseUpdatedAt: body.baseUpdatedAt,
      baseState: body.baseState ?? null,
      change: canonicalJson(body.change),
      changeKey: updateChangeKey(body.target, body.change),
      // Null when empty, so a new task, decision, or fact skips it quickly.
      because: because.length === 0 ? null : because,
      reason: body.reason,
      valid,
    },
  );
  if (valid) {
    await run(
      `MATCH (p:${L.updateProposal} {id: $id}) MERGE (s:${L.sourceItem} {id: $target}) ` +
        `MERGE (p)-[:${R.for}]->(s)`,
      { id: base.id, target: body.target },
    );
    await adoptFactStubs(run, [body.target]);
    for (const label of PROPOSAL_REASON_LABELS) {
      await run(
        `MATCH (p:${L.updateProposal} {id: $id}) UNWIND $because AS reason ` +
          `MATCH (n:${label} {id: reason}) WHERE n.author IS NOT NULL MERGE (p)-[:${R.because}]->(n)`,
        { id: base.id, because },
      );
    }
  }
  await placeProposals(run);
}

async function updateDecided(run: GraphRun, event: EventOf<"UpdateDecided">, base: Base) {
  await run(
    `MERGE (d:${L.updateDecision} {id: $id}) ` +
      "SET d.proposal = $proposal, d.decision = $decision, d.author = $author, d.hlc = $hlc, d.at = $at",
    { ...base, proposal: event.body.proposal, decision: event.body.decision },
  );
  await placeProposals(run);
}

async function updateSent(run: GraphRun, event: EventOf<"UpdateSent">, base: Base) {
  await run(
    `MERGE (o:${L.updateOutcome} {id: $id}) ` +
      "SET o.proposal = $proposal, o.outcome = $outcome, o.detail = $detail, " +
      "o.author = $author, o.hlc = $hlc, o.at = $at",
    {
      ...base,
      proposal: event.body.proposal,
      outcome: event.body.outcome,
      detail: event.body.detail ?? null,
    },
  );
  await placeProposals(run);
}

type Ordered = { id: string; hlc: string };

// Decisions or sends, by the proposal each names.
function groupBy<T extends { proposal: string }>(items: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    groups.set(item.proposal, [...(groups.get(item.proposal) ?? []), item]);
  }
  return groups;
}

function earliest<T extends Ordered>(items: readonly T[]): T | undefined {
  return [...items].sort(compareEventOrder)[0];
}

/**
 * Recomputes every proposal's state from all proposals, decisions, and
 * sends, so the graph does not depend on the order they arrive in:
 *
 * - The first decision by clock, then the lowest event ID, wins. Any member
 *   may decide; an agent cannot (the event is refused).
 * - A `sent` send makes a proposal `sent`, which nothing changes after. Of
 *   an approved one, the first `stale` or `failed` send makes it that.
 * - In clock order, a proposal is refused when its target is not the item
 *   it names, when an open proposal has the same change (`updateChangeKey`),
 *   or when MAX_OPEN_UPDATE_PROPOSALS are open. A proposal is open from its
 *   own clock until the event that made it final. A proposal that a member
 *   decided, or a device sent, is never refused for a duplicate or the
 *   limit: a peer that wrote those saw it open, and the history keeps what
 *   was really sent (an offline peer's earlier proposal can arrive later).
 */
async function placeProposals(run: GraphRun): Promise<void> {
  const proposals = (
    await run(
      `MATCH (p:${L.updateProposal}) WHERE p.author IS NOT NULL ` +
        "RETURN p.id AS id, p.hlc AS hlc, p.changeKey AS changeKey, p.valid AS valid",
    )
  ).map((row) => ({
    id: String(row.id),
    hlc: String(row.hlc),
    changeKey: String(row.changeKey),
    valid: row.valid === true,
  }));
  if (proposals.length === 0) {
    return;
  }
  const decisions = (
    await run(
      `MATCH (d:${L.updateDecision}) RETURN d.id AS id, d.hlc AS hlc, d.proposal AS proposal, ` +
        "d.decision AS decision, d.author AS author, d.at AS at",
    )
  ).map((row) => ({
    id: String(row.id),
    hlc: String(row.hlc),
    proposal: String(row.proposal),
    decision: String(row.decision) as UpdateDecision,
    author: String(row.author),
    at: Number(row.at),
  }));
  const outcomes = (
    await run(
      `MATCH (o:${L.updateOutcome}) RETURN o.id AS id, o.hlc AS hlc, o.proposal AS proposal, ` +
        "o.outcome AS outcome, o.detail AS detail, o.author AS author, o.at AS at",
    )
  ).map((row) => ({
    id: String(row.id),
    hlc: String(row.hlc),
    proposal: String(row.proposal),
    outcome: String(row.outcome),
    detail: nullableString(row.detail),
    author: String(row.author),
    at: Number(row.at),
  }));
  type Placed = {
    state: UpdateProposalState;
    decided: (typeof decisions)[number] | undefined;
    sent: (typeof outcomes)[number] | undefined;
    final: Ordered | null;
  };
  const decisionsOf = groupBy(decisions);
  const outcomesOf = groupBy(outcomes);
  const place = (id: string): Placed => {
    const decided = earliest(decisionsOf.get(id) ?? []);
    const mine = outcomesOf.get(id) ?? [];
    const sent = earliest(mine.filter((item) => item.outcome === "sent"));
    if (sent !== undefined) {
      return { state: "sent", decided, sent, final: sent };
    }
    if (decided === undefined) {
      return { state: "proposed", decided, sent: undefined, final: null };
    }
    if (decided.decision === "dismissed") {
      return { state: "dismissed", decided, sent: undefined, final: decided };
    }
    const ended = earliest(mine);
    return ended === undefined
      ? { state: "approved", decided, sent: undefined, final: null }
      : { state: ended.outcome as UpdateProposalState, decided, sent: ended, final: ended };
  };
  const accepted: { changeKey: string; final: Ordered | null }[] = [];
  const results: Record<string, GraphValue>[] = [];
  for (const proposal of [...proposals].sort(compareEventOrder)) {
    const open = accepted.filter(
      (item) => item.final === null || compareEventOrder(item.final, proposal) > 0,
    );
    const acted = decisionsOf.has(proposal.id) || outcomesOf.has(proposal.id);
    const refused = !proposal.valid
      ? "target"
      : acted
        ? null
        : open.some((item) => item.changeKey === proposal.changeKey)
          ? "duplicate"
          : open.length >= MAX_OPEN_UPDATE_PROPOSALS
            ? "limit"
            : null;
    if (refused !== null) {
      results.push({ id: proposal.id, refused, state: null });
      continue;
    }
    const placed = place(proposal.id);
    accepted.push({ changeKey: proposal.changeKey, final: placed.final });
    results.push({
      id: proposal.id,
      refused: null,
      state: placed.state,
      decision: placed.decided?.decision ?? null,
      decidedBy: placed.decided?.author ?? null,
      decidedAt: placed.decided?.at ?? null,
      detail: placed.sent?.detail ?? null,
      sentBy: placed.sent?.author ?? null,
      sentAt: placed.sent?.at ?? null,
    });
  }
  await run(
    `UNWIND $results AS r MATCH (p:${L.updateProposal} {id: r.id}) ` +
      "SET p.refused = r.refused, p.state = r.state, p.decision = r.decision, " +
      "p.decidedBy = r.decidedBy, p.decidedAt = r.decidedAt, p.detail = r.detail, " +
      "p.sentBy = r.sentBy, p.sentAt = r.sentAt",
    { results },
  );
}

// ---- Shared skills and MCP servers (LLD-13) ----

// Each shared kind's label, and how many names the project shows.
const SETUP_LABELS = [
  { label: L.skill, max: MAX_SHARED_SKILLS },
  { label: L.mcpServer, max: MAX_SHARED_MCP_SERVERS },
] as const;

// Writes one version's node, linked to the member who shared it, then
// places every version of its kind again.
async function shareSetup(
  run: GraphRun,
  label: (typeof SETUP_LABELS)[number]["label"],
  fields: readonly string[],
  params: Record<string, GraphValue>,
  base: Base,
): Promise<void> {
  const sets = fields.map((field) => `s.${field} = $${field}`).join(", ");
  await run(
    `MERGE (s:${label} {id: $id}) SET ${sets}, s.author = $author, s.at = $at, s.hlc = $hlc ` +
      `WITH s MERGE (m:${L.member} {key: $author}) MERGE (s)-[:${R.sharedBy}]->(m)`,
    { ...base, ...params },
  );
  const max = SETUP_LABELS.find((item) => item.label === label)?.max ?? 0;
  await placeSetup(run, label, max, base.creator);
}

async function skillShared(run: GraphRun, event: EventOf<"SkillShared">, base: Base) {
  const { body } = event;
  await shareSetup(
    run,
    L.skill,
    ["name", "description", "body", "replaces"],
    {
      name: body.name,
      description: body.description,
      body: body.body,
      replaces: body.replaces ?? null,
    },
    base,
  );
}

async function mcpServerShared(run: GraphRun, event: EventOf<"McpServerShared">, base: Base) {
  const { body } = event;
  await shareSetup(
    run,
    L.mcpServer,
    ["name", "description", "transport", "env", "replaces"],
    {
      name: body.name,
      description: body.description,
      transport: canonicalJson(body.transport),
      env: [...body.env],
      replaces: body.replaces ?? null,
    },
    base,
  );
}

// A person's word that a decision still holds (LLD-14). The decision may
// arrive later, so its node may start as a stub, as SUPERSEDES does.
async function decisionReaffirmed(run: GraphRun, event: EventOf<"DecisionReaffirmed">, base: Base) {
  await run(
    `MERGE (r:${L.reaffirmation} {id: $id}) ` +
      "SET r.decision = $decision, r.reason = $reason, r.author = $author, r.at = $at, r.hlc = $hlc " +
      `WITH r MERGE (d:${L.decision} {id: $decision}) MERGE (r)-[:${R.reaffirms}]->(d)`,
    { ...base, decision: event.body.decision, reason: event.body.reason },
  );
}

async function setupRemoved(run: GraphRun, event: EventOf<"SetupRemoved">, base: Base) {
  await run(
    `MERGE (r:${L.setupRemoval} {id: $id}) ` +
      "SET r.target = $target, r.author = $author, r.at = $at, r.hlc = $hlc",
    { ...base, target: event.body.target },
  );
  for (const { label, max } of SETUP_LABELS) {
    await placeSetup(run, label, max, base.creator);
  }
}

/**
 * Recomputes which version of each shared name is current, from every
 * version and removal, so the graph does not depend on arrival order:
 *
 * - A removal by the removed version's author, or by the project creator,
 *   hides that version and every version of its name at or before it by
 *   clock. A version shared later shows again.
 * - Of the versions not hidden, the latest by clock, then the highest event
 *   ID, is current.
 * - Names are ranked by the clock of their first version not hidden, and
 *   only the first `max` show.
 * - A version's `replaces` is a REPLACES link when it names a version of the
 *   same name and kind.
 */
async function placeSetup(run: GraphRun, label: string, max: number, creator: string) {
  const versions = (
    await run(
      `MATCH (s:${label}) WHERE s.author IS NOT NULL ` +
        "RETURN s.id AS id, s.name AS name, s.hlc AS hlc, s.author AS author",
    )
  ).map((row) => ({
    id: String(row.id),
    name: String(row.name),
    hlc: String(row.hlc),
    author: String(row.author),
  }));
  if (versions.length === 0) {
    return;
  }
  const removals = (
    await run(`MATCH (r:${L.setupRemoval}) RETURN r.target AS target, r.author AS author`)
  ).map((row) => ({ target: String(row.target), author: String(row.author) }));
  const byId = new Map(versions.map((version) => [version.id, version]));
  // For each name, the latest version a removal that counts names.
  const removedUpTo = new Map<string, Ordered>();
  for (const removal of removals) {
    const target = byId.get(removal.target);
    if (target === undefined || (removal.author !== target.author && removal.author !== creator)) {
      continue;
    }
    const seen = removedUpTo.get(target.name);
    if (seen === undefined || compareEventOrder(target, seen) > 0) {
      removedUpTo.set(target.name, target);
    }
  }
  const byName = new Map<string, Ordered[]>();
  for (const version of [...versions].sort(compareEventOrder)) {
    byName.set(version.name, [...(byName.get(version.name) ?? []), version]);
  }
  const visibleByName = [...byName.entries()]
    .map(([name, list]) => {
      const removed = removedUpTo.get(name);
      return list.filter(
        (version) => removed === undefined || compareEventOrder(version, removed) > 0,
      );
    })
    .filter((list) => list.length > 0)
    .sort((a, b) => compareEventOrder(a[0] as Ordered, b[0] as Ordered));
  const current = new Set(visibleByName.slice(0, max).map((list) => (list.at(-1) as Ordered).id));
  await run(`UNWIND $results AS r MATCH (s:${label} {id: r.id}) SET s.current = r.current`, {
    results: versions.map((version) => ({ id: version.id, current: current.has(version.id) })),
  });
  await run(
    `MATCH (a:${label}) WHERE a.replaces IS NOT NULL AND a.author IS NOT NULL ` +
      `MATCH (b:${label} {id: a.replaces}) WHERE b.author IS NOT NULL AND b.name = a.name ` +
      `MERGE (a)-[:${R.replaces}]->(b)`,
  );
}
