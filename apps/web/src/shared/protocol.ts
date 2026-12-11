// The typed messages between the page and the worker that owns every
// project store. Requests and replies are plain structured-clone data, so
// they cross a worker boundary or a BroadcastChannel unchanged.

import type {
  SourceItemType,
  SourceSystem,
  TaskStatus,
  UpdateDecision,
  UpdateProposalState,
} from "@commons/core";
import type { BoardColumn, Origin } from "@commons/core/sources";
import type { CheckKind } from "@commons/core/tools";
import type { AssistantProvider } from "./assistant";
import type { SessionUpdate } from "./session";

export { ASSISTANT_PROVIDERS, type AssistantProvider } from "./assistant";

/** The device's own member. */
export type Me = { id: string; name: string };

/** Whether the browser agreed to keep this site's storage under pressure. */
export type Persistence = "persisted" | "refused" | "unsupported";

/** A person, by member id, with the name the project knows them by. */
export type Person = {
  id: string;
  name: string;
  /** True for this device's own member, so the screens can say "you". */
  me?: true;
};

/** A source a fact cites. */
export type SourceView = { kind: string; ref: string };

/** A fact as the screens show it. */
export type FactCard = {
  id: string;
  text: string;
  author: Person;
  agent: string | null;
  at: number;
  estimate: boolean;
  sources: SourceView[];
  about: string[];
};

/** A decision as the screens show it, without its links. */
export type DecisionCard = {
  id: string;
  choice: string;
  reason: string;
  author: Person;
  agent: string | null;
  at: number;
  current: boolean;
};

/** An imported GitHub or Notion item a decision rests on. */
export type ItemRef = { id: string; ref: string; title: string; url: string | null };

/** One decision in a "why" chain, with the facts and imported items it was based on. */
export type ChainStep = DecisionCard & { basedOn: FactCard[]; items: ItemRef[] };

/**
 * What core's `check` flags (LLD-14): a current decision whose evidence
 * changed or was contradicted after it, that has no evidence, or that rests
 * only on what agents said.
 */
export type { CheckKind };

/** One flag of core's `check`, with the decision as the screens show it. */
export type CheckFlagView = {
  kind: CheckKind;
  decision: DecisionCard;
  /** One short sentence, such as "Rests on GitHub #9, which changed on Dec 10." */
  reason: string;
  evidence: null | {
    id: string;
    label: string;
    /** The text the decision relied on, as it was when the decision was made. */
    used: string | null;
    /** The text now. */
    now: string | null;
    /** When it changed, in ms since the epoch. */
    changedAt: number | null;
    url: string | null;
  };
};

/** What `check` found: the flags, and how many current decisions it read. */
export type CheckView = { flags: CheckFlagView[]; decisions: number };

/** A decision with the decisions around it and the facts behind it. */
export type DecisionDetail = DecisionCard & {
  workItem: { id: string; title: string } | null;
  /** The decisions this one replaced. */
  replaces: DecisionCard[];
  /** The decisions that replaced this one. */
  replacedBy: DecisionCard[];
  basedOn: FactCard[];
  /** This decision and everything it replaced, newest first. */
  chain: ChainStep[];
  /** What `check` flags on this decision. Empty when it holds or is replaced. */
  flags: CheckFlagView[];
};

/** A live or ended claim on a task. */
export type ClaimView = {
  id: string;
  member: Person;
  agent: string | null;
  at: number;
  until: number;
  live: boolean;
};

/** A task as the screens show it. */
export type TaskCard = {
  id: string;
  title: string;
  status: TaskStatus;
  statusNote: string | null;
  workItem: string | null;
  claims: ClaimView[];
  factsLearned: number;
};

/** A handoff an agent or person left on a task. */
export type HandoffView = {
  id: string;
  task: { id: string; title: string };
  done: string;
  remaining: string;
  author: Person;
  agent: string | null;
  at: number;
};

/** A work item with everything in it. */
export type WorkItemDetail = {
  id: string;
  title: string;
  goal: string | null;
  status: "open" | "closed";
  opened: number;
  closed: number | null;
  /** The work item's template sections, such as Requirements, from core's LLD-08 `sectionsOf`. */
  sections: { heading: string; text: string }[];
  decisions: DecisionCard[];
  tasks: TaskCard[];
  /** Where this work item's open tasks went when it closed. */
  continuedIn: { id: string; title: string }[];
};

