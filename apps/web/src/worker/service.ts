// Everything the worker does, behind the typed API in shared/protocol. The
// service takes its storage, model, and stubs as dependencies, so the same
// code runs in the browser worker (OPFS) and in tests (in-memory stores).

import {
  type DeviceKeys,
  type EventBody,
  type EventKind,
  EventValidationError,
  type GraphStore,
  GraphStoreError,
  generateDeviceKeys,
  isClockPlausible,
  loadDeviceKeys,
  MAX_NAME_LENGTH,
  MAX_SHARED_MCP_SERVERS,
  MAX_SHARED_SKILLS,
  MAX_SKILL_BYTES,
  MAX_TEXT_LENGTH,
  memberIdOf,
  OPEN_UPDATE_PROPOSAL_STATES,
  type Projector,
  parseHlc,
  relayOrigin,
  type SecretStore,
  SOURCE_KINDS,
  saveDeviceKeys,
  sha256Hex,
  TASK_STATUSES,
  type TaskStatus,
  UPDATE_DECISIONS,
  type UpdateDecision,
} from "@commons/core";
import {
  mcpServerSharedBody,
  parseSkillFile,
  SetupError,
  skillSharedBody,
} from "@commons/core/setup";
import { EVENT_LOG_EXTENSION, HOUR_MS, readEventLog } from "@commons/core/snapshots";
import {
  automaticUpdateProposal,
  openUpdateProposals,
  UpdateNotApprovedError,
} from "@commons/core/sources";
import {
  checkGitHubToken,
  checkGitHubWriteToken,
  GitHubImportError,
  importGitHub,
  parseGitHubRepo,
  repoFullName,
  sendGitHubUpdate,
} from "@commons/core/sources/github";
import type { SocketFactory } from "@commons/core/sync";
import { CheckInputError } from "@commons/core/tools";
import {
  BUILT_IN_TEMPLATES,
  DECISIONS_SECTION,
  readProjectView,
  sectionsOf,
  TASKS_SECTION,
  type Template,
  WEEK_MS,
} from "@commons/core/work";
import { MAX_PROMPT_LENGTH, MODEL_ID_PATTERN, modelOf, PROVIDER_INFO } from "../shared/assistant";
import type {
  AssistantProvider,
  AssistantSettings,
  Brief,
  ConnectionCheck,
  DecisionCard,
  DecisionDetail,
  DisagreementView,
  ErrorCode,
  Hello,
  Me,
  Method,
  Notice,
  Overview,
  Params,
  Persistence,
  ProjectAt,
  ProjectHeader,
  Result,
  SourceConnection,
  TaskCard,
  TemplateSummary,
  Timeline,
  UpdateSendView,
  UpdatesView,
  WorkItemDetail,
} from "../shared/protocol";
import { ASSISTANT_PROVIDERS } from "../shared/protocol";
import { SAMPLE_EDITION } from "../shared/sample";
import { localDayBefore, localHourStart } from "../shared/time";
import {
  askProject,
  embedMissing,
  keywordsOnly,
  SEMANTIC_LOADING_NOTE,
  SEMANTIC_TIMEOUT_NOTE,
  SEMANTIC_WAIT_MS,
  VECTOR_INDEX_STATEMENTS,
} from "./ask";
import {
  ASSISTANT_AGENT,
  type AssistantDeps,
  AssistantSessions,
  MAX_RUNNING_SESSIONS,
  SESSION_ID_PATTERN,
} from "./assistant/sessions";
import { boardItem, boardView, milestoneRows, sourceUpdates } from "./board";
import { chainFromHead } from "./chain";
import { changeLines } from "./changes";
import { checkView } from "./check";
import type { Embedder } from "./embedder";
import {
  AT_CACHE_SIZE,
  EVENT_WINDOW,
  MAX_OPEN_STORES,
  MAX_PROJECT_FILE_BYTES,
  MAX_QUESTION_LENGTH,
} from "./limits";
import {
  atTime,
  claimView,
  type ProjectGraph,
  ProjectStore,
  personOf,
  readGraph,
  WriteError,
} from "./project";
import { ProjectFileError, type ProjectFileFormat, projectFileName } from "./projectFile";
import {
  emptyRegistry,
  type ProjectRecord,
  RegistryCorruptError,
  type RegistryData,
  type RegistryStorage,
  withDefaultName,
} from "./registry";
import { SAMPLE_COPY_NAME_SUFFIX, sampleCopyEvents } from "./sampleCopy";
import { type AssistantSkill, assistantSkills, canRemoveSetup, setupView } from "./setup";
import {
  connectionOf,
  type GitHubDeps,
  githubTokenSecret,
  importKey,
  sameRepo,
  summaryOf,
} from "./sources";
import type { SummarySource } from "./stubs";
import { DEFAULT_RELAY_URL, InviteError, SyncHub, type SyncPlace } from "./sync/syncHub";
import { githubWriteTokenSecret, SendLimiter, updateRows } from "./updates";

/** One day, in milliseconds: 24 of snapshots' HOUR_MS. */
export const DAY_MS = 24 * HOUR_MS;

/** What an API key may hold: printable ASCII with no spaces, so it fits in a request header. */
export const API_KEY_PATTERN = /^[\x21-\x7e]+$/;

/** The secret the optional assistant's API key is stored under. */
export const ASSISTANT_KEY_SECRET = "assistant-api-key";

/** The longest API key the settings accept. */
export const MAX_API_KEY_LENGTH = 512;

/** The template a new project starts from when none is picked. */
export const DEFAULT_TEMPLATE = "simple";

/** The source of a section a person writes in a work item. */
const SECTION_SOURCE_PREFIX = "Written in Commons by";

/** The shape of `data/sample-events.json`, as far as the worker needs it. */
export type SampleData = {
  project: { id: string; name: string; goal: string; creator: string };
  events: unknown[];
};

/** A store the service opened, and how to free it. */
export type OpenedStore = { store: GraphStore; close(): void };

/** What the service needs from its host. */
export type ServiceDeps = {
  /** Opens (or creates) the durable store with this name: `opfs://<name>` in the browser. */
  openStore(name: string): Promise<OpenedStore>;
  /** The names of every durable store, so a lost project list can be rebuilt. */
  listStores(): Promise<string[]>;
  /** Deletes a durable store and its sync store, after a project failed to be added. */
  deleteStore(name: string): Promise<void>;
  /** A fresh, empty in-memory store, for past hours. */
  memoryStore(): OpenedStore;
  /** Where a project's sync store lives, by its store name. */
  syncPlace(name: string): Promise<SyncPlace>;
  /** How sync opens a WebSocket. The browser's by default; tests pass their own. */
  socket?: SocketFactory;
  /** The longest wait between reconnects, in ms. Tests shorten it. */
  reconnectMaxMs?: number;
  /**
   * The relay a device uses until the person picks one: the hosted relay
   * unless the build or the tests name another, so tests never reach it.
   */
  defaultRelayUrl?: string;
  registry: RegistryStorage;
  secrets: SecretStore;
  embedder: Embedder;
  loadSample(): Promise<SampleData>;
  persist(): Promise<Persistence>;
  notify(notice: Notice): void;
  now(): number;
  projectFile: ProjectFileFormat;
  summaries: SummarySource;
  /** How the built-in assistant reaches its providers (LLD-09). */
  assistant: AssistantDeps;
  /** How a GitHub import reaches https://api.github.com (LLD-10). */
  github: GitHubDeps;
  /** The most events one project may hold. EVENT_WINDOW unless a test sets a smaller one. */
  eventWindow?: number;
};

/** An error with a code the page can act on. */
export class ServiceError extends Error {
  override readonly name = "ServiceError";
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

/** How many random bytes a new project id has. */
export const PROJECT_ID_BYTES = 16;

/**
 * A random project id: base64url of 16 random bytes, never starting with "-",
 * as the daemon makes them. LLD-04 replaces local ids with ones derived from
 * the project's first relay manifest when it adds sync.
 */
export function randomProjectId(): string {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(PROJECT_ID_BYTES));
    const id = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    if (!id.startsWith("-")) {
      return id;
    }
  }
}

/** The prefix of every project store's name. */
export const STORE_PREFIX = "p-";

/** Whether an engine error means another worker holds the store. */
export function isStorageLocked(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).includes("locked");
}

/** A template as the screens need it. */
export function templateSummary(template: Template): TemplateSummary {
  return {
    id: template.id,
    name: template.name,
    sections: template.workItemSections.filter(
      (section) => section !== TASKS_SECTION && section !== DECISIONS_SECTION,
    ),
    rules: template.rules.map((rule) => (rule.kind === "guide" ? rule.text : rule.reason)),
  };
}

/** The durable store name for a project: a hash, so any valid project id fits Relate's name rule. */
export async function storeNameOf(project: string): Promise<string> {
  return `${STORE_PREFIX}${(await sha256Hex(project)).slice(0, 40)}`;
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ServiceError("invalid", `${field} is required.`);
  }
  if (value.length > max) {
    throw new ServiceError("invalid", `${field} is longer than ${max} characters.`);
  }
  return value.trim();
}

const STATUS_ORDER: Record<TaskStatus, number> = { doing: 0, blocked: 1, todo: 2, done: 3 };

function byStatus(a: TaskCard, b: TaskCard): number {
  return STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.title.localeCompare(b.title);
}

