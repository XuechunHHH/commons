// Everything the worker does, behind the typed API in shared/protocol. The
// service takes its storage, model, and stubs as dependencies, so the same
// code runs in the browser worker (OPFS) and in tests (in-memory stores).

import {
  type EventBody,
  type EventKind,
  type GraphStore,
  generateDeviceKeys,
  isClockPlausible,
  loadDeviceKeys,
  memberIdOf,
  type Projector,
  parseHlc,
  type SecretStore,
  saveDeviceKeys,
  sha256Hex,
  TASK_STATUSES,
  type TaskStatus,
} from "@commons/core";
import { HOUR_MS } from "@commons/core/snapshots";
import { readProjectView, sectionsOf, WEEK_MS } from "@commons/core/work";
import { MAX_PROMPT_LENGTH, MODEL_ID_PATTERN, modelOf, PROVIDER_INFO } from "../shared/assistant";
import type {
  AssistantProvider,
  AssistantSettings,
  Brief,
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
  TaskCard,
  Timeline,
  WorkItemDetail,
} from "../shared/protocol";
import { ASSISTANT_PROVIDERS } from "../shared/protocol";
import { askProject, embedMissing, VECTOR_INDEX_STATEMENTS } from "./ask";
import {
  ASSISTANT_AGENT,
  type AssistantDeps,
  AssistantSessions,
  MAX_RUNNING_SESSIONS,
  SESSION_ID_PATTERN,
} from "./assistant/sessions";
import { chainFromHead } from "./chain";
import { changeLines } from "./changes";
import type { Embedder } from "./embedder";
import { claimView, type ProjectGraph, ProjectStore, personOf, readGraph } from "./project";
import { ProjectFileError, type ProjectFileFormat, projectFileName } from "./projectFile";
import {
  emptyRegistry,
  type ProjectRecord,
  type RegistryData,
  type RegistryStorage,
} from "./registry";
import type { InviteService, SummarySource, SyncClient } from "./stubs";

/** One day, in milliseconds: 24 of snapshots' HOUR_MS. */
export const DAY_MS = 24 * HOUR_MS;

/** The secret the optional assistant's API key is stored under. */
export const ASSISTANT_KEY_SECRET = "assistant-api-key";

/** The longest API key the settings accept. */
export const MAX_API_KEY_LENGTH = 512;

/** The longest project name. Event names have the same limit. */
export const MAX_PROJECT_NAME_LENGTH = 200;

/** How many past hours the time slider keeps built. */
const AT_CACHE_SIZE = 12;

/** The shape of `data/sample-events.json`, as far as the worker needs it. */
export type SampleData = {
  project: { id: string; name: string; goal: string; creator: string };
  events: unknown[];
};

/** What the service needs from its host. */
export type ServiceDeps = {
  /** Opens (or creates) the durable store with this name: `opfs://<name>` in the browser. */
  openStore(name: string): Promise<GraphStore>;
  /** A fresh, empty in-memory store, for past hours. */
  memoryStore(): GraphStore;
  registry: RegistryStorage;
  secrets: SecretStore;
  embedder: Embedder;
  loadSample(): Promise<SampleData>;
  persist(): Promise<Persistence>;
  notify(notice: Notice): void;
  now(): number;
  projectFile: ProjectFileFormat;
  sync: SyncClient;
  invites: InviteService;
  summaries: SummarySource;
  /** How the built-in assistant reaches its providers (LLD-09). */
  assistant: AssistantDeps;
};

/** An error with a code the page can act on. */
export class ServiceError extends Error {
  override readonly name = "ServiceError";
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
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

/** The durable store name for a project: a hash, so any valid project id fits Relate's name rule. */
export async function storeNameOf(project: string): Promise<string> {
  return `p-${(await sha256Hex(project)).slice(0, 40)}`;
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

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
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
  readonly #open = new Map<string, Promise<ProjectStore>>();
  // The visit each project's brief compares against in this worker's lifetime.
  readonly #briefSince = new Map<string, number | null>();
  readonly #atCache = new Map<string, ProjectAt>();
  #persistence: Persistence;
  readonly #sessions: AssistantSessions;
  // Loads the model and embeds what has no embedding yet. Ask waits for it.
  #modelTask: Promise<void> = Promise.resolve();
  #model: { available: boolean; note: string | null } = {
    available: false,
    note: "Loading the search model.",
  };