/** Disagreements the team needs to settle. */
export type DisagreementView =
  | { kind: "contradiction"; a: FactCard; b: FactCard }
  | { kind: "supersession"; decision: DecisionCard; by: DecisionCard[] }
  | { kind: "claims"; task: { id: string; title: string }; claims: ClaimView[] };

/** One line in "what changed". */
export type ChangeItem =
  | { kind: "decision"; at: number; decision: DecisionCard; replaces: DecisionCard[] }
  | { kind: "fact"; at: number; fact: FactCard }
  | {
      kind: "task";
      at: number;
      task: { id: string; title: string };
      status: TaskStatus;
      note: string | null;
      author: Person;
      agent: string | null;
      factsLearned: number;
    }
  | { kind: "claim"; at: number; claim: ClaimView; task: { id: string; title: string } }
  | { kind: "handoff"; at: number; handoff: HandoffView }
  | {
      kind: "workItem";
      at: number;
      workItem: { id: string; title: string };
      change: "opened" | "closed";
      author: Person;
    }
  | {
      /** A work item or task got a new title; `item.title` is the title it has now. */
      kind: "renamed";
      at: number;
      target: "workItem" | "task";
      item: { id: string; title: string };
      author: Person;
    }
  | {
      /** A skill or MCP server shared, shared again in a new version, or removed (LLD-13). */
      kind: "setup";
      at: number;
      /** The event's ID. */
      id: string;
      what: "skill" | "server";
      change: "shared" | "updated" | "removed";
      name: string;
      author: Person;
    };

/** The project brief. */
export type Brief = {
  project: ProjectHeader;
  /** The time "what changed" starts from: the last visit, or two days before the latest change. */
  since: number;
  firstVisit: boolean;
  /** What `check` flags on the current decisions, newest first. */
  toCheck: CheckView;
  changes: ChangeItem[];
  disagreements: DisagreementView[];
  liveClaims: { claim: ClaimView; task: { id: string; title: string } }[];
  openWork: { workItems: number; tasks: number; blocked: number };
};

/** A project's name and the few facts every screen header shows. */
export type ProjectHeader = {
  id: string;
  name: string;
  goal: string | null;
  sample: boolean;
  /** Created from an imported file, whose events are not signed yet. */
  imported: boolean;
  /** The template the project started from, or null for a sample or imported project. */
  template: TemplateSummary | null;
  /** The project's sync, or null for a project that lives only on this device. */
  sync: ProjectSyncView | null;
  /** Whether this device can create invite links: an admin of a synced project. */
  canInvite: boolean;
  members: Person[];
  eventCount: number;
  lastChange: number | null;
  /** Proposed updates to GitHub or Notion that are still open (LLD-12), for the Updates tab's badge. */
  openUpdates: number;
};

/** A blocked task, and why. */
export type BlockedTask = { project: string; task: TaskCard; workItemTitle: string | null };

/** The all-projects page. */
export type Overview = {
  projects: (ProjectHeader & { openWorkItems: number; openTasks: number; blocked: number })[];
  blocked: BlockedTask[];
  /**
   * Decisions from the last 7 days across projects. When there are none, the
   * most recent ones instead, and `decisionsWindow` says which.
   */
  decisionsThisWeek: { project: string; projectName: string; decision: DecisionCard }[];
  decisionsWindow: "week" | "recent";
  /** Open tasks left in closed work items. */
  leftBehind: { project: string; projectName: string; workItemTitle: string; task: TaskCard }[];
  /** Current-state summaries whose facts were superseded. A stub until LLD-08. */
  staleSummaries: { project: string; projectName: string; summary: string; reason: string }[];
  /**
   * Agents that wrote to each project, so the first screen can show them
   * sharing one memory. No counts or times: Commons never tracks how much
   * anyone works (tenet 4).
   */
  agents: { member: Person; agent: string; project: string; projectName: string }[];
  /**
   * Imported items whose new version reached the memory since the last
   * visit of their project, newest first. When there are none, the latest
   * ones instead, and `sourcesWindow` says which.
   */
  fromSources: SourceUpdate[];
  sourcesWindow: "since" | "recent";
};