/** The worker's service. Create it with `CommonsService.start`. */
export class CommonsService {
  readonly #deps: ServiceDeps;
  #registry: RegistryData;
  readonly #me: { id: string };
  readonly #hub: SyncHub;
  readonly #open = new Map<string, Promise<ProjectStore>>();
  // The visit each project's brief compares against in this worker's lifetime.
  readonly #briefSince = new Map<string, number | null>();
  readonly #atCache = new Map<string, ProjectAt>();
  // Each project's change count in this worker, so cached home-page answers know when they're stale.
  readonly #versions = new Map<string, number>();
  readonly #overviewCache = new Map<string, { version: number; data: ProjectOverview }>();
  // Requests running now. Stores close only between requests.
  #inFlight = 0;
  #persistence: Persistence;
  readonly #sessions: AssistantSessions;
  // The GitHub imports running now, by project and repo, so Cancel can stop one.
  readonly #imports = new Map<string, AbortController>();
  // The proposed updates this worker is sending now, by project and proposal.
  readonly #sending = new Set<string>();
  readonly #sendLimiter = new SendLimiter();
  // Whether a copy of the sample is being made now: one at a time.
  #copying = false;
  // Loads the model and embeds what has no embedding yet. Ask answers by
  // keywords until it is done, and waits for it only when asked to, for at
  // most SEMANTIC_WAIT_MS.
  #modelTask: Promise<void> = Promise.resolve();
  #modelDone = false;
  #model: { available: boolean; note: string | null } = {
    available: false,
    note: "Loading the search model.",
  };

  private constructor(
    deps: ServiceDeps,
    registry: RegistryData,
    me: { id: string },
    keys: DeviceKeys,
    persistence: Persistence,
  ) {
    this.#deps = deps;
    this.#registry = registry;
    this.#me = me;
    this.#persistence = persistence;
    this.#hub = new SyncHub({
      secrets: deps.secrets,
      syncPlace: deps.syncPlace,
      relayUrl: () => this.#relayUrl(),
      relayAllowed: () => this.#relayAllowed(),
      paused: () => this.#registry.syncPaused === true,
      notify: deps.notify,
      ...(deps.socket === undefined ? {} : { socket: deps.socket }),
      ...(deps.reconnectMaxMs === undefined ? {} : { reconnectMaxMs: deps.reconnectMaxMs }),
      now: deps.now,
      device: keys,
      member: me.id,
    });
    this.#sessions = new AssistantSessions(
      deps.assistant,
      (session, update) => deps.notify({ kind: "assistant", session, update }),
      deps.now,
    );
  }

  /**
   * Opens a synced project's sync. If it can't open, the project still
   * opens to read but takes no writes: a write would never be sealed, so
   * teammates would never get it. Every place that opens sync goes through here.
   */
  async #openSync(record: ProjectRecord, opened: Promise<ProjectStore>): Promise<void> {
    let store: ProjectStore | undefined;
    try {
      store = await opened;
      await this.#hub.open(record, store, await storeNameOf(record.id), this.#registry.myName);
    } catch (error) {
      this.#syncFailed(record.id, store, error);
    }
  }

  #relayUrl(): string {
    return this.#registry.relayUrl ?? this.#defaultRelayUrl();
  }

  // A relay an older build saved may be one this build's policy blocks.
  // Sync then stops with a message; it never switches relays by itself.
  #relayAllowed(): boolean {
    const saved = this.#registry.relayUrl;
    return saved === null || saved === undefined || isRelayUrl(saved, this.#defaultRelayUrl());
  }

  #defaultRelayUrl(): string {
    return this.#deps.defaultRelayUrl ?? DEFAULT_RELAY_URL;
  }

  #syncSettings() {
    return {
      relayUrl: this.#relayUrl(),
      defaultRelayUrl: this.#defaultRelayUrl(),
      paused: this.#registry.syncPaused === true,
    };
  }

  /**
   * Starts the service: loads or creates this device's keys and registry,
   * asks the browser to keep storage, and creates the sample project on the
   * first run. The embedding model loads in the background.
   */
  static async start(deps: ServiceDeps): Promise<CommonsService> {
    let keys = await loadDeviceKeys(deps.secrets);
    if (keys === undefined) {
      keys = await generateDeviceKeys();
      await saveDeviceKeys(deps.secrets, keys);
    }
    const me = { id: await memberIdOf(keys.sign.publicKey) };
    let registry: RegistryData;
    try {
      registry = withDefaultName(knownProvider((await deps.registry.load()) ?? emptyRegistry()));
    } catch (error) {
      if (!(error instanceof RegistryCorruptError)) {
        throw error;
      }
      await deps.registry.setAside?.();
      registry = await recoverRegistry(deps);
      await deps.registry.save(registry);
    }
    const persistence = await deps.persist();
    const service = new CommonsService(deps, registry, me, keys, persistence);
    if (!registry.sampleCreated) {
      await service.#createSample();
    } else if ((registry.sampleEdition ?? 1) < SAMPLE_EDITION) {
      await service.#replaceSample();
    }
    service.#modelTask = service
      .#track(() => service.#loadModel())
      .finally(() => {
        service.#modelDone = true;
      });
    return service;
  }

  /** Stops every project's sync, as when the worker ends. */
  stop(): void {
    this.#hub.closeAll();
  }

  get me(): Me {
    return { id: this.#me.id, name: this.#registry.myName };
  }

  /** Runs one request. Throws ServiceError for anything the page should show. */
  async handle<M extends Method>(method: M, params: Params<M>): Promise<Result<M>> {
    if (!Object.hasOwn(this.#handlers, method)) {
      throw new ServiceError("invalid", "Unknown request.");
    }
    const handler = this.#handlers[method] as (params: Params<M>) => Promise<Result<M>>;
    return this.#track(() => handler(params));
  }

  /** How many project stores are open now. */
  get openStores(): number {
    return this.#open.size;
  }

  // Runs `work` as one request. When the last running request ends, the least
  // recently used stores close until at most MAX_OPEN_STORES stay open.
  async #track<T>(work: () => Promise<T>): Promise<T> {
    this.#inFlight++;
    try {
      return await work();
    } finally {
      this.#inFlight--;
      if (this.#inFlight === 0) {
        await this.#closeExtraStores();
      }
    }
  }

  // Inside a request that opens one project after another (the model's
  // first pass, the home page, a rename): close the extra stores between
  // projects when nothing else is running, so the cap holds there too.
  async #betweenProjects(): Promise<void> {
    if (this.#inFlight <= 1) {
      await this.#closeExtraStores();
    }
  }

  async #closeExtraStores(): Promise<void> {
    while (this.#open.size > MAX_OPEN_STORES) {
      const [oldest, opened] = this.#open.entries().next().value as [string, Promise<ProjectStore>];
      this.#open.delete(oldest);
      this.#hub.close(oldest);
      try {
        (await opened).close();
      } catch {
        // It failed to open, so there is nothing to close.
      }
    }
  }

  readonly #handlers: { [M in Method]: (params: Params<M>) => Promise<Result<M>> } = {
    hello: async () => this.#hello(),
    overview: async ({ now }) => this.#overview(now),
    // The default template comes first, so the page can preselect it without a copy of its id.
    templates: async () =>
      [...BUILT_IN_TEMPLATES]
        .sort((a, b) => Number(b.id === DEFAULT_TEMPLATE) - Number(a.id === DEFAULT_TEMPLATE))
        .map(templateSummary),
    createProject: async ({ name, goal, template }) => this.#createProject(name, goal, template),
    copySample: async () => this.#copySample(),
    header: async ({ project }) => this.#header(project),
    brief: async ({ project, now }) => this.#brief(project, now),
    visit: async ({ project, now }) => {
      const record = this.#record(project);
      if (!this.#briefSince.has(project)) {
        this.#briefSince.set(project, record.lastVisit);
      }
      record.lastVisit = now;
      await this.#saveRegistry();
      return {};
    },
    ask: async ({ project, question, wait }) => {
      const text = requireText(question, "A question", MAX_QUESTION_LENGTH);
      if (wait === true && !this.#modelDone) {
        await this.#modelOrTimeout();
      }
      const store = await this.#project(project);
      const graph = await store.graph(this.#deps.now());
      // Until the model and the first embedding pass are done, answer by
      // keywords at once: the model can take minutes on a slow network.
      const pending = !this.#modelDone;
      const embedder = this.#modelDone
        ? this.#deps.embedder
        : keywordsOnly(wait === true ? SEMANTIC_TIMEOUT_NOTE : SEMANTIC_LOADING_NOTE);
      const answer = await askProject(store.store, graph, embedder, text);
      return { ...answer, semanticPending: pending && wait !== true };
    },
    decision: async ({ project, id }) => this.#decision(project, id),
    decisions: async ({ project }) => {
      const graph = await (await this.#project(project)).graph(this.#deps.now());
      return [...graph.decisions.values()].sort((a, b) => b.at - a.at);
    },
    facts: async ({ project }) => {
      const graph = await (await this.#project(project)).graph(this.#deps.now());
      return [...graph.facts.values()].sort((a, b) => b.at - a.at);
    },
    recordDecision: async (params) => this.#recordDecision(params),
    check: async ({ project, decision }) => {
      const store = await this.#project(project);
      const graph = await store.graph(this.#deps.now());
      try {
        return await checkView(store.store, graph, decision === undefined ? {} : { decision });
      } catch (error) {
        if (error instanceof CheckInputError) {
          throw new ServiceError("not-found", error.message);
        }
        throw error;
      }
    },
    reaffirmDecision: async ({ project, decision, reason }) => {
      const store = await this.#project(project);
      const graph = await store.graph(this.#deps.now());
      if (!graph.decisions.has(decision)) {
        throw new ServiceError("not-found", "That decision isn't in this project.");
      }
      // A person says it still holds; core refuses this event from an agent.
      const id = await this.#write(store, "DecisionReaffirmed", {
        decision,
        reason: requireText(reason, "A reason", MAX_TEXT_LENGTH),
      });
      return { id };
    },
    remember: async ({ project, text, source, about, task, estimate }) => {
      const store = await this.#project(project);
      const ref = requireText(source?.ref, "A source", MAX_TEXT_LENGTH);
      if (!(SOURCE_KINDS as readonly string[]).includes(source?.kind)) {
        throw new ServiceError("invalid", "Pick the kind of source.");
      }
      const id = await this.#write(store, "FactAdded", {
        text: requireText(text, "The fact", MAX_TEXT_LENGTH),
        sources: [{ kind: source.kind as (typeof SOURCE_KINDS)[number], ref }],
        ...(about.length > 0 ? { about } : {}),
        ...(task === null ? {} : { task }),
        ...(estimate ? { estimate: true } : {}),
        scope: "project",
      });
      return { id };
    },
    workItems: async ({ project, now }) => this.#workItems(project, now),
    board: async ({ project, now }) => {
      const store = await this.#project(project);
      return boardView(store, await store.graph(now), now, this.me);
    },
    milestones: async ({ project }) => milestoneRows(await this.#project(project)),
    boardItem: async ({ project, id, now }) => {
      const store = await this.#project(project);
      const detail = await boardItem(store, await store.graph(now), id, this.me);
      if (detail === null) {
        throw new ServiceError("not-found", "That item isn't in this project.");
      }
      return detail;
    },
    openWorkItem: async ({ project, title, goal, sections }) => {
      const store = await this.#project(project);
      const allowed = new Set(this.#template(this.#record(project))?.sections ?? []);
      const filled = (sections ?? []).filter((section) => section.text.trim() !== "");
      for (const section of filled) {
        if (!allowed.has(section.heading)) {
          throw new ServiceError("invalid", "That section isn't in this project's template.");
        }
        requireText(section.text, section.heading, MAX_TEXT_LENGTH);
      }
      const trimmedGoal = typeof goal === "string" ? goal.trim() : "";
      const id = await this.#write(store, "WorkItemOpened", {
        title: requireText(title, "A title", MAX_NAME_LENGTH),
        ...(trimmedGoal === "" ? {} : { goal: requireText(goal, "The goal", MAX_TEXT_LENGTH) }),
      });
      // Each section is a fact about the work item, as LLD-08's sections are.
      for (const section of filled) {
        await this.#write(store, "FactAdded", {
          text: section.text.trim(),
          sources: [{ kind: "other", ref: `${SECTION_SOURCE_PREFIX} ${this.me.name}` }],
          workItem: id,
          section: section.heading,
          scope: "project",
        });
      }
      return { id };
    },
    closeWorkItem: async ({ project, workItem, moves }) => {
      const store = await this.#project(project);
      return { id: await this.#write(store, "WorkItemClosed", { workItem, moves }) };
    },
    createTask: async ({ project, title, workItem }) => {
      const store = await this.#project(project);
      const id = await this.#write(store, "TaskCreated", {
        title: requireText(title, "A title", MAX_NAME_LENGTH),
        workItem,
      });
      return { id };
    },
    setTaskStatus: async ({ project, task, status, note }) => {
      if (!(TASK_STATUSES as readonly string[]).includes(status)) {
        throw new ServiceError("invalid", "Unknown task status.");
      }
      const store = await this.#project(project);
      const trimmed = note?.trim() ?? "";
      const id = await this.#write(store, "TaskStatusChanged", {
        task,
        status,
        ...(trimmed === "" ? {} : { note: trimmed }),
      });
      await this.#proposeFor(store, task, status);
      return { id };
    },
    tasks: async ({ project, now }) => {
      const graph = await (await this.#project(project)).graph(now);
      return [...graph.tasks.values()].sort(byStatus);
    },
    claim: async ({ project, task, until }) => {
      const store = await this.#project(project);
      return { id: await this.#write(store, "Claimed", { task, until }) };
    },
    release: async ({ project, claim }) => {
      const store = await this.#project(project);
      return { id: await this.#write(store, "Released", { claim }) };
    },
    timeline: async ({ project }) => this.#timeline(project),
    timelineAt: async ({ project, at }) => this.#timelineAt(project, at),
    diff: async ({ project, from, to }) => {
      const store = await this.#project(project);
      const graph = await store.graph(this.#deps.now());
      const lo = Math.min(from, to);
      const hi = Math.max(from, to);
      return {
        from: lo,
        to: hi,
        // (lo, hi]: an event at `lo` is already in the project "as of" lo.
        changes: changeLines(
          await store.events(),
          graph,
          this.me,
          { from: lo + 1, to: hi + 1 },
          {
            includeTaskCreated: true,
          },
        ),
      };
    },
    exportProject: async ({ project }) => {
      const record = this.#record(project);
      const store = await this.#project(project);
      const events = (await store.events()).map(({ event }) => event);
      if (record.synced === true) {
        // The sealed event log (LLD-06): envelopes and key records, readable
        // only with the project key, so any member's device can merge it.
        const bytes = await this.#hub.export(project, await storeNameOf(project));
        return {
          fileName: projectFileName(record.name, EVENT_LOG_EXTENSION),
          bytes,
          eventCount: events.length,
        };
      }
      const bytes = this.#deps.projectFile.encode({
        project: { id: record.id, name: record.name, goal: record.goal, creator: record.creator },
        events,
      });
      return { fileName: projectFileName(record.name), bytes, eventCount: events.length };
    },
    importProject: async ({ bytes }) => this.#import(bytes),
    renameMe: async ({ name }) => {
      const next = requireText(name, "Your name", MAX_NAME_LENGTH);
      if (next === this.#registry.myName) {
        return this.me;
      }
      this.#registry = { ...this.#registry, myName: next };
      await this.#saveRegistry();
      for (const record of this.#registry.projects) {
        const store = await this.#project(record.id);
        await this.#write(store, "MemberAdded", { member: this.#me.id, name: next });
        await this.#betweenProjects();
      }
      return this.me;
    },
    invite: async ({ project, site }) => {
      const record = this.#record(project);
      await this.#project(project);
      try {
        return await this.#hub.invite(project, site, {
          creator: record.creator,
          name: record.name,
          goal: record.goal,
          template: record.template ?? DEFAULT_TEMPLATE,
        });
      } catch (error) {
        throw inviteFailure(error, "The invite couldn't be made. Try again in a moment.");
      }
    },
    join: async ({ link }) => this.#join(link),
    setSyncPaused: async ({ paused }) => {
      this.#registry = { ...this.#registry, syncPaused: paused };
      await this.#saveRegistry();
      await this.#hub.setPaused(paused);
      const settings = this.#syncSettings();
      this.#deps.notify({ kind: "settings", settings });
      return settings;
    },
    setRelayUrl: async ({ url }) => {
      const trimmed = url.trim();
      if (trimmed !== "" && !isRelayUrl(trimmed, this.#defaultRelayUrl())) {
        throw new ServiceError(
          "invalid",
          `This site can connect only to its own relay (${this.#defaultRelayUrl()}) or to a relay on this computer, at ws://127.0.0.1:<port>.`,
        );
      }
      // Stored as the URL parser writes it; the build's own relay is stored as "default".
      // isRelayUrl has checked it is exactly an origin, so this is the same value.
      const next =
        trimmed === "" || relayOrigin(trimmed) === relayOrigin(this.#defaultRelayUrl())
          ? null
          : relayOrigin(trimmed);
      const changed = next !== (this.#registry.relayUrl ?? null);
      this.#registry = { ...this.#registry, relayUrl: next };
      await this.#saveRegistry();
      if (changed) {
        // Every open synced project reconnects to the new relay now, one at a
        // time, so each is without sync only while it reopens. The stores stay
        // open, so a request running on one is not cut off.
        for (const project of this.#hub.openProjects()) {
          const record = this.#registry.projects.find((item) => item.id === project);
          const opened = this.#open.get(project);
          this.#hub.close(project);
          if (record !== undefined && opened !== undefined) {
            await this.#openSync(record, opened);
          }
        }
      }
      const settings = this.#syncSettings();
      this.#deps.notify({ kind: "settings", settings });
      return settings;
    },
    assistant: async () => this.#assistant(),
    saveAssistant: async ({ provider, key, model }) => this.#saveAssistant(provider, key, model),
    clearAssistant: async () => {
      // A running turn holds its own copy of the key, so removing the key stops it.
      this.#sessions.cancelAll();
      await this.#deps.secrets.delete(ASSISTANT_KEY_SECRET);
      this.#registry = { ...this.#registry, assistantProvider: null, assistantModel: null };
      await this.#saveRegistry();
      return this.#assistant();
    },
    ollamaModels: async () => this.#sessions.ollamaModels(),
    checkAssistant: async () => this.#checkAssistant(),
    assistantStart: async ({ project, session, prompt }) =>
      this.#assistantStart(project, session, prompt),
    assistantCancel: async ({ session }) => ({ cancelled: this.#sessions.cancel(session) }),
    assistantRespond: async ({ session, request, option }) => ({
      answered: this.#sessions.respond(String(session), String(request), String(option)),
    }),
    sources: async ({ project }) => this.#sources(project),
    importGitHub: async ({ project, repoUrl, token }) =>
      this.#importGitHub(project, repoUrl, token),
    cancelSourceImport: async ({ project, repo }) => {
      const running = this.#imports.get(importKey(project, String(repo)));
      running?.abort();
      return { cancelled: running !== undefined };
    },
    removeSource: async ({ project, repo }) => {
      const record = this.#record(project);
      const name = String(repo);
      // A running import stops first; what it wrote stays, like everything imported.
      this.#imports.get(importKey(project, name))?.abort();
      await this.#deps.secrets.delete(githubTokenSecret(project, name));
      record.sources = (record.sources ?? []).filter((source) => !sameRepo(source.repo, name));
      await this.#saveRegistry();
      return this.#sources(project);
    },
    updates: async ({ project }) => this.#updates(project),
    decideUpdate: async ({ project, proposal, decision }) =>
      this.#decideUpdate(project, String(proposal), decision),
    sendUpdate: async ({ project, proposal }) => this.#sendUpdate(project, String(proposal)),
    githubWriteToken: async ({ project }) => {
      this.#record(project);
      return { hasToken: await this.#hasWriteToken(project) };
    },
    saveGitHubWriteToken: async ({ project, token }) => {
      this.#record(project);
      const secret = githubWriteTokenSecret(project);
      const typed = typeof token === "string" ? token.trim() : "";
      if (typed === "") {
        await this.#deps.secrets.delete(secret);
        return { hasToken: false };
      }
      try {
        checkGitHubWriteToken(typed);
      } catch (error) {
        throw githubFailure(error);
      }
      const bytes = new TextEncoder().encode(typed);
      await this.#deps.secrets.put(secret, bytes);
      bytes.fill(0);
      return { hasToken: true };
    },
    setup: async ({ project }) => {
      const store = await this.#project(project);
      const graph = await store.graph(this.#deps.now());
      return setupView(
        store.projector,
        (id) => personOf(graph.names, id, this.me),
        this.#me.id,
        store.creator,
      );
    },
    shareSkill: async ({ project, text }) => this.#shareSkill(project, text),
    shareMcpServer: async (params) => this.#shareMcpServer(params),
    removeSetup: async ({ project, id }) => this.#removeSetup(project, String(id)),
  };

  // A skill shared from this browser (LLD-13): parsed, checked, and scrubbed
  // by core, as the daemon's `commons share skill` is, and named as the new
  // version of a skill of the same name.
  async #shareSkill(
    project: string,
    text: string,
  ): Promise<{ id: string; name: string; removed: number; replaced: boolean }> {
    if (typeof text !== "string" || text.length > MAX_SKILL_TEXT_LENGTH) {
      throw new ServiceError("invalid", `A skill is at most ${MAX_SKILL_BYTES / 1024} KB.`);
    }
    const store = await this.#project(project);
    const skill = setupChecked(() => parseSkillFile(text));
    const current = await store.projector.sharedSkills();
    const replaced = current.find((item) => item.name === skill.name);
    if (replaced === undefined && current.length >= MAX_SHARED_SKILLS) {
      throw new ServiceError(
        "invalid",
        `The project has ${MAX_SHARED_SKILLS} shared skills, the most it can have.`,
      );
    }
    const { body, removed } = setupChecked(() =>
      skillSharedBody({ ...skill, ...(replaced === undefined ? {} : { replaces: replaced.id }) }),
    );
    const id = await this.#write(store, "SkillShared", body);
    return { id, name: skill.name, removed, replaced: replaced !== undefined };
  }

  // An MCP server config shared from this browser. Core refuses one that
  // holds a secret, naming where. The browser never runs it.
  async #shareMcpServer(
    params: Params<"shareMcpServer">,
  ): Promise<{ id: string; replaced: boolean }> {
    const { project, name, description, transport, env } = params;
    const words = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((item) => typeof item === "string");
    if (
      typeof name !== "string" ||
      typeof description !== "string" ||
      !words(env) ||
      typeof transport !== "object" ||
      transport === null ||
      !(
        (transport.type === "stdio" &&
          typeof transport.command === "string" &&
          words(transport.args)) ||
        (transport.type === "http" && typeof transport.url === "string")
      )
    ) {
      throw new ServiceError("invalid", "Give a name, a description, and a command or a URL.");
    }
    const store = await this.#project(project);
    const current = await store.projector.sharedMcpServers();
    const replaced = current.find((item) => item.name === name);
    if (replaced === undefined && current.length >= MAX_SHARED_MCP_SERVERS) {
      throw new ServiceError(
        "invalid",
        `The project has ${MAX_SHARED_MCP_SERVERS} shared MCP servers, the most it can have.`,
      );
    }
    const body = setupChecked(() =>
      mcpServerSharedBody({
        name,
        description,
        transport:
          transport.type === "stdio"
            ? { type: "stdio", command: transport.command, args: [...transport.args] }
            : { type: "http", url: transport.url },
        env,
        ...(replaced === undefined ? {} : { replaces: replaced.id }),
      }),
    );
    const id = await this.#write(store, "McpServerShared", body);
    return { id, replaced: replaced !== undefined };
  }

  // Removes a shared skill or server. The Projector ignores a removal by
  // anyone but the version's author or the project's creator, so this
  // device refuses one before writing it.
  async #removeSetup(project: string, id: string): Promise<{ id: string }> {
    const store = await this.#project(project);
    const current = [
      ...(await store.projector.sharedSkills()),
      ...(await store.projector.sharedMcpServers()),
    ].find((item) => item.id === id);
    if (current === undefined) {
      throw new ServiceError("not-found", "That shared item isn't in this project.");
    }
    if (!canRemoveSetup(current.author, this.#me.id, store.creator)) {
      throw new ServiceError(
        "invalid",
        "Only the person who shared it, or the project's creator, can remove it.",
      );
    }
    return { id: await this.#write(store, "SetupRemoved", { target: id }) };
  }

  // The update Commons proposes when a linked task's status changes (LLD-12),
  // written right after the status change. The status change is saved
  // either way: a proposal that can't be written is only left out.
  async #proposeFor(store: ProjectStore, task: string, status: TaskStatus): Promise<void> {
    try {
      const body = await automaticUpdateProposal(store.projector, {
        task,
        status,
        author: this.#me.id,
      });
      if (body !== null) {
        await this.#write(store, "UpdateProposed", body);
      }
    } catch {
      // No proposal this time. A person or an agent can still propose it.
    }
  }

  async #hasWriteToken(project: string): Promise<boolean> {
    const token = await this.#deps.secrets.get(githubWriteTokenSecret(project));
    token?.fill(0);
    return token !== undefined;
  }

  async #updates(project: string): Promise<UpdatesView> {
    const store = await this.#project(project);
    const graph = await store.graph(this.#deps.now());
    const rows = await updateRows(store.projector, (id) => personOf(graph.names, id, this.me));
    return {
      rows,
      open: rows.filter((row) => OPEN_UPDATE_PROPOSAL_STATES.includes(row.state)).length,
      githubWriteToken: await this.#hasWriteToken(project),
    };
  }

  async #decideUpdate(
    project: string,
    id: string,
    decision: UpdateDecision,
  ): Promise<{ id: string }> {
    if (!(UPDATE_DECISIONS as readonly string[]).includes(decision)) {
      throw new ServiceError("invalid", "Approve or dismiss the update.");
    }
    const store = await this.#project(project);
    const proposal = await store.projector.updateProposal(id);
    if (proposal === null) {
      throw new ServiceError("not-found", "That proposed update isn't in this project.");
    }
    if (proposal.state !== "proposed") {
      throw new ServiceError("conflict", "Someone already decided this update.");
    }
    return { id: await this.#write(store, "UpdateDecided", { proposal: id, decision }) };
  }

  /**
   * Sends one approved GitHub update with this browser's write token, and
   * records what GitHub did. Before the send, a local claim keyed by the
   * proposal goes into the registry, so a worker that stopped mid-send, in
   * this tab or the next one to own the worker, sends again only as a
   * recovery: core's sender finds its comment by the marker and does not
   * post it twice. A `retry` records nothing and keeps the claim.
   */
  async #sendUpdate(project: string, id: string): Promise<UpdateSendView> {
    const record = this.#record(project);
    // The lock comes before the proposal is read, so a second click can't
    // read "approved" while the first send records its outcome.
    const key = `${project}\n${id}`;
    if (this.#sending.has(key)) {
      throw new ServiceError("conflict", "This update is sending now.");
    }
    this.#sending.add(key);
    try {
      const store = await this.#project(project);
      const proposal = await store.projector.updateProposal(id);
      if (proposal === null) {
        throw new ServiceError("not-found", "That proposed update isn't in this project.");
      }
      if (proposal.system !== "github") {
        throw new ServiceError("unavailable", "Waiting for a computer with the Notion connector.");
      }
      if (proposal.state !== "approved") {
        throw new ServiceError(
          "conflict",
          proposal.state === "proposed" ? "Approve the update first." : "This update is done.",
        );
      }
      const saved = await this.#deps.secrets.get(githubWriteTokenSecret(project));
      if (saved === undefined) {
        throw new ServiceError("unavailable", "Needs a write token. Add one in Settings, Sources.");
      }
      const token = new TextDecoder().decode(saved);
      saved.fill(0);
      if (!this.#sendLimiter.take(this.#deps.now())) {
        throw new ServiceError(
          "unavailable",
          "This browser sent the most updates it sends in a minute. Try again soon.",
        );
      }
      const recovering = (record.sendClaims ?? []).includes(id);
      if (!recovering) {
        record.sendClaims = [...(record.sendClaims ?? []), id];
        await this.#saveRegistry();
      }
      let result: Awaited<ReturnType<typeof sendGitHubUpdate>>;
      try {
        result = await sendGitHubUpdate({
          proposal,
          item: await store.projector.sourceItem(proposal.target),
          token,
          // Core's sender takes the browser's fetch type and calls it as GitHubDeps' Fetch.
          fetch: this.#deps.github.fetch as typeof fetch,
          recovering,
          ...(this.#deps.github.apiOrigin === undefined
            ? {}
            : { origin: this.#deps.github.apiOrigin }),
        });
      } catch (error) {
        if (error instanceof UpdateNotApprovedError) {
          throw new ServiceError("conflict", "Only an approved update is sent.");
        }
        throw githubFailure(error);
      }
      if (result.outcome === "retry") {
        return { outcome: "retry", detail: `${result.reason}. Nothing was recorded. Try again.` };
      }
      await this.#write(store, "UpdateSent", {
        proposal: id,
        outcome: result.outcome,
        ...(result.detail === undefined ? {} : { detail: result.detail }),
      });
      record.sendClaims = (record.sendClaims ?? []).filter((claimed) => claimed !== id);
      await this.#saveRegistry();
      return { outcome: result.outcome, detail: result.detail ?? null };
    } finally {
      this.#sending.delete(key);
    }
  }

  async #sources(project: string): Promise<SourceConnection[]> {
    const record = this.#record(project);
    const connections: SourceConnection[] = [];
    for (const source of record.sources ?? []) {
      const token = await this.#deps.secrets.get(githubTokenSecret(project, source.repo));
      token?.fill(0);
      connections.push(
        connectionOf(
          source,
          token !== undefined,
          this.#imports.has(importKey(project, source.repo)),
        ),
      );
    }
    return connections;
  }

  // Connects the repo if it isn't yet, and imports it. Only the worker sees
  // the token: it goes into the secret store and to https://api.github.com.
  async #importGitHub(
    project: string,
    repoUrl: string,
    token: string | null,
  ): Promise<SourceConnection> {
    const record = this.#record(project);
    let repo: string;
    const typed = typeof token === "string" ? token.trim() : "";
    try {
      repo = repoFullName(parseGitHubRepo(String(repoUrl)));
      if (typed !== "") {
        checkGitHubToken(typed);
      }
    } catch (error) {
      throw githubFailure(error);
    }
    const key = importKey(project, repo);
    if (this.#imports.has(key)) {
      throw new ServiceError("conflict", "This repo is importing now. Wait for it, or cancel it.");
    }
    const controller = new AbortController();
    this.#imports.set(key, controller);
    let source = (record.sources ?? []).find((known) => sameRepo(known.repo, repo));
    try {
      const store = await this.#project(project);
      // Removed while the project opened: nothing comes back.
      if (controller.signal.aborted) {
        throw new ServiceError("conflict", "The repo was removed.");
      }
      const secret = githubTokenSecret(project, repo);
      if (typed !== "") {
        const bytes = new TextEncoder().encode(typed);
        await this.#deps.secrets.put(secret, bytes);
        bytes.fill(0);
      }
      if (source === undefined) {
        source = { system: "github", repo, cursor: null, lastImport: null };
        record.sources = [...(record.sources ?? []), source];
        await this.#saveRegistry();
      }
      const connected = source;
      const saved = await this.#deps.secrets.get(secret);
      const savedToken = saved === undefined ? null : new TextDecoder().decode(saved);
      saved?.fill(0);
      const result = await importGitHub({
        repo,
        token: savedToken,
        via: "browser",
        fetch: this.#deps.github.fetch,
        signal: controller.signal,
        sink: {
          projected: (externalId) => store.projector.projectedSourceItem("github", externalId),
          skips: (externalId) => store.projector.skipsExternalId("github", externalId),
          write: async (body) => {
            await this.#write(store, "SourceItemSeen", body);
          },
          projectEvents: async () => (await store.counts()).events,
        },
        cursor: {
          load: async () => connected.cursor,
          save: async (cursor) => {
            connected.cursor = cursor;
            await this.#saveRegistry();
          },
        },
        onProgress: (progress) =>
          this.#deps.notify({ kind: "source", project, repo: connected.repo, progress }),
      });
      // GitHub's own case for the name, once it has answered.
      connected.repo = result.repo;
      connected.lastImport = summaryOf(result, this.#deps.now());
      await this.#saveRegistry();
    } catch (error) {
      throw githubFailure(error);
    } finally {
      this.#imports.delete(key);
      this.#deps.notify({ kind: "source", project, repo: source?.repo ?? repo, progress: null });
    }
    const stored = await this.#deps.secrets.get(githubTokenSecret(project, source.repo));
    stored?.fill(0);
    return connectionOf(source, stored !== undefined, false);
  }

  async #hello(): Promise<Hello> {
    return {
      me: this.me,
      persistence: this.#persistence,
      model: this.#model,
      sync: this.#syncSettings(),
      limits: {
        text: MAX_TEXT_LENGTH,
        name: MAX_NAME_LENGTH,
        question: MAX_QUESTION_LENGTH,
        fileBytes: MAX_PROJECT_FILE_BYTES,
      },
      hourMs: HOUR_MS,
    };
  }

  #template(record: ProjectRecord): TemplateSummary | null {
    const template = BUILT_IN_TEMPLATES.find((item) => item.id === record.template);
    return template === undefined ? null : templateSummary(template);
  }

  // Waits for the model task, or SEMANTIC_WAIT_MS, whichever ends first.
  async #modelOrTimeout(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.#modelTask,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SEMANTIC_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  async #loadModel(): Promise<void> {
    try {
      this.#model = await this.#deps.embedder.ready();
      if (!this.#model.available) {
        return;
      }
      for (const record of this.#registry.projects) {
        const store = await this.#project(record.id);
        await embedMissing(store.store, this.#deps.embedder);
        await this.#betweenProjects();
      }
    } catch {
      this.#model = { available: false, note: "The search model failed to load." };
    }
  }

  // Sync for a project couldn't open: its status says so, and the project
  // opens to read but takes no writes, since a write here would never be
  // sealed and teammates would never get it.
  #syncFailed(id: string, project: ProjectStore | undefined, error: unknown): void {
    this.#hub.failed(id, error);
    if (project !== undefined) {
      project.publisher = async () => {
        throw new WriteError(
          "Sync for this project couldn't start, so the change wasn't saved. Reload to try again.",
        );
      };
    }
  }

  async #assistant(): Promise<AssistantSettings> {
    const key = await this.#deps.secrets.get(ASSISTANT_KEY_SECRET);
    key?.fill(0);
    return {
      provider: this.#registry.assistantProvider,
      hasKey: key !== undefined,
      model: this.#registry.assistantModel ?? null,
    };
  }

  async #checkAssistant(): Promise<ConnectionCheck> {
    const provider = this.#registry.assistantProvider;
    if (provider === null) {
      throw new ServiceError("unavailable", "Save a provider first, then test it.");
    }
    let key = "";
    if (PROVIDER_INFO[provider].needsKey) {
      const bytes = await this.#deps.secrets.get(ASSISTANT_KEY_SECRET);
      if (bytes === undefined) {
        throw new ServiceError("unavailable", "Save a key first, then test it.");
      }
      key = new TextDecoder().decode(bytes);
      bytes.fill(0);
    }
    const model = modelOf(provider, this.#registry.assistantModel ?? null);
    return this.#sessions.checkConnection(provider, key, model);
  }

  async #saveAssistant(
    provider: AssistantProvider,
    key: string,
    model: string | null,
  ): Promise<AssistantSettings> {
    if (!(ASSISTANT_PROVIDERS as readonly string[]).includes(provider)) {
      throw new ServiceError("invalid", "Pick a provider.");
    }
    const picked = typeof model === "string" ? model.trim() : "";
    if (picked !== "" && !MODEL_ID_PATTERN.test(picked)) {
      throw new ServiceError(
        "invalid",
        "A model id has letters, digits, dots, dashes, underscores, or colons, such as claude-sonnet-5-5.",
      );
    }
    const trimmed = typeof key === "string" ? key.trim() : "";
    if (!PROVIDER_INFO[provider].needsKey) {
      // Ollama takes no key, so none is kept: the old provider's key goes with the switch. A
      // turn already running keeps its own copy and finishes; clearAssistant stops turns.
      await this.#deps.secrets.delete(ASSISTANT_KEY_SECRET);
    } else if (trimmed === "") {
      // Changing only the model keeps the saved key, but only for the provider it belongs to.
      const saved = await this.#deps.secrets.get(ASSISTANT_KEY_SECRET);
      saved?.fill(0);
      if (saved === undefined || this.#registry.assistantProvider !== provider) {
        throw new ServiceError("invalid", `Enter your ${PROVIDER_INFO[provider].label} API key.`);
      }
    } else {
      const checked = requireText(trimmed, "The key", MAX_API_KEY_LENGTH);
      if (!API_KEY_PATTERN.test(checked)) {
        throw new ServiceError(
          "invalid",
          "An API key has only letters, digits, and punctuation, with no spaces. Copy it again from the provider.",
        );
      }
      const bytes = new TextEncoder().encode(checked);
      await this.#deps.secrets.put(ASSISTANT_KEY_SECRET, bytes);
      bytes.fill(0);
    }
    this.#registry = {
      ...this.#registry,
      assistantProvider: provider,
      assistantModel: picked === "" ? null : picked,
    };
    await this.#saveRegistry();
    return this.#assistant();
  }

  async #assistantStart(
    project: string,
    session: string,
    prompt: string,
  ): Promise<{ session: string }> {
    if (typeof session !== "string" || !SESSION_ID_PATTERN.test(session)) {
      throw new ServiceError("invalid", "A session id is a UUID.");
    }
    const request = requireText(prompt, "A request", MAX_PROMPT_LENGTH);
    const record = this.#record(project);
    // The place is taken before anything awaits, so starts at once can't pass the limit together.
    const reservation = this.#sessions.reserve(session);
    if ("refused" in reservation) {
      throw reservation.refused === "conflict"
        ? new ServiceError("conflict", "That session is already running.")
        : new ServiceError(
            "unavailable",
            `The assistant runs at most ${MAX_RUNNING_SESSIONS} requests at once. Wait for one to finish.`,
          );
    }
    let key: string;
    let store: ProjectStore;
    let provider: AssistantProvider;
    let skills: AssistantSkill[];
    try {
      store = await this.#project(project);
      const chosen = this.#registry.assistantProvider;
      if (chosen === null) {
        throw new ServiceError("unavailable", "Set up the assistant in Settings to use it.");
      }
      provider = chosen;
      // The shared skills as the turn starts: a skill shared during the turn waits for the next one.
      const graph = await store.graph(this.#deps.now());
      skills = await assistantSkills(store.projector, (id) => personOf(graph.names, id, this.me));
      if (PROVIDER_INFO[chosen].needsKey) {
        const bytes = await this.#deps.secrets.get(ASSISTANT_KEY_SECRET);
        if (bytes === undefined) {
          throw new ServiceError("unavailable", "Add an API key in Settings to use the assistant.");
        }
        key = new TextDecoder().decode(bytes);
        bytes.fill(0);
      } else {
        // A keyless provider gets no key, even if one is stored: it never reads the secret.
        key = "";
      }
    } catch (error) {
      this.#sessions.release(reservation);
      throw error;
    }
    void this.#sessions.start(reservation, {
      session,
      project: { id: record.id, name: record.name, goal: record.goal, store, skills },
      prompt: request,
      provider,
      model: modelOf(provider, this.#registry.assistantModel ?? null),
      key,
      me: this.#me.id,
      write: (kind, body) => this.#write(store, kind, body, ASSISTANT_AGENT),
    });
    return { session };
  }

  async #saveRegistry(): Promise<void> {
    await this.#deps.registry.save(this.#registry);
  }

  #record(project: string): ProjectRecord {
    const record = this.#registry.projects.find((item) => item.id === project);
    if (record === undefined) {
      throw new ServiceError("not-found", "That project isn't on this device.");
    }
    return record;
  }

  #project(project: string): Promise<ProjectStore> {
    const record = this.#record(project);
    let opened = this.#open.get(project);
    if (opened === undefined) {
      opened = this.#openStore(record);
      opened.catch(() => this.#open.delete(project));
    }
    // Most recently used last, so the first entry is the one to close.
    this.#open.delete(project);
    this.#open.set(project, opened);
    return opened;
  }

  async #openStore(record: ProjectRecord): Promise<ProjectStore> {
    this.#deps.notify({ kind: "loading", project: record.id, phase: "opening" });
    let opened: OpenedStore;
    try {
      opened = await this.#deps.openStore(await storeNameOf(record.id));
    } catch (error) {
      if (isStorageLocked(error)) {
        throw new ServiceError(
          "storage-locked",
          "Another Commons window holds this project's storage. Close it and reload.",
        );
      }
      throw error;
    }
    const { store } = opened;
    let project: ProjectStore;
    try {
      for (const statement of VECTOR_INDEX_STATEMENTS) {
        await store.run(statement);
      }
      project = await ProjectStore.open({
        id: record.id,
        creator: record.creator,
        store,
        me: this.me,
        now: this.#deps.now,
        close: opened.close,
      });
      if (record.synced === true) {
        await this.#openSync(record, Promise.resolve(project));
      }
      // The store keeps the project's name, so a lost project list can be rebuilt from it.
      await store.run(
        "MATCH (p:Project) SET p.name = $name, p.goal = $goal, p.sample = $sample, " +
          "p.template = $template, p.imported = $imported",
        {
          name: record.name,
          goal: record.goal,
          sample: record.sample,
          template: record.template ?? null,
          imported: record.imported === true,
        },
      );
    } catch (error) {
      opened.close();
      throw error;
    }
    this.#deps.notify({ kind: "loading", project: record.id, phase: "ready" });
    return project;
  }

  async #write<K extends EventKind>(
    store: ProjectStore,
    kind: K,
    body: EventBody<K>,
    agent?: string,
  ): Promise<string> {
    const window = this.#deps.eventWindow ?? EVENT_WINDOW;
    if ((await store.counts()).events >= window) {
      throw new ServiceError(
        "unavailable",
        `This project has ${window.toLocaleString("en-US")} events, the most this browser keeps.`,
      );
    }
    let id: string;
    try {
      id = await store.write(kind, body, agent === undefined ? {} : { agent });
    } catch (error) {
      throw writeFailure(error);
    }
    this.#changed(store.id);
    // The event is stored. Embedding is best effort and never fails the write.
    try {
      await embedMissing(store.store, this.#deps.embedder);
    } catch {
      // Search finds the new item by keywords until the next embedding pass.
    }
    return id;
  }

  #changed(project: string): void {
    this.#versions.set(project, (this.#versions.get(project) ?? 0) + 1);
    for (const key of this.#atCache.keys()) {
      if (key.startsWith(`${project}@`)) {
        this.#atCache.delete(key);
      }
    }
    this.#deps.notify({ kind: "changed", project, at: this.#deps.now() });
  }

  async #createSample(): Promise<void> {
    const sample = await this.#deps.loadSample();
    if (!this.#registry.projects.some((record) => record.id === sample.project.id)) {
      this.#registry.projects.push({
        id: sample.project.id,
        name: sample.project.name,
        goal: sample.project.goal,
        creator: sample.project.creator,
        sample: true,
        createdAt: this.#deps.now(),
        lastVisit: null,
      });
    }
    const store = await this.#project(sample.project.id);
    await store.applyAll(sample.events);
    this.#registry = { ...this.#registry, sampleCreated: true, sampleEdition: SAMPLE_EDITION };
    await this.#saveRegistry();
  }

  /**
   * Replaces an older edition of the sample with the current one. The sample
   * lives only on this device and never syncs, so its old store is deleted
   * and the current story applied fresh. A sample the person deleted stays
   * deleted.
   */
  async #replaceSample(): Promise<void> {
    const old = this.#registry.projects.find((record) => record.sample === true);
    if (old !== undefined) {
      const storeName = await storeNameOf(old.id);
      await this.#hub.forget(old.id, storeName).catch(() => undefined);
      await this.#deps.deleteStore(storeName);
      this.#registry.projects = this.#registry.projects.filter((record) => record.id !== old.id);
      await this.#createSample();
      return;
    }
    this.#registry = { ...this.#registry, sampleEdition: SAMPLE_EDITION };
    await this.#saveRegistry();
  }

  async #createProject(name: string, goal: string, template: string): Promise<{ id: string }> {
    const projectName = requireText(name, "A name", MAX_NAME_LENGTH);
    const trimmedGoal = typeof goal === "string" ? goal.trim() : "";
    if (trimmedGoal.length > MAX_TEXT_LENGTH) {
      throw new ServiceError("invalid", `The goal is longer than ${MAX_TEXT_LENGTH} characters.`);
    }
    const templateId = template === "" ? DEFAULT_TEMPLATE : template;
    if (!BUILT_IN_TEMPLATES.some((item) => item.id === templateId)) {
      throw new ServiceError("invalid", "Pick one of the templates.");
    }
    // A new project gets keys and a first manifest (LLD-05), so it can sync
    // and be shared. Its id is the hash of that manifest.
    const { id } = await this.#hub.create(storeNameOf);
    await this.#adding(
      {
        id,
        name: projectName,
        goal: trimmedGoal === "" ? null : trimmedGoal,
        creator: this.#me.id,
        sample: false,
        synced: true,
        template: templateId,
        createdAt: this.#deps.now(),
        lastVisit: null,
      },
      async (store) => {
        await this.#write(
          store,
          "MemberAdded",
          await this.#hub.ownMemberAdded(id, this.#registry.myName),
        );
      },
    );
    return { id };
  }

  /**
   * Makes a new synced project, owned by this device, with the sample's
   * story replayed in it (see sampleCopy). One copy is made at a time.
   */
  async #copySample(): Promise<{ id: string }> {
    if (this.#copying) {
      throw new ServiceError("conflict", "A copy of the sample is being made now.");
    }
    this.#copying = true;
    try {
      const sample = await this.#deps.loadSample();
      const { id } = await this.#hub.create(storeNameOf);
      await this.#adding(
        {
          id,
          name: `${sample.project.name} ${SAMPLE_COPY_NAME_SUFFIX}`,
          goal: sample.project.goal,
          creator: this.#me.id,
          sample: false,
          synced: true,
          createdAt: this.#deps.now(),
          lastVisit: null,
        },
        async (store) => {
          const events = await sampleCopyEvents({
            events: sample.events,
            project: id,
            member: this.#me.id,
            memberAdded: await this.#hub.ownMemberAdded(id, this.#registry.myName),
            now: this.#deps.now(),
          });
          for (const event of events) {
            try {
              await store.publish(event);
            } catch (error) {
              throw writeFailure(error);
            }
          }
          this.#changed(id);
          try {
            await embedMissing(store.store, this.#deps.embedder);
          } catch {
            // Search finds the copied items by keywords until the next embedding pass.
          }
        },
      );
      return { id };
    } finally {
      this.#copying = false;
    }
  }

  /**
   * Adds a project to the registry and runs `fill` on its new store. If the
   * store can't open or `fill` fails, the record comes off the list again,
   * so no project is left on Home that can't be opened.
   */
  async #adding(
    record: ProjectRecord,
    fill: (store: ProjectStore) => Promise<void>,
  ): Promise<void> {
    this.#registry.projects.push(record);
    try {
      await fill(await this.#project(record.id));
    } catch (error) {
      this.#registry.projects = this.#registry.projects.filter((item) => item.id !== record.id);
      const opened = this.#open.get(record.id);
      this.#open.delete(record.id);
      this.#hub.close(record.id);
      try {
        (await opened)?.close();
      } catch {
        // It never opened.
      }
      // Nothing of the failed project stays on disk, so recovery can't bring it back.
      const storeName = await storeNameOf(record.id);
      await this.#hub.forget(record.id, storeName).catch(() => undefined);
      await this.#deps.deleteStore(storeName).catch(() => undefined);
      throw error;
    }
    await this.#saveRegistry();
  }

  async #header(project: string): Promise<ProjectHeader> {
    const record = this.#record(project);
    const store = await this.#project(project);
    const graph = await store.graph(this.#deps.now());
    const counts = await store.counts();
    const members = [...graph.names.keys()].map((id) => personOf(graph.names, id, this.me));
    return {
      id: record.id,
      name: record.name,
      goal: record.goal,
      sample: record.sample,
      imported: record.imported === true,
      template: this.#template(record),
      sync: this.#hub.view(record.id),
      canInvite: this.#hub.canInvite(record.id),
      members: members.sort((a, b) => a.name.localeCompare(b.name)),
      eventCount: counts.events,
      lastChange: counts.last === null ? null : parseHlc(counts.last).ms,
      openUpdates: (await openUpdateProposals(store.projector)).length,
    };
  }

  #disagreements(graph: ProjectGraph, overlaps: Awaited<ReturnType<Projector["disagreements"]>>) {
    const person = (id: string) => personOf(graph.names, id, this.me);
    const views: DisagreementView[] = [];
    for (const { fact, contradicts } of graph.contradictions) {
      const a = graph.facts.get(fact);
      const b = graph.facts.get(contradicts);
      if (a !== undefined && b !== undefined) {
        views.push({ kind: "contradiction", a, b });
      }
    }
    for (const conflict of overlaps.supersessionConflicts) {
      const decision = graph.decisions.get(conflict.decision);
      const by = conflict.supersededBy.flatMap((id) => {
        const card = graph.decisions.get(id);
        return card === undefined ? [] : [card];
      });
      if (decision !== undefined) {
        views.push({ kind: "supersession", decision, by });
      }
    }
    for (const overlap of overlaps.claimOverlaps) {
      const task = graph.tasks.get(overlap.task);
      if (task !== undefined) {
        views.push({
          kind: "claims",
          task: { id: task.id, title: task.title },
          claims: overlap.claims.map((claim) => {
            const row = graph.claims.find((item) => item.id === claim.claim);
            return claimView(
              row ?? {
                id: claim.claim,
                task: overlap.task,
                member: claim.member,
                agent: null,
                at: 0,
                until: claim.until,
                released: false,
                ended: false,
              },
              person,
            );
          }),
        });
      }
    }
    return views;
  }

  async #brief(project: string, now: number): Promise<Brief> {
    const record = this.#record(project);
    const store = await this.#project(project);
    const header = await this.#header(project);
    const graph = await store.graph(now);
    // The brief only reads. The page calls `visit` once it shows the brief,
    // and this worker keeps comparing against the visit before that one.
    if (!this.#briefSince.has(project)) {
      this.#briefSince.set(project, record.lastVisit);
    }
    const lastVisit = this.#briefSince.get(project) ?? null;
    const latestDay = header.lastChange === null ? now : localDayBefore(header.lastChange);
    const events = await store.events();
    let since = lastVisit ?? latestDay;
    let changes = changeLines(
      events,
      graph,
      this.me,
      { from: since, to: Infinity },
      {
        includeTaskCreated: false,
      },
    );
    const firstVisit = lastVisit === null;
    if (changes.length === 0 && !firstVisit) {
      // Nothing new since the last visit: show the latest changes instead.
      since = latestDay;
      changes = changeLines(
        events,
        graph,
        this.me,
        { from: since, to: Infinity },
        {
          includeTaskCreated: false,
        },
      );
    }
    const overlaps = await store.projector.disagreements(now);
    const tasks = [...graph.tasks.values()];
    const openItems = [...graph.workItems.values()].filter((item) => item.status === "open");
    const openIds = new Set(openItems.map((item) => item.id));
    const openTasks = tasks.filter(
      (task) => task.status !== "done" && task.workItem !== null && openIds.has(task.workItem),
    );
    const person = (id: string) => personOf(graph.names, id, this.me);
    return {
      project: header,
      since,
      firstVisit,
      toCheck: await checkView(store.store, graph),
      changes,
      disagreements: this.#disagreements(graph, overlaps),
      liveClaims: graph.claims
        .filter((claim) => !claim.ended)
        .flatMap((claim) => {
          const task = graph.tasks.get(claim.task);
          return task === undefined
            ? []
            : [{ claim: claimView(claim, person), task: { id: task.id, title: task.title } }];
        }),
      openWork: {
        workItems: openItems.length,
        tasks: openTasks.length,
        blocked: openTasks.filter((task) => task.status === "blocked").length,
      },
    };
  }

  async #decision(project: string, id: string): Promise<DecisionDetail> {
    const store = await this.#project(project);
    const graph = await store.graph(this.#deps.now());
    const card = graph.decisions.get(id);
    if (card === undefined) {
      throw new ServiceError("not-found", "That decision isn't in this project.");
    }
    const cards = (ids: readonly string[]) =>
      ids.flatMap((other) => {
        const found = graph.decisions.get(other);
        return found === undefined ? [] : [found];
      });
    const replacedBy = [...graph.supersedes.entries()]
      .filter(([, old]) => old.includes(id))
      .map(([newer]) => newer);
    const workItemId = graph.decidedIn.get(id);
    const workItem = workItemId === undefined ? undefined : graph.workItems.get(workItemId);
    const basedOn = (graph.basedOn.get(id) ?? []).flatMap((fact) => {
      const found = graph.facts.get(fact);
      return found === undefined ? [] : [found];
    });
    return {
      ...card,
      workItem: workItem === undefined ? null : { id: workItem.id, title: workItem.title },
      replaces: cards(graph.supersedes.get(id) ?? []),
      replacedBy: cards(replacedBy).sort((a, b) => b.at - a.at),
      basedOn,
      chain: await chainFromHead(store.store, graph, id),
      flags: card.current ? (await checkView(store.store, graph, { decision: id })).flags : [],
    };
  }

  async #recordDecision(params: Params<"recordDecision">): Promise<{ id: string }> {
    const store = await this.#project(params.project);
    const graph = await store.graph(this.#deps.now());
    for (const old of params.supersedes) {
      if (!graph.decisions.has(old)) {
        throw new ServiceError("invalid", "The decision it replaces isn't in this project.");
      }
    }
    // A decision rests on facts, or on imported items such as the one `check` says changed.
    for (const fact of params.basedOn) {
      if (!graph.facts.has(fact) && (await store.projector.sourceItem(fact)) === null) {
        throw new ServiceError("invalid", "A fact it is based on isn't in this project.");
      }
    }
    const id = await this.#write(store, "DecisionMade", {
      choice: requireText(params.choice, "The decision", MAX_TEXT_LENGTH),
      reason: requireText(params.reason, "A reason", MAX_TEXT_LENGTH),
      ...(params.supersedes.length > 0 ? { supersedes: params.supersedes } : {}),
      ...(params.basedOn.length > 0 ? { basedOn: params.basedOn } : {}),
      ...(params.workItem === null ? {} : { workItem: params.workItem }),
    });
    return { id };
  }

  async #workItems(project: string, now: number): Promise<WorkItemDetail[]> {
    const store = await this.#project(project);
    const graph = await store.graph(now);
    const view = await readProjectView(store.projector, this.#me.id);
    const decisionsBy = new Map<string, DecisionCard[]>();
    for (const [decision, workItem] of graph.decidedIn) {
      const card = graph.decisions.get(decision);
      if (card !== undefined) {
        decisionsBy.set(workItem, [...(decisionsBy.get(workItem) ?? []), card]);
      }
    }
    return [...graph.workItems.values()]
      .map((item) => ({
        id: item.id,
        title: item.title,
        goal: item.goal,
        status: item.status,
        opened: item.opened,
        closed: item.closed,
        sections: sectionsOf(view, item.id).map(({ heading, fact }) => ({
          heading,
          text: fact.text,
        })),
        decisions: (decisionsBy.get(item.id) ?? []).sort((a, b) => b.at - a.at),
        tasks: [...graph.tasks.values()].filter((task) => task.workItem === item.id).sort(byStatus),
        continuedIn: (graph.continuedIn.get(item.id) ?? []).flatMap((next) => {
          const found = graph.workItems.get(next);
          return found === undefined ? [] : [{ id: found.id, title: found.title }];
        }),
      }))
      .sort(
        (a, b) => (a.status === b.status ? 0 : a.status === "open" ? -1 : 1) || b.opened - a.opened,
      );
  }

  /**
   * One project's part of the home page, cached until the project changes,
   * so the page never needs every store open. Nothing here depends on the
   * time; "this week" is applied when the page asks.
   */
  async #projectOverview(record: ProjectRecord): Promise<ProjectOverview> {
    const version = this.#versions.get(record.id) ?? 0;
    const cached = this.#overviewCache.get(record.id);
    if (cached !== undefined && cached.version === version) {
      return cached.data;
    }
    const store = await this.#project(record.id);
    const graph = await store.graph(this.#deps.now());
    const header = await this.#header(record.id);
    const tasks = [...graph.tasks.values()];
    const items = graph.workItems;
    const inOpen = (task: TaskCard) =>
      task.workItem !== null && items.get(task.workItem)?.status === "open";
    const openTasks = tasks.filter((task) => task.status !== "done" && inOpen(task));
    // Which agents wrote, never how often (tenet 4), read from the graph's nodes and claims.
    const agentRows = await store.store.run(
      "MATCH (n) WHERE n.agent IS NOT NULL AND n.author IS NOT NULL " +
        "RETURN DISTINCT n.author AS author, n.agent AS agent",
    );
    const claimAgentRows = await store.store.run(
      "MATCH (:Task)-[c:CLAIMED_BY]->(m:Member) WHERE c.agent IS NOT NULL " +
        "RETURN DISTINCT m.key AS author, c.agent AS agent",
    );
    const agents = new Map<string, { author: string; agent: string }>();
    for (const row of [...agentRows, ...claimAgentRows]) {
      const author = String(row.author);
      const agent = String(row.agent);
      agents.set(`${author}\u0000${agent}`, { author, agent });
    }
    const data: ProjectOverview = {
      project: {
        ...header,
        openWorkItems: [...items.values()].filter((item) => item.status === "open").length,
        openTasks: openTasks.length,
        blocked: openTasks.filter((task) => task.status === "blocked").length,
      },
      blocked: openTasks
        .filter((task) => task.status === "blocked")
        .map((task) => ({
          project: record.id,
          task,
          workItemTitle: task.workItem === null ? null : (items.get(task.workItem)?.title ?? null),
        })),
      decisions: [...graph.decisions.values()].map((decision) => ({
        project: record.id,
        projectName: record.name,
        decision,
      })),
      leftBehind: tasks.flatMap((task) => {
        const item = task.workItem === null ? undefined : items.get(task.workItem);
        return task.status !== "done" && item?.status === "closed"
          ? [{ project: record.id, projectName: record.name, workItemTitle: item.title, task }]
          : [];
      }),
      staleSummaries: (await this.#deps.summaries.stale(record.id)).map((stale) => ({
        project: record.id,
        projectName: record.name,
        ...stale,
      })),
      agents: [...agents.values()]
        .map(({ author, agent }) => ({
          member: personOf(graph.names, author, this.me),
          agent,
          project: record.id,
          projectName: record.name,
        }))
        .sort(
          (a, b) => a.member.name.localeCompare(b.member.name) || a.agent.localeCompare(b.agent),
        ),
      sources: await sourceUpdates(store, record),
    };
    this.#overviewCache.set(record.id, { version, data });
    return data;
  }

  async #overview(now: number): Promise<Overview> {
    const parts: ProjectOverview[] = [];
    for (const record of this.#registry.projects) {
      parts.push(await this.#projectOverview(record));
      await this.#betweenProjects();
    }
    const decisions = parts
      .flatMap((part) => part.decisions)
      .sort((a, b) => b.decision.at - a.decision.at);
    const thisWeek = decisions.filter((item) => item.decision.at >= now - WEEK_MS);
    // An item counts as new when its version reached the memory after the
    // last visit to its project. A project never visited has nothing new yet.
    const lastVisits = new Map(
      this.#registry.projects.map((record) => [record.id, record.lastVisit]),
    );
    const sources = parts
      .flatMap((part) => part.sources)
      .sort((a, b) => b.item.at - a.item.at || a.item.id.localeCompare(b.item.id));
    const sinceVisit = sources.filter((update) => {
      const visit = lastVisits.get(update.project) ?? null;
      return visit !== null && update.item.at > visit;
    });
    return {
      projects: parts
        .map((part) => part.project)
        .sort((a, b) => (b.lastChange ?? 0) - (a.lastChange ?? 0)),
      blocked: parts.flatMap((part) => part.blocked),
      decisionsThisWeek: thisWeek.length > 0 ? thisWeek : decisions.slice(0, RECENT_DECISIONS),
      decisionsWindow: thisWeek.length > 0 ? "week" : "recent",
      leftBehind: parts.flatMap((part) => part.leftBehind),
      staleSummaries: parts.flatMap((part) => part.staleSummaries),
      agents: parts.flatMap((part) => part.agents),
      fromSources: (sinceVisit.length > 0 ? sinceVisit : sources).slice(0, HOME_SOURCE_ITEMS),
      sourcesWindow: sinceVisit.length > 0 ? "since" : "recent",
    };
  }

  async #timeline(project: string): Promise<Timeline> {
    const events = await (await this.#project(project)).events();
    const hours = new Set<number>();
    for (const { event } of events) {
      const ms = parseHlc(event.hlc).ms;
      hours.add(localHourStart(ms, HOUR_MS));
    }
    const first = events[0];
    const last = events.at(-1);
    return {
      hourMs: HOUR_MS,
      first: first === undefined ? null : parseHlc(first.event.hlc).ms,
      last: last === undefined ? null : parseHlc(last.event.hlc).ms,
      activeHours: [...hours].sort((a, b) => a - b),
    };
  }

  /** The project as of `at`: a graph built from only the events up to then, in a fresh in-memory store. */
  async #timelineAt(project: string, at: number): Promise<ProjectAt> {
    const key = `${project}@${at}`;
    const cached = this.#atCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const record = this.#record(project);
    const live = await this.#project(project);
    const start = performance.now();
    const events = (await live.events())
      .filter(({ event }) => parseHlc(event.hlc).ms <= at)
      .map(({ event }) => event);
    const memory = this.#deps.memoryStore();
    let graph: ProjectGraph;
    try {
      const past = await ProjectStore.open({
        id: record.id,
        creator: record.creator,
        store: memory.store,
        me: this.me,
      });
      await past.applyAll(events);
      graph = atTime(
        await readGraph(past.store, past.projector, this.me, record.creator),
        at,
        this.me,
      );
    } finally {
      // A past hour's store holds a whole copy of the graph, so free it at once.
      memory.close();
    }
    const result: ProjectAt = {
      at,
      eventCount: events.length,
      decisions: [...graph.decisions.values()].sort((a, b) => b.at - a.at),
      tasks: [...graph.tasks.values()].sort(byStatus),
      facts: [...graph.facts.values()].sort((a, b) => b.at - a.at),
      workItems: [...graph.workItems.values()].map((item) => ({
        id: item.id,
        title: item.title,
        status: item.status,
      })),
      buildMs: Math.round(performance.now() - start),
    };
    this.#atCache.set(key, result);
    if (this.#atCache.size > AT_CACHE_SIZE) {
      const oldest = this.#atCache.keys().next().value;
      if (oldest !== undefined) {
        this.#atCache.delete(oldest);
      }
    }
    return result;
  }

  /**
   * Joins the project an invite link names. The project opens at once from
   * the invite's key and manifest chain; its first write, this device's
   * MemberAdded, goes up signed by the invite, and the rest of the project
   * arrives from the relay once an admin's device lets this one in.
   */
  async #join(link: string): Promise<{ id: string }> {
    let joined: Awaited<ReturnType<SyncHub["redeem"]>>;
    try {
      joined = await this.#hub.redeem(link, storeNameOf, async (project) => {
        const record = this.#registry.projects.find((item) => item.id === project);
        if (record === undefined) {
          return "new";
        }
        // A device that was never let in may use a fresh link from an admin.
        return record.synced === true &&
          !(await this.#hub.listed(project, await storeNameOf(project)))
          ? "waiting"
          : "member";
      });
    } catch (error) {
      throw inviteFailure(error, "This device couldn't join. Try the link again in a moment.");
    }
    const { id, details } = joined;
    if (details === null) {
      return { id };
    }
    const existing = this.#registry.projects.find((record) => record.id === id);
    if (existing !== undefined) {
      // A waiting device redeemed a new invite: open sync again with its key,
      // which writes a MemberAdded naming the new invite.
      this.#hub.close(id);
      const opened = this.#open.get(id);
      if (opened !== undefined) {
        await this.#openSync(existing, opened);
      }
      this.#changed(id);
      return { id };
    }
    const template = BUILT_IN_TEMPLATES.some((item) => item.id === details.template)
      ? { template: details.template as string }
      : {};
    await this.#adding(
      {
        id,
        name: requireText(details.name, "The project's name", MAX_NAME_LENGTH),
        goal: details.goal,
        creator: details.creator,
        sample: false,
        synced: true,
        ...template,
        createdAt: this.#deps.now(),
        lastVisit: null,
      },
      // Opening the store opens sync, which writes the invite-signed MemberAdded.
      async () => undefined,
    );
    this.#changed(id);
    return { id };
  }

  /** Merges a sealed `.commons` file into a synced project this device is a member of. */
  async #importSealed(bytes: Uint8Array, project: string): Promise<{ id: string; events: number }> {
    const record = this.#registry.projects.find((item) => item.id === project);
    if (record === undefined || record.synced !== true) {
      throw new ServiceError(
        "unavailable",
        "This file is sealed with the project's key. Join the project with its invite link first, then import the file to merge it.",
      );
    }
    const store = await this.#project(project);
    let applied: number;
    try {
      applied = await this.#hub.import(bytes, record, store, await storeNameOf(project));
    } catch (error) {
      throw new ServiceError(
        "invalid",
        error instanceof InviteError
          ? error.message
          : `The file couldn't be merged: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.#changed(project);
    return { id: project, events: applied };
  }

  async #import(bytes: Uint8Array): Promise<{ id: string; events: number }> {
    const sealed = await readEventLog(bytes).catch(() => undefined);
    if (sealed !== undefined) {
      return this.#importSealed(bytes, sealed.project);
    }
    let contents: ReturnType<ProjectFileFormat["decode"]>;
    try {
      contents = this.#deps.projectFile.decode(bytes);
    } catch (error) {
      if (error instanceof ProjectFileError) {
        throw new ServiceError("invalid", error.message);
      }
      throw error;
    }
    const { project } = contents;
    // The file's events are not signed yet (LLD-05 envelopes arrive with
    // sync), so anyone can write a file in any member's name. A file may
    // therefore only create a project this device doesn't have, never add to
    // one, and it may not speak as this device's member or from the future.
    if (this.#registry.projects.some((record) => record.id === project.id)) {
      throw new ServiceError(
        "conflict",
        "This project is already in this browser. A file can add to a project only if the project syncs.",
      );
    }
    const now = this.#deps.now();
    for (const event of contents.events as { author?: unknown; hlc?: unknown }[]) {
      if (event.author === this.#me.id) {
        throw new ServiceError(
          "invalid",
          "The file holds events in your name, so it can't be imported.",
        );
      }
      if (typeof event.hlc !== "string" || !isClockPlausible(event.hlc, now)) {
        throw new ServiceError("invalid", "The file holds an event dated in the future.");
      }
    }
    let applied = 0;
    let added: ProjectStore | undefined;
    await this.#adding(
      {
        id: project.id,
        name: project.name.trim(),
        goal: project.goal,
        creator: project.creator,
        sample: false,
        imported: true,
        createdAt: now,
        lastVisit: null,
      },
      async (store) => {
        applied = await store.applyAll(contents.events);
        added = store;
      },
    );
    this.#changed(project.id);
    try {
      if (added !== undefined) {
        await embedMissing(added.store, this.#deps.embedder);
      }
    } catch {
      // Best effort, as after a write.
    }
    return { id: project.id, events: applied };
  }
}

/** One project's part of the home page. */
type ProjectOverview = {
  project: Overview["projects"][number];
  blocked: Overview["blocked"];
  decisions: Overview["decisionsThisWeek"];
  leftBehind: Overview["leftBehind"];
  staleSummaries: Overview["staleSummaries"];
  agents: Overview["agents"];
  sources: Overview["fromSources"];
};

/** How many imported items the home page's "From your sources" lists. */
export const HOME_SOURCE_ITEMS = 5;

/** How many decisions the home page shows when none are from this week. */
export const RECENT_DECISIONS = 5;

/**
 * The error a failed write becomes. A refused event is the person's input;
 * Relate's retryable conflict, still there after every retry, is a conflict;
 * anything else is the engine's, so the page doesn't blame the input.
 */
/**
 * The longest SKILL.md text the worker reads: a skill's most bytes, with
 * room for its front matter. Longer text is refused before it is parsed.
 */
export const MAX_SKILL_TEXT_LENGTH = MAX_SKILL_BYTES + 2 * 1024;

/** Runs a core setup check, and turns its SetupError into an `invalid` reply with the same words. */
function setupChecked<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    throw error instanceof SetupError ? new ServiceError("invalid", error.message) : error;
  }
}

export function writeFailure(error: unknown): ServiceError {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof WriteError || error instanceof EventValidationError) {
    // The cause lets the assistant word the refusal by tool argument, as the daemon does.
    return new ServiceError("invalid", message, { cause: error });
  }
  if (error instanceof GraphStoreError && message.includes("Outdated")) {
    return new ServiceError(
      "conflict",
      "Another change to the same item got there first. Try again.",
    );
  }
  return new ServiceError("internal", `The change couldn't be saved: ${message}`);
}

/**
 * Rebuilds the project list from the stores themselves, after the list file
 * turned out unreadable. Each store records its project's id, creator, name,
 * and goal on its Project node.
 */
export async function recoverRegistry(deps: ServiceDeps): Promise<RegistryData> {
  const registry = emptyRegistry();
  for (const name of await deps.listStores()) {
    if (!name.startsWith(STORE_PREFIX)) {
      continue;
    }
    let opened: OpenedStore;
    try {
      opened = await deps.openStore(name);
    } catch {
      // One damaged store must not keep every other project out of reach.
      // It stays on disk, and comes back once it opens again.
      continue;
    }
    try {
      const rows = await opened.store.run(
        "MATCH (p:Project) RETURN p.id AS id, p.creator AS creator, p.name AS name, " +
          "p.goal AS goal, p.sample AS sample, p.template AS template, p.imported AS imported",
      );
      const row = rows[0];
      if (row === undefined || typeof row.id !== "string" || typeof row.creator !== "string") {
        continue;
      }
      registry.projects.push({
        id: row.id,
        creator: row.creator,
        name: typeof row.name === "string" ? row.name : "Recovered project",
        goal: typeof row.goal === "string" ? row.goal : null,
        sample: row.sample === true,
        // A store that doesn't say whether it was imported is treated as imported,
        // so a recovered project never loses its "not signed" label.
        ...(row.sample === true || row.imported === false ? {} : { imported: true }),
        ...(typeof row.template === "string" ? { template: row.template } : {}),
        createdAt: deps.now(),
        lastVisit: null,
      });
      if (row.sample === true) {
        registry.sampleCreated = true;
      }
    } finally {
      opened.close();
    }
  }
  return registry;
}

/** Whether a relay address is one sync can use: wss://, or ws:// to this computer. */
/**
 * Whether the worker's Content Security Policy lets it reach `url`: the
 * build's own relay, or a relay on this computer at `ws://127.0.0.1`. Any
 * other relay would be blocked by the browser, so it is refused here.
 */
export function isRelayUrl(url: string, buildRelay: string): boolean {
  // Read strictly (core's relayOrigin): exactly an origin, as typed.
  const origin = relayOrigin(url);
  if (origin === null) {
    return false;
  }
  const parsed = new URL(origin);
  return (
    (parsed.protocol === "ws:" && parsed.hostname === "127.0.0.1") ||
    origin === relayOrigin(buildRelay)
  );
}

/**
 * The error an invite problem becomes. The hub's own messages are for the
 * person; anything else gets `fallback`, so no internal text reaches the page.
 */
function inviteFailure(error: unknown, fallback: string): ServiceError {
  if (error instanceof InviteError) {
    return new ServiceError("unavailable", error.message);
  }
  if (error instanceof ServiceError) {
    return error;
  }
  return new ServiceError("internal", fallback);
}

// A connector's refusal, such as a classic token, as an error the page shows.
function githubFailure(error: unknown): unknown {
  return error instanceof GitHubImportError ? new ServiceError("invalid", error.message) : error;
}

/**
 * The registry with an assistant provider this build doesn't know turned off.
 * A registry saved by a newer build, then read by an older one (a stale tab,
 * a rollback), names a provider the older one can't call; the assistant is
 * then off until the person picks one. Nothing is written here, but the next
 * save of any setting stores the null, so the newer build's choice is gone
 * after that: failing closed costs the person one pick in Settings.
 */
export function knownProvider(registry: RegistryData): RegistryData {
  // A registry from before the assistant (#22) has no provider field at all: that is off too.
  const provider: unknown = registry.assistantProvider;
  return provider === null || (ASSISTANT_PROVIDERS as readonly unknown[]).includes(provider)
    ? registry
    : { ...registry, assistantProvider: null, assistantModel: null };
}
