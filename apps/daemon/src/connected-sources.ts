// The sources connected on this device (LLD-10), Notion pages, GitHub
// repos, and local markdown folders: which ones, their cursors, one import of a source into a project,
// and the refresh `commons run` does every SOURCE_REFRESH_MS. Tokens never
// reach this file's settings: they come from the environment or stdin, for
// one process.

import { EventValidationError, GRAPH_LABELS, type WebSourceSystem } from "@commons/core";
import {
  type ImportBudget,
  type ImportSink,
  importFolder,
  importNotion,
  isFolderLabel,
  MAX_FOLDER_LABEL_LENGTH,
  MAX_IMPORT_DOC_BYTES,
  MAX_IMPORT_DOCS,
  MAX_IMPORT_ITEMS,
  MAX_IMPORT_REQUESTS,
  MAX_NOTION_RETRY_WAIT_MS,
  MAX_PROJECT_EVENTS_FOR_IMPORT,
  NOTION_API_ORIGIN,
  NotionError,
  SOURCE_SYSTEM_NAMES,
} from "@commons/core/sources";
import {
  type Fetch,
  type GitHubCursor,
  GitHubImportError,
  type GitHubImportProgress,
  importGitHub,
  MAX_REPO_PROJECTS,
  type SourceSink,
} from "@commons/core/sources/github";
import { z } from "zod";
import { terminalSafe } from "./acp/render.js";
import { EventRejectedError } from "./event-writer.js";
import { FolderReadError, readFolder } from "./folder-reader.js";
import { type CommonsHome, readJsonFile, writePrivateJson } from "./home.js";
import type { OpenProject } from "./open-project.js";

/** The variable each system's token is read from. */
export const SOURCE_TOKEN_ENV = {
  github: "GITHUB_TOKEN",
  notion: "NOTION_TOKEN",
} as const satisfies Record<WebSourceSystem, string>;

/**
 * For tests only: a fake Notion API on this machine. Any value that is not
 * http on 127.0.0.1 is refused, so the token cannot be sent anywhere else.
 */
export const NOTION_TEST_API_ENV = "COMMONS_TEST_NOTION_API";

/** How often `commons run` refreshes the connected sources. */
export const SOURCE_REFRESH_MS = 10 * 60 * 1000;

/** The refresh interval in minutes, as messages say it. */
export const SOURCE_REFRESH_MINUTES = SOURCE_REFRESH_MS / 60_000;

/** What `commons connect notion` prints without a token. */
export const NOTION_SETUP_TEXT = `Notion needs a token from a connection that can only read. To make one:
  1. Open https://www.notion.so/profile/integrations and create a new connection
     of the Internal type, for your workspace only.
  2. Under Capabilities, check only Read content. Leave Update content, Insert
     content, and the comment capabilities unchecked, and choose
     No user information. People properties then come in empty.
  3. Under Content access, add the page or database to import. Its subpages and
     databases come with it; Commons sees nothing else. (Or open the page in
     Notion, and add the connection from the ... menu under Connections.)
  4. Copy the Internal Integration Secret (it starts with ntn_), then pass it on
     stdin, so it stays out of your shell history:
       commons connect notion <url> --token-stdin
     or export ${SOURCE_TOKEN_ENV.notion} from a password manager, not typed on the command line.
Commons only reads Notion. The token stays on this device: it is never synced,
written to disk, or printed. Start commons run with ${SOURCE_TOKEN_ENV.notion} set to refresh
the page every ${SOURCE_REFRESH_MINUTES} minutes.`;

// The GitHub connector's cursor, as `importGitHub` keeps it.
const githubCursorSchema = z.strictObject({
  v: z.literal(1),
  boards: z.boolean(),
  issuesSince: z.string().max(64).nullable(),
  docs: z.record(z.string().max(1024), z.string().max(64)),
});