/** How "ask the project" found its answer. */
export type AskMode = "vector" | "keyword";

/** The answer to a question. */
export type AskResult = {
  question: string;
  mode: AskMode;
  /** Why the vector model was not used, when mode is keyword. */
  modeNote: string | null;
  /**
   * The model is still loading, so this is an exact-match answer. Ask again
   * with `wait` for the answer by meaning.
   */
  semanticPending: boolean;
  /** The decision chain that answers the question, newest first. Empty if none matched. */
  chain: ChainStep[];
  /** Other facts that match the question. */
  facts: (FactCard & { score: number })[];
  /** Imported GitHub and Notion items that match the question (LLD-10). */
  items: SourceItemHit[];
  /** How long the search and traversal took in the worker. */
  timings: { embedMs: number | null; searchMs: number; traverseMs: number };
};

/** An imported item an answer found: where it lives, and how well it matched. */
export type SourceItemHit = {
  id: string;
  /** "GitHub", "Notion", or "Folder". */
  system: string;
  /** Its kind, as a sentence names it, such as "issue" or "pull request". */
  type: string;
  /** Where it comes from and its kind, for its source mark. */
  origin: Origin;
  itemType: SourceItemType;
  title: string;
  status: string;
  /** Its page on the web; null for a local folder's doc, which has none. */
  url: string | null;
  score: number;
};

/** One card on the board (LLD-11): a Commons task, or an item imported from GitHub or Notion. */
export type BoardCardView = {
  id: string;
  origin: Origin;
  /** "task" for a Commons task, otherwise the source item's type. */
  type: "task" | SourceItemType;
  title: string;
  column: BoardColumn;
  /** A task's status, or the source system's own word for its state, such as "merged". */
  state: string | null;
  /** The item's page in its system. Null for a Commons task. */
  url: string | null;
  /** The number its system shows, such as "#12", if it has one. */
  number: string | null;
  /** The milestone, work item, or database it is in, if that is visible. */
  container: string | null;
  labels: string[];
  /** The people the source system assigns it to. */
  assignees: string[];
  /** The live claims on a Commons task. */
  claims: { member: Person; agent: string | null }[];
  decisions: number;
  facts: number;
  /** A task's status, which only a Commons task has. Only a Commons task can be moved. */
  status: TaskStatus | null;
  /** Whether an open proposed update targets it (LLD-12). */
  proposed: boolean;
  /** The source item a Commons task links to, shown on the same card. */
  linked: LinkedCardView | null;
};

/** The source item a task's card stands for too: its mark, its page, and its container. */
export type LinkedCardView = {
  id: string;
  origin: SourceSystem;
  type: SourceItemType;
  number: string | null;
  url: string | null;
  state: string | null;
  container: string | null;
};

/** A milestone, work item, or database that board cards are in. */
export type BoardContainer = { id: string; title: string; origin: Origin };

/** The board: every card, and the containers its filter offers. */
export type BoardView = { cards: BoardCardView[]; containers: BoardContainer[] };

/** An item another one links to, as the item panel lists it. */
export type LinkedItem = {
  id: string;
  title: string;
  origin: Origin;
  type: "task" | SourceItemType;
  number: string | null;
  column: BoardColumn;
};

/** One milestone or work item with its progress, and the open items under it. */
export type MilestoneRow = {
  id: string;
  origin: Origin;
  title: string;
  url: string | null;
  due: string | null;
  status: "open" | "closed";
  done: number;
  total: number;
  open: LinkedItem[];
};