  private constructor(
    deps: ServiceDeps,
    registry: RegistryData,
    me: { id: string },
    persistence: Persistence,
  ) {
    this.#deps = deps;
    this.#registry = registry;
    this.#me = me;
    this.#persistence = persistence;
    this.#sessions = new AssistantSessions(
      deps.assistant,
      (session, update) => deps.notify({ kind: "assistant", session, update }),
      deps.now,
    );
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
    const registry = (await deps.registry.load()) ?? emptyRegistry();
    const persistence = await deps.persist();
    const service = new CommonsService(deps, registry, me, persistence);
    if (!registry.sampleCreated) {
      await service.#createSample();
    }
    service.#modelTask = service.#loadModel();
    return service;
  }

  get me(): Me {
    return { id: this.#me.id, name: this.#registry.myName };
  }

  /** Runs one request. Throws ServiceError for anything the page should show. */
  async handle<M extends Method>(method: M, params: Params<M>): Promise<Result<M>> {
    const handler = this.#handlers[method] as (params: Params<M>) => Promise<Result<M>>;
    if (handler === undefined) {
      throw new ServiceError("invalid", "Unknown request.");
    }
    return handler(params);
  }

  readonly #handlers: { [M in Method]: (params: Params<M>) => Promise<Result<M>> } = {
    hello: async () => this.#hello(),
    overview: async ({ now }) => this.#overview(now),
    createProject: async ({ name, goal }) => this.#createProject(name, goal),
    header: async ({ project }) => this.#header(project, this.#deps.now()),
    brief: async ({ project, now }) => this.#brief(project, now),
    ask: async ({ project, question }) => {
      const text = requireText(question, "A question", 1000);
      await this.#modelTask;
      const store = await this.#project(project);
      const graph = await store.graph(this.#deps.now());
      return askProject(store.store, graph, this.#deps.embedder, text);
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
    remember: async ({ project, text, source, about, task, estimate }) => {
      const store = await this.#project(project);
      const ref = requireText(source?.ref, "A source", 10_000);
      if (!["file", "url", "command", "other"].includes(source?.kind)) {
        throw new ServiceError("invalid", "Pick the kind of source.");
      }
      const id = await this.#write(store, "FactAdded", {
        text: requireText(text, "The fact", 10_000),
        sources: [{ kind: source.kind as "file" | "url" | "command" | "other", ref }],
        ...(about.length > 0 ? { about } : {}),
        ...(task === null ? {} : { task }),
        ...(estimate ? { estimate: true } : {}),
        scope: "project",
      });
      return { id };
    },
    workItems: async ({ project, now }) => this.#workItems(project, now),
    openWorkItem: async ({ project, title, goal }) => {
      const store = await this.#project(project);
      const trimmedGoal = typeof goal === "string" ? goal.trim() : "";
      const id = await this.#write(store, "WorkItemOpened", {
        title: requireText(title, "A title", 200),
        ...(trimmedGoal === "" ? {} : { goal: requireText(goal, "The goal", 10_000) }),
      });
      return { id };
    },
    closeWorkItem: async ({ project, workItem, moves }) => {
      const store = await this.#project(project);
      return { id: await this.#write(store, "WorkItemClosed", { workItem, moves }) };
    },
    createTask: async ({ project, title, workItem }) => {
      const store = await this.#project(project);
      const id = await this.#write(store, "TaskCreated", {
        title: requireText(title, "A title", 200),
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
        changes: changeLines(
          await store.events(),
          graph,
          this.me,
          { from: lo, to: hi },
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
      const bytes = this.#deps.projectFile.encode({
        project: { id: record.id, name: record.name, goal: record.goal, creator: record.creator },
        events,
      });
      return { fileName: projectFileName(record.name), bytes, eventCount: events.length };
    },
    importProject: async ({ bytes }) => this.#import(bytes),
    renameMe: async ({ name }) => {
      const next = requireText(name, "Your name", 200);
      this.#registry = { ...this.#registry, myName: next };
      await this.#saveRegistry();
      for (const record of this.#registry.projects) {
        const store = await this.#project(record.id);
        await this.#write(store, "MemberAdded", { member: this.#me.id, name: next });
      }
      return this.me;
    },
    invite: async ({ project }) => {
      this.#record(project);
      return this.#deps.invites.invite(project);
    },
    join: async ({ link }) => this.#deps.invites.join(link),
    setSyncPaused: async ({ paused }) => {
      const status = this.#deps.sync.setPaused(paused);
      this.#deps.notify({ kind: "sync", status });
      return status;
    },
    assistant: async () => this.#assistant(),
    saveAssistant: async ({ provider, key, model }) => this.#saveAssistant(provider, key, model),
    clearAssistant: async () => {
      // A running turn holds its own copy of the key, so removing the key stops it.
      this.#sessions.cancelAll();
      await this.#deps.secrets.delete(ASSISTANT_KEY_SECRET);
      this.#registry = { ...this.#registry, assistantProvider: null };
      await this.#saveRegistry();
      return this.#assistant();
    },
    assistantStart: async ({ project, session, prompt }) =>
      this.#assistantStart(project, session, prompt),
    assistantCancel: async ({ session }) => ({ cancelled: this.#sessions.cancel(session) }),
  };

  async #hello(): Promise<Hello> {
    return {
      me: this.me,
      persistence: this.#persistence,
      model: this.#model,
      sync: this.#deps.sync.status(),
    };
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
      }
    } catch {
      this.#model = { available: false, note: "The search model failed to load." };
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
    if (trimmed === "") {
      // Changing only the model keeps the saved key, but only for the provider it belongs to.
      const saved = await this.#deps.secrets.get(ASSISTANT_KEY_SECRET);
      saved?.fill(0);
      if (saved === undefined || this.#registry.assistantProvider !== provider) {
        throw new ServiceError("invalid", `Enter your ${PROVIDER_INFO[provider].label} API key.`);
      }
    } else {
      const checked = requireText(trimmed, "The key", MAX_API_KEY_LENGTH);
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
    if (this.#sessions.running(session)) {
      throw new ServiceError("conflict", "That session is already running.");
    }
    if (this.#sessions.size >= MAX_RUNNING_SESSIONS) {
      throw new ServiceError(
        "unavailable",
        `The assistant runs at most ${MAX_RUNNING_SESSIONS} requests at once. Wait for one to finish.`,
      );
    }
    const request = requireText(prompt, "A request", MAX_PROMPT_LENGTH);
    const record = this.#record(project);
    const store = await this.#project(project);
    const provider = this.#registry.assistantProvider;
    const bytes = await this.#deps.secrets.get(ASSISTANT_KEY_SECRET);
    if (provider === null || bytes === undefined) {
      bytes?.fill(0);
      throw new ServiceError("unavailable", "Add an API key in Settings to use the assistant.");
    }
    const key = new TextDecoder().decode(bytes);
    bytes.fill(0);
    void this.#sessions.start({
      session,
      project: { id: record.id, name: record.name, goal: record.goal, store },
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
      this.#open.set(project, opened);
      opened.catch(() => this.#open.delete(project));
    }
    return opened;
  }

  async #openStore(record: ProjectRecord): Promise<ProjectStore> {
    this.#deps.notify({ kind: "loading", project: record.id, phase: "opening" });
    let store: GraphStore;
    try {
      store = await this.#deps.openStore(await storeNameOf(record.id));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("locked")) {
        throw new ServiceError(
          "storage-locked",
          "Another Commons window holds this project's storage. Close it and reload.",
        );
      }
      throw error;
    }
    for (const statement of VECTOR_INDEX_STATEMENTS) {
      await store.run(statement);
    }
    const project = await ProjectStore.open({
      id: record.id,
      creator: record.creator,
      store,
      me: this.me,
      now: this.#deps.now,
    });
    this.#deps.notify({ kind: "loading", project: record.id, phase: "ready" });
    return project;
  }

  async #write<K extends EventKind>(
    store: ProjectStore,
    kind: K,
    body: EventBody<K>,
    agent?: string,
  ): Promise<string> {
    let id: string;
    try {
      id = await store.write(kind, body, agent === undefined ? {} : { agent });
    } catch (error) {
      throw new ServiceError("invalid", error instanceof Error ? error.message : String(error));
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
    this.#registry = { ...this.#registry, sampleCreated: true };
    await this.#saveRegistry();
  }

  async #createProject(name: string, goal: string): Promise<{ id: string }> {
    const projectName = requireText(name, "A name", MAX_PROJECT_NAME_LENGTH);
    const trimmedGoal = typeof goal === "string" ? goal.trim() : "";
    if (trimmedGoal.length > 10_000) {
      throw new ServiceError("invalid", "The goal is longer than 10000 characters.");
    }
    const id = randomProjectId();
    this.#registry.projects.push({
      id,
      name: projectName,
      goal: trimmedGoal === "" ? null : trimmedGoal,
      creator: this.#me.id,
      sample: false,
      createdAt: this.#deps.now(),
      lastVisit: null,
    });
    await this.#saveRegistry();
    const store = await this.#project(id);
    await this.#write(store, "MemberAdded", { member: this.#me.id, name: this.#registry.myName });
    return { id };
  }

  async #header(project: string, now: number): Promise<ProjectHeader> {
    const record = this.#record(project);
    const store = await this.#project(project);
    const graph = await store.graph(now);
    const events = await store.events();
    const last = events.at(-1);
    const members = [...graph.names.keys()].map((id) => personOf(graph.names, id, this.me));
    return {
      id: record.id,
      name: record.name,
      goal: record.goal,
      sample: record.sample,
      imported: record.imported === true,
      members: members.sort((a, b) => a.name.localeCompare(b.name)),
      eventCount: events.length,
      lastChange: last === undefined ? null : parseHlc(last.event.hlc).ms,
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
    const header = await this.#header(project, now);
    const graph = await store.graph(now);
    if (!this.#briefSince.has(project)) {
      this.#briefSince.set(project, record.lastVisit);
      record.lastVisit = now;
      await this.#saveRegistry();
    }
    const lastVisit = this.#briefSince.get(project) ?? null;
    const latestDay =
      header.lastChange === null ? now : startOfLocalDay(header.lastChange) - DAY_MS;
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
    for (const fact of params.basedOn) {
      if (!graph.facts.has(fact)) {
        throw new ServiceError("invalid", "A fact it is based on isn't in this project.");
      }
    }
    const id = await this.#write(store, "DecisionMade", {
      choice: requireText(params.choice, "The decision", 10_000),
      reason: requireText(params.reason, "A reason", 10_000),
      ...(params.supersedes.length > 0 ? { supersedes: params.supersedes } : {}),
      ...(params.basedOn.length > 0 ? { basedOn: params.basedOn } : {}),
      ...(params.workItem === null ? {} : { workItem: params.workItem }),
    });
    return { id };
  }

  async #workItems(project: string, now: number): Promise<WorkItemDetail[]> {
    const store = await this.#project(project);
    const graph = await store.graph(now);
    const view = await readProjectView(store.projector, store.store);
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

  async #overview(now: number): Promise<Overview> {
    const overview: Overview = {
      projects: [],
      blocked: [],
      decisionsThisWeek: [],
      leftBehind: [],
      staleSummaries: [],
      agents: [],
    };
    for (const record of this.#registry.projects) {
      const store = await this.#project(record.id);
      const graph = await store.graph(now);
      const header = await this.#header(record.id, now);
      const tasks = [...graph.tasks.values()];
      const items = graph.workItems;
      const inOpen = (task: TaskCard) =>
        task.workItem !== null && items.get(task.workItem)?.status === "open";
      const openTasks = tasks.filter((task) => task.status !== "done" && inOpen(task));
      overview.projects.push({
        ...header,
        openWorkItems: [...items.values()].filter((item) => item.status === "open").length,
        openTasks: openTasks.length,
        blocked: openTasks.filter((task) => task.status === "blocked").length,
      });
      for (const task of openTasks.filter((item) => item.status === "blocked")) {
        overview.blocked.push({
          project: record.id,
          task,
          workItemTitle: task.workItem === null ? null : (items.get(task.workItem)?.title ?? null),
        });
      }
      for (const decision of graph.decisions.values()) {
        if (decision.at >= now - WEEK_MS) {
          overview.decisionsThisWeek.push({
            project: record.id,
            projectName: record.name,
            decision,
          });
        }
      }
      for (const task of tasks) {
        const item = task.workItem === null ? undefined : items.get(task.workItem);
        if (task.status !== "done" && item?.status === "closed") {
          overview.leftBehind.push({
            project: record.id,
            projectName: record.name,
            workItemTitle: item.title,
            task,
          });
        }
      }
      for (const stale of await this.#deps.summaries.stale(record.id)) {
        overview.staleSummaries.push({ project: record.id, projectName: record.name, ...stale });
      }
      const seen = new Set<string>();
      for (const { event } of await store.events()) {
        const key = `${event.author}\u0000${event.agent ?? ""}`;
        if (event.agent !== undefined && !seen.has(key)) {
          seen.add(key);
          overview.agents.push({
            member: personOf(graph.names, event.author, this.me),
            agent: event.agent,
            project: record.id,
            projectName: record.name,
          });
        }
      }
    }
    overview.decisionsThisWeek.sort((a, b) => b.decision.at - a.decision.at);
    overview.projects.sort((a, b) => (b.lastChange ?? 0) - (a.lastChange ?? 0));
    return overview;
  }

  async #timeline(project: string): Promise<Timeline> {
    const events = await (await this.#project(project)).events();
    const hours = new Set<number>();
    for (const { event } of events) {
      const ms = parseHlc(event.hlc).ms;
      hours.add(ms - (ms % HOUR_MS));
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
    const past = await ProjectStore.open({
      id: record.id,
      creator: record.creator,
      store: this.#deps.memoryStore(),
      me: this.me,
    });
    await past.applyAll(events);
    const graph = await readGraph(past.store, past.projector, this.me, at);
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

  async #import(bytes: Uint8Array): Promise<{ id: string; events: number }> {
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
        "This project is already on this device. Merging two copies needs signed events, which arrive with sync.",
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
    this.#registry.projects.push({
      id: project.id,
      name: project.name.trim(),
      goal: project.goal,
      creator: project.creator,
      sample: false,
      imported: true,
      createdAt: now,
      lastVisit: null,
    });
    await this.#saveRegistry();
    const store = await this.#project(project.id);
    const applied = await store.applyAll(contents.events);
    this.#changed(project.id);
    try {
      await embedMissing(store.store, this.#deps.embedder);
    } catch {
      // Best effort, as after a write.
    }
    return { id: project.id, events: applied };
  }
}