const sourceSchema = z.discriminatedUnion("system", [
  z.strictObject({
    system: z.literal("notion"),
    /** The connected page or database. */
    target: z.string().uuid(),
    /** Its title when it was last read, for messages on this device. */
    title: z.string().max(200).optional(),
    /** The newest `last_edited_time` the last full import read. */
    cursor: z.string().datetime().nullable(),
  }),
  z.strictObject({
    system: z.literal("github"),
    /** The repo, as `owner/repo`. */
    target: z.string().min(3).max(200),
    /** Projects boards read besides the repo's own, by URL. */
    boards: z.array(z.string().max(2048)).max(MAX_REPO_PROJECTS),
    /** Whether it was connected with a token, so a refresh needs one. */
    withToken: z.boolean(),
    title: z.string().max(200).optional(),
    cursor: githubCursorSchema.nullable(),
  }),
  z.strictObject({
    system: z.literal("folder"),
    /** The folder's absolute path. It stays in this file on this device, and is never synced or printed. */
    target: z.string().min(1).max(4096),
    /** The name its items go by: `folder:<label>/<path>`. */
    label: z.string().max(MAX_FOLDER_LABEL_LENGTH).refine(isFolderLabel),
    /** A folder has no cursor: each import reads every file and writes only what changed. */
    cursor: z.null(),
  }),
]);

/** One source connected on this device. */
export type ConnectedSource = z.infer<typeof sourceSchema>;

// The file's entries as they are, so an entry this version cannot read (a
// newer system, or a newer cursor) is kept when it writes the file.
async function rawSources(home: CommonsHome, project: string): Promise<unknown[]> {
  const value = (await readJsonFile(home.sourcesFile(project))) as
    | { sources?: unknown }
    | undefined;
  return Array.isArray(value?.sources) ? value.sources : [];
}