/** What the item panel shows: the item, and what the memory knows about it. */
export type BoardItemDetail = {
  card: BoardCardView;
  excerpt: string | null;
  /** The source system's own updated time, as an ISO string. Null for a Commons task. */
  updatedAt: string | null;
  containerTitle: string | null;
  /** The decisions based on it, or on facts learned while doing it, newest first. */
  decisions: DecisionCard[];
  /** The facts that cite it, or were learned while doing it, newest first. */
  facts: FactCard[];
  /** The claims on a Commons task, newest first. */
  claims: ClaimView[];
  /** The handoffs left on a Commons task, newest first. */
  handoffs: HandoffView[];
  /** The items it refers to. */
  links: LinkedItem[];
  /** The items that refer to it. */
  referredBy: LinkedItem[];
  /** The task, with its claims, for the task actions. Null for an imported item. */
  task: TaskCard | null;
  /**
   * For a task in a closed work item: that work item and the open ones the
   * task can move to, as the Work screen offers. Null otherwise.
   */
  closedIn: { workItem: string; targets: { id: string; title: string }[] } | null;
};

/** An imported item on the home page's "From your sources". */
export type SourceUpdate = {
  project: string;
  projectName: string;
  item: {
    id: string;
    title: string;
    system: SourceSystem;
    type: SourceItemType;
    number: string | null;
    column: BoardColumn;
    state: string | null;
    /** The source system's own updated time, as an ISO string. */
    updatedAt: string;
    /** When this version reached the memory, in epoch milliseconds. */
    at: number;
  };
};

/** The project as of one hour. */
export type ProjectAt = {
  at: number;
  eventCount: number;
  decisions: DecisionCard[];
  tasks: TaskCard[];
  facts: FactCard[];
  workItems: { id: string; title: string; status: "open" | "closed" }[];
  buildMs: number;
};

/** The hours the time slider can show. */
export type Timeline = {
  /** The length of one slider step: core's HOUR_MS, sent so the page needs no copy of it. */
  hourMs: number;
  first: number | null;
  last: number | null;
  /** Hours (start of the hour, epoch ms) that have at least one change. */
  activeHours: number[];
};

/** What changed between two hours, one line per event. */
export type DiffResult = { from: number; to: number; changes: ChangeItem[] };

/**
 * One project's sync (LLD-04), as the screens show it.
 *
 * - live: connected, and changes reach teammates as they are made.
 * - connecting: opening the connection, or catching up.
 * - offline: the relay can't be reached; changes wait in the outbox.
 * - paused: the person paused sync; changes wait in the outbox.
 * - joining: sending this device's request to join, signed by the invite.
 * - waiting: joined, and waiting for an admin's device to let this one in.
 */
export type ProjectSyncView = {
  /** `stopped`: sync couldn't start on this device, so the project takes no writes. */
  /** `relay-blocked`: the saved relay isn't one this build's policy allows, so sync doesn't start. */
  state:
    | "live"
    | "connecting"
    | "offline"
    | "paused"
    | "joining"
    | "waiting"
    | "stopped"
    | "relay-blocked";
  /** Changes written here that the relay hasn't acknowledged yet. */
  outbox: number;
  /** When this device was last live with nothing waiting to send, in ms since the epoch. */
  syncedAt: number | null;
  relayUrl: string;
  /** The last problem the relay or a check reported. Never holds event content. */
  lastError: string | null;
};

/** The device's sync settings. */
export type SyncSettings = {
  relayUrl: string;
  defaultRelayUrl: string;
  /** Whether the person paused sync for every project on this device. */
  paused: boolean;
};

/** The optional assistant's settings. The key itself never leaves the worker. */
export type AssistantSettings = {
  provider: AssistantProvider | null;
  hasKey: boolean;
  /** The model picked in settings, or null for the provider's default. */
  model: string | null;
};

/** What Ollama answered: `reachable` is false when it isn't running or doesn't accept this site. */
export type OllamaModels = {
  reachable: boolean;
  /** `cloud` is true for a model that runs on Ollama's cloud, not this computer. */
  models: { name: string; tools: boolean; cloud: boolean }[];
};

/**
 * What Settings' "Test connection" found. `ok` is true when the provider
 * answered with its model list; `text` is the one line Settings shows.
 */
export type ConnectionCheck = { ok: boolean; text: string };

/** The kinds of item a GitHub import writes, with how many of each. */
export type SourceItemCounts = {
  issue: number;
  pull: number;
  milestone: number;
  doc: number;
  "project-item": number;
};

/** What one import of a source did (LLD-10). */
export type SourceImportSummary = {
  /** When it ended, in ms since the epoch. */
  at: number;
  written: number;
  writtenByType: SourceItemCounts;
  /** Items the project already had in this version. */
  unchanged: number;
  /** Retracted items, and docs too large or with paths a link can't hold. */
  skipped: number;
  /** Secrets the scrub replaced before the events were written. */
  removedSecrets: number;
  /** Why it ended early, or null when it finished. */
  stopped: { reason: string; message: string } | null;
  /** What it left out and why. */
  notes: string[];
};

/** How far a running import is. */
export type SourceProgress = {
  phase: "repo" | "milestones" | "projects" | "issues" | "docs";
  written: number;
  unchanged: number;
  requests: number;
  /** When a rate-limit wait ends, in ms since the epoch, or null. */
  waitingUntil: number | null;
};

/**
 * A GitHub repo connected to a project on this device. The connection and
 * its token stay on this device; what it imports reaches every teammate.
 * The token itself never leaves the worker.
 */
export type SourceConnection = {
  system: "github";
  /** `owner/repo`, as GitHub names it once it has answered. */
  repo: string;
  url: string;
  hasToken: boolean;
  /** Whether an import of it runs now. */
  running: boolean;
  lastImport: SourceImportSummary | null;
};

/**
 * One proposed update to a GitHub issue or PR, or a Notion row (LLD-12), as
 * the Updates tab shows it. Every text in it is shown as text, never markup.
 */
export type UpdateRowView = {
  id: string;
  /** The source item's ID, as the board names its card. */
  target: string;
  system: SourceSystem;
  /** "GitHub" or "Notion". */
  systemName: string;
  /** The item as agents cite it, such as `github:owner/repo#9`. */
  ref: string;
  /** The item's title, or its ref when the item is not visible here. */
  title: string;
  /** The item's page in its system, or null when it is not visible here. */
  url: string | null;
  /** The number its system shows, such as "#12". */
  number: string | null;
  /** The item's type, or null when it is not visible here. */
  type: SourceItemType | null;
  /** The state or status change in words, such as "State: open → closed". */
  changes: string[];
  /** The comment it adds, in full, or null. */
  comment: string | null;
  reason: string;
  proposedBy: Person;
  /** The agent that proposed it, or null when a person or Commons did. */
  agent: string | null;
  at: number;
  state: UpdateProposalState;
  decision: UpdateDecision | null;
  decidedBy: Person | null;
  /** Why a send was stale or failed, when it was. */
  detail: string | null;
  /** The comment's page on github.com, once sent. */
  commentUrl: string | null;
};

/** The Updates tab: every proposal, newest first, and whether this browser can send. */
export type UpdatesView = {
  rows: UpdateRowView[];
  /** How many are still open: proposed, or approved and not sent yet. */
  open: number;
  /** Whether this browser holds a GitHub write token for the project. */
  githubWriteToken: boolean;
};

/** What one send from this browser did. `retry` recorded nothing, so Send can be tried again. */
export type UpdateSendView =
  | { outcome: "sent" | "stale" | "failed"; detail: string | null }
  | { outcome: "retry"; detail: string };

/** A shared skill (LLD-13), as Settings shows it. Every text is shown as text, never markup. */
export type SharedSkillRow = {
  /** The event ID of this version. A removal names it. */
  id: string;
  name: string;
  description: string;
  /** The markdown instructions, scrubbed of secrets. */
  body: string;
  sharedBy: Person;
  at: number;
  /** Whether this device may remove it: its author and the project's creator may. */
  canRemove: boolean;
};

/** A shared MCP server (LLD-13). The browser shows it and never runs it. */
export type SharedServerRow = {
  id: string;
  name: string;
  description: string;
  transport: "stdio" | "http";
  /** The exact command and arguments, or the URL, on one line. */
  command: string;
  /** The names of the environment variables it needs. Never values. */
  env: string[];
  sharedBy: Person;
  at: number;
  canRemove: boolean;
};

/** The project's shared setup, and the limits a share is checked against. */
export type SetupView = {
  skills: SharedSkillRow[];
  servers: SharedServerRow[];
  /** Core's SKILL_TRUST_NOTE, shown where skills are shared. */
  trustNote: string;
  limits: { skills: number; servers: number; skillBytes: number; description: number };
};