/** The sources connected to a project on this device. An entry it cannot read is left out. */
export async function loadSources(home: CommonsHome, project: string): Promise<ConnectedSource[]> {
  return (await rawSources(home, project)).flatMap((entry) => {
    const parsed = sourceSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

/** Adds or replaces the source with the same system and target, and keeps every other entry. */
export async function saveSource(
  home: CommonsHome,
  project: string,
  source: ConnectedSource,
): Promise<void> {
  const others = (await rawSources(home, project)).filter((entry) => {
    const other = entry as { system?: unknown; target?: unknown } | null;
    return other?.system !== source.system || other?.target !== source.target;
  });
  await writePrivateJson(home.sourcesFile(project), { sources: [...others, source] });
}

/** The Notion API origin: Notion's own, or a test's fake on 127.0.0.1. */
export function notionApiOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[NOTION_TEST_API_ENV];
  if (override === undefined || override === "") {
    return NOTION_API_ORIGIN;
  }
  let url: URL;
  try {
    url = new URL(override);
  } catch {
    throw new SourceSetupError(`${NOTION_TEST_API_ENV} must be an http URL on 127.0.0.1.`);
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/") {
    throw new SourceSetupError(`${NOTION_TEST_API_ENV} must be an http URL on 127.0.0.1.`);
  }
  return url.origin;
}

/** Thrown when a source cannot be imported as set up. The CLI prints it and exits 1. */
export class SourceSetupError extends Error {
  override readonly name = "SourceSetupError";
}

/** The sink an import writes through: this device's writer, and the project's projector. */
export function projectSink(project: OpenProject): ImportSink {
  return {
    projected: (system, externalId) => project.projector.projectedSourceItem(system, externalId),
    skips: (system, externalId) => project.projector.skipsExternalId(system, externalId),
    write: async (body) => {
      try {
        await project.writer.write("SourceItemSeen", body);
        return "written";
      } catch (error) {
        if (error instanceof EventValidationError || error instanceof EventRejectedError) {
          return "invalid";
        }
        throw error;
      }
    },
    projectEvents: async () => {
      const rows = await project.store.run(`MATCH (e:${GRAPH_LABELS.event}) RETURN count(e) AS n`);
      return Number(rows[0]?.n ?? 0);
    },
  };
}

// The GitHub connector's sink over the shared one. An item that makes no
// valid event is counted in `invalid` and the import goes on, as Notion's
// does, so one bad item never stops every later import at the same place.
function githubSink(sink: ImportSink, counts: { invalid: number }): SourceSink {
  return {
    projected: (externalId) => sink.projected("github", externalId),
    skips: (externalId) => sink.skips("github", externalId),
    write: async (body) => {
      if ((await sink.write(body)) === "invalid") {
        counts.invalid += 1;
      }
    },
    projectEvents: () => sink.projectEvents(),
  };
}

/** The tokens one process has, by system. Never written anywhere. */
export type SourceTokens = { notion?: string; github?: string };

/** Why an import stopped before it read everything. */
export type SourceStop = {
  kind: ImportBudget | "rateLimited" | "cancelled" | "failed";
  /** A few words, safe for the terminal, such as "it stopped at 2,000 items, ...". */
  reason: string;
};

/** What one import of a connected source did: counts only, never content. */
export type SourceImportOutcome = {
  source: ConnectedSource;
  written: number;
  unchanged: number;
  /** Retracted items, and items that make no valid event or that the connector left out. */
  skipped: number;
  secretsRemoved: number;
  stop: SourceStop | null;
  /** What the import left out and why, as sentences. */
  notes: string[];
};

function plural(count: number, noun: string): string {
  return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
}

const BUDGET_REASONS: Record<ImportBudget, string> = {
  items: `it stopped at ${plural(MAX_IMPORT_ITEMS, "item")}, the most one import writes`,
  requests: `it stopped at ${plural(MAX_IMPORT_REQUESTS, "request")}, the most one import makes`,
  projectEvents: `it stopped: the project holds ${plural(MAX_PROJECT_EVENTS_FOR_IMPORT, "event")}, the most Commons imports into`,
};

/** Where an import runs, and who it tells. */
export type ImportContext = {
  home: CommonsHome;
  /** Where the import reads the project and writes: `projectSink`, or the holder's over its socket. */
  sink: ImportSink;
  projectId: string;
  tokens: SourceTokens;
  fetch?: typeof fetch;
  /** The Notion API origin, `notionApiOrigin()` unless a test passes one. */
  notionOrigin?: string;
  onWait?: (ms: number) => void;
  onProgress?: (progress: GitHubImportProgress) => void;
  signal?: AbortSignal;
};

/**
 * Imports `source` once, and saves its new cursor and title. Throws
 * NotionError or GitHubImportError when the system refuses the token or
 * the target, and SourceSetupError when the token it needs is missing.
 */
export async function importConnectedSource(
  source: ConnectedSource,
  context: ImportContext,
): Promise<SourceImportOutcome> {
  const outcome =
    source.system === "notion"
      ? await importNotionSource(source, context)
      : source.system === "folder"
        ? await importFolderSource(source, context)
        : await importGitHubSource(source, context);
  await context.home.ensure();
  await saveSource(context.home, context.projectId, outcome.source);
  return outcome;
}

/**
 * Reads a connected folder and imports its markdown files. It only reads
 * the folder. Throws SourceSetupError when the folder is gone or unreadable.
 */
async function importFolderSource(
  source: Extract<ConnectedSource, { system: "folder" }>,
  context: ImportContext,
): Promise<SourceImportOutcome> {
  let read: Awaited<ReturnType<typeof readFolder>>;
  try {
    read = await readFolder(source.target);
  } catch (error) {
    throw error instanceof FolderReadError ? new SourceSetupError(error.message) : error;
  }
  const report = await importFolder({
    label: source.label,
    modifiedAt: read.modifiedAt,
    files: read.files,
    sink: context.sink,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  });
  const notes: string[] = [];
  if (read.tooMany > 0) {
    notes.push(
      `${plural(read.tooMany, "markdown file")} left out: an import reads at most ${plural(MAX_IMPORT_DOCS, "file")}, the first by path.`,
    );
  }
  if (read.tooLarge > 0) {
    notes.push(
      `${plural(read.tooLarge, "file")} left out: larger than ${MAX_IMPORT_DOC_BYTES / 1024} KB.`,
    );
  }
  if (read.links > 0) {
    notes.push(
      `${plural(read.links, "symlink")} not followed: to a folder, or to something outside the folder.`,
    );
  }
  if (read.truncated) {
    notes.push("The folder is too large or too deep to read in full; part of it was left out.");
  }
  const stop: SourceStop | null =
    report.stopped === null
      ? null
      : report.stopped === "cancelled"
        ? { kind: "cancelled", reason: "it was cancelled" }
        : report.stopped === "rateLimited" || report.stopped === "failed"
          ? { kind: report.stopped, reason: "it stopped: the import failed" }
          : { kind: report.stopped, reason: BUDGET_REASONS[report.stopped] };
  return {
    source,
    written: report.written,
    unchanged: report.unchanged,
    skipped: report.retracted + report.invalid,
    secretsRemoved: report.secretsRemoved,
    stop,
    notes,
  };
}

async function importNotionSource(
  source: Extract<ConnectedSource, { system: "notion" }>,
  context: ImportContext,
): Promise<SourceImportOutcome> {
  const token = context.tokens.notion;
  if (token === undefined) {
    throw new SourceSetupError(`${SOURCE_TOKEN_ENV.notion} is not set.`);
  }
  const result = await importNotion({
    token,
    fetch: context.fetch ?? fetch,
    apiOrigin: context.notionOrigin ?? notionApiOrigin(),
    target: source.target,
    cursor: source.cursor,
    sink: context.sink,
    ...(context.onWait === undefined ? {} : { onWait: context.onWait }),
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  });
  const { report } = result;
  let stop: SourceStop | null = null;
  if (report.stopped === "rateLimited") {
    stop = {
      kind: "rateLimited",
      reason: `it stopped: Notion asked to wait more than ${MAX_NOTION_RETRY_WAIT_MS / 1000} seconds`,
    };
  } else if (report.stopped === "cancelled") {
    stop = { kind: "cancelled", reason: "it was cancelled" };
  } else if (report.stopped === "failed") {
    stop = {
      kind: "failed",
      reason: `it stopped: ${terminalSafe((result.failure ?? "a call to Notion failed").replace(/\.$/, ""))}`,
    };
  } else if (report.stopped !== null) {
    stop = { kind: report.stopped, reason: BUDGET_REASONS[report.stopped] };
  }
  return {
    source: {
      ...source,
      ...(result.root === null ? {} : { title: result.root.title.slice(0, 200) }),
      cursor: result.cursor,
    },
    written: report.written,
    unchanged: report.unchanged,
    skipped: report.retracted + report.invalid,
    secretsRemoved: report.secretsRemoved,
    stop,
    notes: [],
  };
}

async function importGitHubSource(
  source: Extract<ConnectedSource, { system: "github" }>,
  context: ImportContext,
): Promise<SourceImportOutcome> {
  // A repo connected without a token is read without one, so a person's
  // own GITHUB_TOKEN (often broader, sometimes classic) is not sent for it.
  const token = source.withToken ? (context.tokens.github ?? null) : null;
  if (source.withToken && token === null) {
    throw new SourceSetupError(`${SOURCE_TOKEN_ENV.github} is not set.`);
  }
  let cursor: GitHubCursor | null = source.cursor;
  const counts = { invalid: 0 };
  const result = await importGitHub({
    repo: source.target,
    token,
    projects: source.boards,
    via: "daemon",
    fetch: (context.fetch ?? fetch) as Fetch,
    sink: githubSink(context.sink, counts),
    cursor: {
      load: async () => cursor,
      save: async (next) => {
        cursor = next;
      },
    },
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    ...(context.onProgress === undefined ? {} : { onProgress: context.onProgress }),
  });
  const stopped = result.stopped;
  // GitHub refused the token or has no such repo, and nothing came in: a
  // refusal, as Notion's is, so the source is not saved as connected.
  if (
    stopped?.reason === "error" &&
    (stopped.code === "unauthorized" || stopped.code === "not-found") &&
    result.written === 0
  ) {
    throw new GitHubImportError(stopped.code, stopped.message);
  }
  const stop: SourceStop | null =
    stopped === null
      ? null
      : stopped.reason === "cancelled"
        ? { kind: "cancelled", reason: "it was cancelled" }
        : stopped.reason === "error"
          ? {
              kind: stopped.code === "rate-limited" ? "rateLimited" : "failed",
              reason: `it stopped: ${terminalSafe(stopped.message.replace(/\.$/, ""))}`,
            }
          : { kind: stopped.reason, reason: BUDGET_REASONS[stopped.reason] };
  return {
    source: { ...source, title: result.repo.slice(0, 200), cursor },
    written: result.written - counts.invalid,
    unchanged: result.unchanged,
    skipped: result.skipped + counts.invalid,
    secretsRemoved: result.removedSecrets,
    stop,
    notes: result.notes.map(terminalSafe),
  };
}

/**
 * A source as a message names it: `Notion "Launch notes"`. A folder goes by
 * its label, never its path.
 */
export function sourceName(source: ConnectedSource): string {
  const name = source.system === "folder" ? source.label : (source.title ?? source.target);
  return `${SOURCE_SYSTEM_NAMES[source.system]} "${terminalSafe(name)}"`;
}

/** Why an import stopped, and what to do, or null when it read everything. */
export function stopText(outcome: SourceImportOutcome): string | null {
  const stop = outcome.stop;
  if (stop === null) {
    return null;
  }
  const next =
    stop.kind === "items"
      ? " Run it again to read on."
      : stop.kind === "projectEvents"
        ? " Running it again does not import more."
        : stop.kind === "rateLimited"
          ? " Try again later."
          : "";
  return `${stop.reason.charAt(0).toUpperCase()}${stop.reason.slice(1)}.${next} What it read is kept.`;
}

/** One line on what an import wrote: counts only, never content. */
export function importSummary(outcome: SourceImportOutcome): string {
  const parts = [
    `${plural(outcome.written, "item")} new or changed`,
    `${outcome.unchanged.toLocaleString("en-US")} unchanged`,
  ];
  if (outcome.skipped > 0) {
    parts.push(`${outcome.skipped.toLocaleString("en-US")} skipped`);
  }
  if (outcome.secretsRemoved > 0) {
    parts.push(`${plural(outcome.secretsRemoved, "secret")} removed`);
  }
  return `${sourceName(outcome.source)}: ${parts.join(", ")}.`;
}

/** Why the connector refused, in a sentence for the terminal. */
export function refusalText(error: NotionError | GitHubImportError | SourceSetupError): string {
  if (error instanceof NotionError && error.kind === "unauthorized") {
    return `Notion refused the token. Check that it is complete, and that the connection still exists.`;
  }
  return terminalSafe(error.message);
}

/**
 * Takes the Notion token out of `env` and returns it, so `commons run`
 * holds it for its refresh, and the agent it starts, with every tool the
 * agent runs, never inherits it. GITHUB_TOKEN stays: people set it for
 * their own tools, such as gh, which the agent may use.
 */
export function takeSourceToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const token = env[SOURCE_TOKEN_ENV.notion]?.trim();
  delete env[SOURCE_TOKEN_ENV.notion];
  return token === undefined || token === "" ? undefined : token;
}

/** What a SourceRefresher refreshes, and where it says so. */
export type RefresherOptions = {
  home: CommonsHome;
  project: OpenProject;
  projectId: string;
  /** The tokens this process holds: Notion's taken with `takeSourceToken`. */
  tokens: SourceTokens;
  /** For the test-only API origin. */
  env: NodeJS.ProcessEnv;
  out: (text: string) => void;
  fetch?: typeof fetch;
  /**
   * Runs after each refresh's imports, such as sending approved updates
   * (LLD-12), and returns its lines for the terminal.
   */
  afterImports?: (signal: AbortSignal) => Promise<string[]>;
};

/** Whether a refresh with `tokens` can import `source`. */
export function canRefresh(source: ConnectedSource, tokens: SourceTokens): boolean {
  if (source.system === "folder") {
    return true;
  }
  return source.system === "notion"
    ? tokens.notion !== undefined
    : !source.withToken || tokens.github !== undefined;
}

/**
 * Refreshes a project's connected sources every SOURCE_REFRESH_MS while
 * `commons run` holds the project: only the sources it has a token for (a
 * public repo needs none), never two refreshes at once, and one line per
 * refresh. It runs while the agent works, and never waits on it.
 */
export class SourceRefresher {
  readonly #options: RefresherOptions;
  readonly #stop = new AbortController();
  #timer: ReturnType<typeof setInterval> | undefined;
  #running: Promise<void> | undefined;

  constructor(options: RefresherOptions) {
    this.#options = options;
  }

  /** Starts the timer. The first refresh is one interval after the start. */
  start(): void {
    this.#timer = setInterval(() => {
      if (this.#running === undefined) {
        this.#running = this.refresh().finally(() => {
          this.#running = undefined;
        });
      }
    }, SOURCE_REFRESH_MS);
    this.#timer.unref?.();
  }

  /** Stops the timer and cancels a refresh in progress. */
  async stop(): Promise<void> {
    clearInterval(this.#timer);
    this.#stop.abort();
    await this.#running;
  }

  /** One refresh of every connected source it can refresh. Never throws. */
  async refresh(): Promise<void> {
    const { home, projectId, env, out, tokens } = this.#options;
    let sources: ConnectedSource[];
    try {
      sources = (await loadSources(home, projectId)).filter((source) => canRefresh(source, tokens));
    } catch {
      sources = [];
    }
    const lines: string[] = [];
    for (const source of sources) {
      if (this.#stop.signal.aborted) {
        return;
      }
      try {
        const outcome = await importConnectedSource(source, {
          home,
          sink: projectSink(this.#options.project),
          projectId,
          tokens,
          notionOrigin: notionApiOrigin(env),
          signal: this.#stop.signal,
          ...(this.#options.fetch === undefined ? {} : { fetch: this.#options.fetch }),
        });
        const stop = outcome.stop;
        const next =
          stop?.kind === "items" || stop?.kind === "requests" ? "; the next refresh reads on" : "";
        lines.push(
          `${sourceName(outcome.source)}: ${plural(outcome.written, "item")} new or changed${stop === null ? "" : ` (${stop.reason}${next})`}`,
        );
      } catch (error) {
        const reason =
          error instanceof NotionError ||
          error instanceof GitHubImportError ||
          error instanceof SourceSetupError
            ? refusalText(error).replace(/\.$/, "")
            : "the refresh failed";
        lines.push(`${sourceName(source)} not refreshed: ${reason}`);
      }
    }
    if (!this.#stop.signal.aborted && lines.length > 0) {
      out(`  Sources refreshed: ${lines.join("; ")}.`);
    }
    const after = this.#options.afterImports;
    if (after !== undefined && !this.#stop.signal.aborted) {
      try {
        for (const line of await after(this.#stop.signal)) {
          out(`  ${line}`);
        }
      } catch {
        out("  Approved updates were not sent: the send failed. The next refresh tries again.");
      }
    }
  }
}