/** How a shared MCP server is reached, as the share form sends it. */
export type ServerTransportInput =
  | { type: "stdio"; command: string; args: string[] }
  | { type: "http"; url: string };

/** A project file the page downloads, and its name. */
export type ExportedFile = { fileName: string; bytes: Uint8Array; eventCount: number };

/** What the worker answers on start. */
export type Hello = {
  me: Me;
  persistence: Persistence;
  model: { available: boolean; note: string | null };
  sync: SyncSettings;
  limits: Limits;
  /** One slider step: core's HOUR_MS, so the page needs no copy of it. */
  hourMs: number;
};

/**
 * Input limits, sent by the worker so the page uses core's constants without
 * importing core's code (which would put zod and libsodium in the page).
 */
export type Limits = {
  /** Fact text, decision reasons, goals: core's MAX_TEXT_LENGTH. */
  text: number;
  /** Names and titles: core's MAX_NAME_LENGTH. */
  name: number;
  /** A question to the ask box. */
  question: number;
  /** The largest project file import reads. */
  fileBytes: number;
};

/** A template a project can start from: core's built-in templates, as the screens need them. */
export type TemplateSummary = {
  id: string;
  name: string;
  /** The sections a new work item asks for, without Tasks and Decisions, which have their own places. */
  sections: string[];
  /** The template's working rules, as sentences. */
  rules: string[];
};

/** Every request, by method name: its params and its result. */
export type Api = {
  hello: { params: Record<string, never>; result: Hello };
  overview: { params: { now: number }; result: Overview };
  templates: { params: Record<string, never>; result: TemplateSummary[] };
  createProject: {
    params: { name: string; goal: string; template: string };
    result: { id: string };
  };
  /**
   * Copies the sample's story into a new project this device owns, so it
   * can be shared and synced. Each event is written by this device's member.
   */
  copySample: { params: Record<string, never>; result: { id: string } };
  header: { params: { project: string }; result: ProjectHeader };
  brief: { params: { project: string; now: number }; result: Brief };
  /** Records that the person saw the brief, so the next visit shows what changed since. */
  visit: { params: { project: string; now: number }; result: Record<string, never> };
  /**
   * Answers at once: by meaning once the model has loaded, by keywords before.
   * With `wait`, waits a bounded time for the model first (SEMANTIC_WAIT_MS).
   */
  ask: { params: { project: string; question: string; wait?: boolean }; result: AskResult };
  decision: { params: { project: string; id: string }; result: DecisionDetail };
  decisions: { params: { project: string }; result: DecisionCard[] };
  facts: { params: { project: string }; result: FactCard[] };
  recordDecision: {
    params: {
      project: string;
      choice: string;
      reason: string;
      supersedes: string[];
      basedOn: string[];
      workItem: string | null;
    };
    result: { id: string };
  };
  /** Every flag on the project's current decisions, or on one decision (LLD-14). */
  check: { params: { project: string; decision?: string }; result: CheckView };
  /** A person says a flagged decision still holds, with a one-line reason (LLD-14). */
  reaffirmDecision: {
    params: { project: string; decision: string; reason: string };
    result: { id: string };
  };
  remember: {
    params: {
      project: string;
      text: string;
      source: SourceView;
      about: string[];
      task: string | null;
      estimate: boolean;
    };
    result: { id: string };
  };
  workItems: { params: { project: string; now: number }; result: WorkItemDetail[] };
  board: { params: { project: string; now: number }; result: BoardView };
  milestones: { params: { project: string }; result: MilestoneRow[] };
  boardItem: { params: { project: string; id: string; now: number }; result: BoardItemDetail };
  openWorkItem: {
    params: {
      project: string;
      title: string;
      goal: string;
      /** The template's sections the person filled in. */
      sections: { heading: string; text: string }[];
    };
    result: { id: string };
  };
  closeWorkItem: {
    params: { project: string; workItem: string; moves: { task: string; to: string }[] };
    result: { id: string };
  };
  createTask: {
    params: { project: string; title: string; workItem: string };
    result: { id: string };
  };
  setTaskStatus: {
    params: { project: string; task: string; status: TaskStatus; note: string | null };
    result: { id: string };
  };
  tasks: { params: { project: string; now: number }; result: TaskCard[] };
  claim: { params: { project: string; task: string; until: number }; result: { id: string } };
  release: { params: { project: string; claim: string }; result: { id: string } };
  timeline: { params: { project: string }; result: Timeline };
  timelineAt: { params: { project: string; at: number }; result: ProjectAt };
  diff: { params: { project: string; from: number; to: number }; result: DiffResult };
  exportProject: { params: { project: string }; result: ExportedFile };
  importProject: { params: { bytes: Uint8Array }; result: { id: string; events: number } };
  renameMe: { params: { name: string }; result: Me };
  /** A one-time invite link for the project. Only an admin's device can make one. */
  invite: {
    params: { project: string; site: string };
    /** The link, and when it stops working, in ms since the epoch. */
    result: { link: string; expiresAt: number };
  };
  /** Joins the project an invite link names, and returns its id. */
  join: { params: { link: string }; result: { id: string } };
  setSyncPaused: { params: { paused: boolean }; result: SyncSettings };
  /** Sets the relay every project syncs through. An empty URL goes back to the default. */
  setRelayUrl: { params: { url: string }; result: SyncSettings };
  assistant: { params: Record<string, never>; result: AssistantSettings };
  /** Saves the provider, model, and key. An empty key keeps the saved key of the same provider. */
  saveAssistant: {
    params: { provider: AssistantProvider; key: string; model: string | null };
    result: AssistantSettings;
  };
  clearAssistant: { params: Record<string, never>; result: AssistantSettings };
  /** The models Ollama on this computer has, each with whether it can call tools. */
  ollamaModels: { params: Record<string, never>; result: OllamaModels };
  /** Tests the saved provider and key with one free request that lists the models. */
  checkAssistant: { params: Record<string, never>; result: ConnectionCheck };
  /**
   * Starts one assistant turn on a project. The page picks the session id, so
   * it can listen for the session's notices before the turn starts.
   */
  assistantStart: {
    params: { project: string; session: string; prompt: string };
    result: { session: string };
  };
  /** Stops a running assistant turn. */
  assistantCancel: { params: { session: string }; result: { cancelled: boolean } };
  /** Answers a confirmation card the assistant showed in the live view. */
  assistantRespond: {
    params: { session: string; request: string; option: string };
    result: { answered: boolean };
  };
  /** The sources connected to a project on this device. */
  sources: { params: { project: string }; result: SourceConnection[] };
  /**
   * Connects a GitHub repo if it isn't yet, saves the token when one is given
   * (null or empty keeps the saved one), and imports it now. The reply comes
   * when the import ends; `source` notices say how far it is.
   */
  importGitHub: {
    params: { project: string; repoUrl: string; token: string | null };
    result: SourceConnection;
  };
  /** Stops a running import. What it wrote stays. */
  cancelSourceImport: { params: { project: string; repo: string }; result: { cancelled: boolean } };
  /** Disconnects a source and forgets its token. The items it imported stay. */
  removeSource: { params: { project: string; repo: string }; result: SourceConnection[] };
  /** Every proposed update to GitHub or Notion (LLD-12), newest first. */
  updates: { params: { project: string }; result: UpdatesView };
  /** Approves or dismisses an open proposal. Any member may. */
  decideUpdate: {
    params: { project: string; proposal: string; decision: UpdateDecision };
    result: { id: string };
  };
  /** Sends an approved GitHub update from this browser, with its write token. */
  sendUpdate: { params: { project: string; proposal: string }; result: UpdateSendView };
  /** Whether this browser holds a GitHub write token for the project. */
  githubWriteToken: { params: { project: string }; result: { hasToken: boolean } };
  /** Saves the GitHub write token, or forgets it when `token` is null. */
  saveGitHubWriteToken: {
    params: { project: string; token: string | null };
    result: { hasToken: boolean };
  };
  /** The project's shared skills and MCP servers (LLD-13). */
  setup: { params: { project: string }; result: SetupView };
  /**
   * Shares a SKILL.md-style text: front matter with a name and a
   * description, then markdown. Secrets in the body are removed first;
   * `removed` says how many. A skill of the same name is replaced.
   */
  shareSkill: {
    params: { project: string; text: string };
    result: { id: string; name: string; removed: number; replaced: boolean };
  };
  /** Shares an MCP server config. A config that holds a secret is refused, naming where. */
  shareMcpServer: {
    params: {
      project: string;
      name: string;
      description: string;
      transport: ServerTransportInput;
      env: string[];
    };
    result: { id: string; replaced: boolean };
  };
  /** Removes a shared skill or server. Only its author and the project's creator may. */
  removeSetup: { params: { project: string; id: string }; result: { id: string } };
};

/** A method name. */
export type Method = keyof Api;

/**
 * Whether each method changes anything. A tab never resends a write after
 * the tab that owns the worker changes, because the old worker may already
 * have run it. `satisfies` makes every new method pick one.
 */
export const METHOD_KINDS = {
  hello: "read",
  overview: "read",
  templates: "read",
  createProject: "write",
  copySample: "write",
  header: "read",
  brief: "read",
  visit: "write",
  ask: "read",
  decision: "read",
  decisions: "read",
  facts: "read",
  recordDecision: "write",
  check: "read",
  reaffirmDecision: "write",
  remember: "write",
  workItems: "read",
  board: "read",
  milestones: "read",
  boardItem: "read",
  openWorkItem: "write",
  closeWorkItem: "write",
  createTask: "write",
  setTaskStatus: "write",
  tasks: "read",
  claim: "write",
  release: "write",
  timeline: "read",
  timelineAt: "read",
  diff: "read",
  exportProject: "read",
  importProject: "write",
  renameMe: "write",
  invite: "write",
  join: "write",
  setSyncPaused: "write",
  setRelayUrl: "write",
  assistant: "read",
  saveAssistant: "write",
  clearAssistant: "write",
  ollamaModels: "read",
  checkAssistant: "read",
  assistantStart: "write",
  assistantCancel: "write",
  assistantRespond: "write",
  sources: "read",
  importGitHub: "write",
  cancelSourceImport: "write",
  removeSource: "write",
  updates: "read",
  decideUpdate: "write",
  sendUpdate: "write",
  githubWriteToken: "read",
  saveGitHubWriteToken: "write",
  setup: "read",
  shareSkill: "write",
  shareMcpServer: "write",
  removeSetup: "write",
} as const satisfies Record<Method, "read" | "write">;

/**
 * The version of these messages. Tabs of different versions share one
 * worker's lock, so the owner refuses a request from another version and the
 * page asks the person to reload their other windows. Bump it on any change
 * to Api, Reply, or Notice that an older tab could misread.
 */
export const PROTOCOL_VERSION = 15;

/** The params of a method. */
export type Params<M extends Method> = Api[M]["params"];

/** The result of a method. */
export type Result<M extends Method> = Api[M]["result"];

/** A request the worker receives. */
export type Request<M extends Method = Method> = { id: number; method: M; params: Params<M> };

/** Error codes the worker sends, so the page can say what went wrong without guessing. */
export const ERROR_CODES = [
  "not-found",
  "invalid",
  "unavailable",
  "storage-locked",
  "conflict",
  "version-mismatch",
  "internal",
] as const;

/** One of ERROR_CODES. */
export type ErrorCode = (typeof ERROR_CODES)[number];

/** The worker's answer to one request. */
export type Reply =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: ErrorCode; message: string } };

/** Something the worker tells every tab without being asked. */
export type Notice =
  | { kind: "changed"; project: string; at: number }
  | { kind: "sync"; project: string; status: ProjectSyncView }
  | { kind: "settings"; settings: SyncSettings }
  | { kind: "loading"; project: string; phase: "opening" | "building" | "ready" }
  /** One update of a built-in assistant session, in the agent view's shape. */
  | { kind: "assistant"; session: string; update: SessionUpdate }
  /** How far a source's import is, or null when it has ended. */
  | { kind: "source"; project: string; repo: string; progress: SourceProgress | null };

/** Any message from the worker. */
export type WorkerMessage = { type: "reply"; reply: Reply } | { type: "notice"; notice: Notice };
