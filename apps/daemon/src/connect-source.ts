// `commons connect <system> <target>` (LLD-10): connects a source to the
// project on this device and imports it once. Notion reads the page or
// database and everything under it that the connection can see; GitHub
// reads a repo's issues, pull requests, milestones, docs, and Projects
// boards. The token is read from the environment or stdin, used for this
// one process, and never written, synced, or printed.

import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import {
  type ImportSink,
  NotionError,
  notionIdFromUrl,
  SOURCE_SYSTEM_NAMES,
} from "@commons/core/sources";
import {
  checkGitHubToken,
  GitHubImportError,
  MAX_REPO_PROJECTS,
  parseGitHubProjectUrl,
  parseGitHubRepo,
  repoFullName,
} from "@commons/core/sources/github";
import { terminalSafe } from "./acp/render.js";
import {
  checkedWriteTokens,
  type Io,
  isTerminal,
  NotReadyError,
  readLine,
  requireIdentity,
  UsageError,
} from "./commands.js";
import {
  type ConnectedSource,
  importConnectedSource,
  importSummary,
  loadSources,
  NOTION_SETUP_TEXT,
  notionApiOrigin,
  projectSink,
  refusalText,
  SOURCE_REFRESH_MINUTES,
  SOURCE_TOKEN_ENV,
  type SourceImportOutcome,
  SourceSetupError,
  type SourceTokens,
  saveSource,
  stopText,
} from "./connected-sources.js";
import type { CommonsHome } from "./home.js";
import { controlRequest, type SourceControlCall, StoreHost } from "./host.js";
import { StoreBusyError } from "./open-project.js";
import { resolveProject } from "./project.js";
import { remoteUpdateStore } from "./remote-updates.js";
import { pollUntil } from "./sync/join.js";
import {
  localUpdateStore,
  sendApprovedUpdates,
  sendLine,
  takeWriteTokens,
  UpdateError,
} from "./updates.js";

/** The systems `commons connect` takes as its first word. */
export const SOURCE_COMMAND_SYSTEMS = ["notion", "github"] as const;

export type SourceCommandSystem = (typeof SOURCE_COMMAND_SYSTEMS)[number];

/** Whether `word` names a source system, so `commons connect <word> ...` connects a source. */
export function isSourceSystem(word: string | undefined): word is SourceCommandSystem {
  return (SOURCE_COMMAND_SYSTEMS as readonly string[]).includes(word ?? "");
}

/** A source that reads a system on the web with a token: GitHub or Notion. */
type WebConnectedSource = Exclude<ConnectedSource, { system: "folder" }>;

/** How long the import waits for what it wrote to reach the relay. */
const SEND_WAIT_MS = 15_000;

/** The longest token read. Notion's are about 50 characters, GitHub's at most 255. */
const MAX_TOKEN_LENGTH = 512;

export type SourceCommandOptions = {
  system: SourceCommandSystem;
  target?: string;
  /** GitHub Projects boards to read besides the repo's own, by URL. */
  boards?: string[];
  tokenStdin: boolean;
  project?: string;
};

/** What `commons connect github` prints when it needs a token and has none. */
export const GITHUB_SETUP_TEXT = `A private repo, or a Projects board, needs a GitHub token that can only read:
  1. Open https://github.com/settings/personal-access-tokens/new and make a
     fine-grained token for the repo. A classic token is refused.
  2. Give it read-only access to Metadata, Issues, Pull requests, and Contents,
     and to Projects for a board. Nothing else.
  3. Pass it on stdin, so it stays out of your shell history:
       commons connect github <owner/repo> --token-stdin
     or export ${SOURCE_TOKEN_ENV.github}.
A public repo needs no token. The token stays on this device: it is never synced,
written to disk, or printed.`;

// The source the command connects, before the token is read: the target is
// checked first, so a wrong command line costs nothing.
function sourceToConnect(options: SourceCommandOptions): WebConnectedSource {
  if (options.system === "notion") {
    if ((options.boards ?? []).length > 0) {
      throw new UsageError("--project-board goes with commons connect github.");
    }
    if (options.target === undefined) {
      throw new UsageError(
        "Name the Notion page or database: commons connect notion <url>. Copy its link in Notion with Share, then Copy link.",
      );
    }
    const target = notionIdFromUrl(options.target);
    if (target === null) {
      throw new UsageError(
        "That is not a Notion page or database link. It looks like https://www.notion.so/<title>-<32 hex digits>.",
      );
    }
    return { system: "notion", target, cursor: null };
  }
  if (options.target === undefined) {
    throw new UsageError("Name the repo: commons connect github <owner/repo>.");
  }
  try {
    const target = repoFullName(parseGitHubRepo(options.target));
    const boards = options.boards ?? [];
    if (boards.length > MAX_REPO_PROJECTS) {
      throw new UsageError(`Name at most ${MAX_REPO_PROJECTS} boards.`);
    }
    for (const board of boards) {
      parseGitHubProjectUrl(board);
    }
    return { system: "github", target, boards, withToken: false, cursor: null };
  } catch (error) {
    throw error instanceof GitHubImportError ? new UsageError(error.message) : error;
  }
}

/**
 * `commons connect notion <url>` and `commons connect github <owner/repo>
 * [--project-board <url>]`, with `--token-stdin` and `--project <id>`.
 */
export async function connectSourceCommand(
  home: CommonsHome,
  options: SourceCommandOptions,
  io: Io,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const wanted = sourceToConnect(options);
  let notionOrigin: string;
  try {
    notionOrigin = notionApiOrigin(env);
  } catch (error) {
    throw error instanceof SourceSetupError ? new UsageError(error.message) : error;
  }
  // Before the token prompt, so a person is not asked for it on a device
  // that cannot use it yet. Without --token-stdin, a missing token comes
  // first: its setup text is what a first-time user needs.
  const ready = async () => {
    const identity = await requireIdentity(home);
    return { identity, settings: await resolveProject(home, options.project) };
  };
  let setUp = options.tokenStdin ? await ready() : undefined;
  const token = await readToken(options, io, env);
  if (wanted.system === "github" && token === undefined && (wanted.boards ?? []).length > 0) {
    throw new NotReadyError(GITHUB_SETUP_TEXT);
  }
  setUp ??= await ready();
  const { identity, settings } = setUp;
  const out = (text: string) => io.stdout.write(`${text}\n`);
  const existing = (await loadSources(home, settings.id)).find(
    (source): source is WebConnectedSource =>
      source.system === wanted.system && source.target === wanted.target,
  );
  // A cursor carries over; the boards and whether it needs a token are as asked now.
  const source: WebConnectedSource =
    wanted.system === "github"
      ? {
          ...wanted,
          withToken: token !== undefined,
          ...(existing?.system === "github"
            ? {
                cursor: existing.cursor,
                ...(existing.title === undefined ? {} : { title: existing.title }),
              }
            : {}),
        }
      : (existing ?? wanted);
  const tokens: SourceTokens =
    token === undefined ? {} : wanted.system === "notion" ? { notion: token } : { github: token };

  let host: StoreHost | undefined;
  let sink: ImportSink;
  try {
    host = await StoreHost.start({
      home,
      settings,
      identity,
      onNotice: (text) => out(`  ${text}`),
    });
    sink = projectSink(host.project);
  } catch (error) {
    if (!(error instanceof StoreBusyError)) {
      throw error;
    }
    // Another process holds the store: the import writes through it.
    const remote = await remoteSink(home, settings.id);
    if (remote === undefined) {
      await home.ensure();
      await saveSource(home, settings.id, source);
      throw new NotReadyError(
        `Project "${terminalSafe(settings.name)}" is open in another Commons process that cannot import, so nothing was imported. The source is saved as connected. Stop the other process and run this again.`,
      );
    }
    sink = remote;
  }
  const cancel = new AbortController();
  const onInterrupt = () => cancel.abort();
  process.once("SIGINT", onInterrupt);
  try {
    out(
      `Importing from ${SOURCE_SYSTEM_NAMES[source.system]} into "${terminalSafe(settings.name)}"...`,
    );
    let outcome: SourceImportOutcome;
    try {
      outcome = await importConnectedSource(source, {
        home,
        sink,
        projectId: settings.id,
        tokens,
        notionOrigin,
        signal: cancel.signal,
        onWait: (ms) =>
          out(`  Notion asked to wait ${Math.ceil(ms / 1000)} seconds. Ctrl-C cancels.`),
        onProgress: (progress) => {
          if (progress.waitingUntil !== null) {
            out(
              `  GitHub's rate limit: waiting until ${new Date(progress.waitingUntil).toLocaleTimeString()}. Ctrl-C cancels.`,
            );
          }
        },
      });
    } catch (error) {
      if (
        error instanceof NotionError ||
        error instanceof GitHubImportError ||
        error instanceof SourceSetupError
      ) {
        throw new NotReadyError(refusalText(error));
      }
      throw error;
    }
    out(importSummary(outcome));
    for (const note of outcome.notes) {
      out(`  ${note}`);
    }
    const stopped = stopText(outcome);
    if (stopped !== null) {
      out(stopped);
    }
    // Approved updates to this system go out with its write token (LLD-12).
    const writeToken = checkedWriteTokens(takeWriteTokens({ ...env }), out)[source.system];
    if (writeToken !== undefined) {
      const updates =
        host === undefined
          ? await remoteUpdateStore(home, settings.id)
          : localUpdateStore(host.project);
      if (updates !== undefined) {
        try {
          const reports = await sendApprovedUpdates({
            home,
            projectId: settings.id,
            store: updates,
            tokens: { [source.system]: writeToken },
            env,
            signal: cancel.signal,
          });
          for (const report of reports) {
            out(sendLine(report));
          }
        } catch (error) {
          // The import is done; a send that could not run waits for the next one.
          out(
            `Approved updates were not sent: ${error instanceof UpdateError ? terminalSafe(error.message) : "the send failed"}`,
          );
        }
      }
    }
    const sync = host?.project.sync;
    if (outcome.written > 0 && host === undefined) {
      out("The Commons process that holds the project sends it to teammates.");
    } else if (outcome.written > 0 && sync !== undefined) {
      const sent = await pollUntil(
        () => sync.client.status.state === "live" && sync.client.status.outbox === 0,
        SEND_WAIT_MS,
        cancel.signal,
      );
      out(
        sent
          ? "Teammates get it through sync."
          : "Not everything reached the relay yet. It goes when a Commons process for this project reaches it, such as commons sync.",
      );
    }
    if (stopped !== null) {
      return 1;
    }
    const tokenEnv = SOURCE_TOKEN_ENV[source.system];
    out(
      source.system === "github" && !source.withToken
        ? `Connected. commons run refreshes it every ${SOURCE_REFRESH_MINUTES} minutes.`
        : `Connected. commons run refreshes it every ${SOURCE_REFRESH_MINUTES} minutes while ${tokenEnv} is set.`,
    );
    return 0;
  } finally {
    process.off("SIGINT", onInterrupt);
    await host?.close();
  }
}

/**
 * An ImportSink that reads and writes through the process holding the
 * project, over its control socket, or undefined when that process cannot
 * (it is gone, or older than source imports). The token and the Notion
 * calls stay in this process.
 */
export async function remoteSink(
  home: CommonsHome,
  project: string,
): Promise<ImportSink | undefined> {
  const call = async (request: SourceControlCall): Promise<unknown> => {
    const reply = await controlRequest(home, project, { op: "source", ...request });
    if (reply === undefined) {
      throw new NotReadyError("The Commons process that holds this project is gone.");
    }
    if (!reply.ok) {
      throw new NotReadyError(terminalSafe(reply.error));
    }
    return "result" in reply ? reply.result : undefined;
  };
  // A holder from before source imports answers "Not a control request".
  try {
    if (typeof (await call({ call: "count" })) !== "number") {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return {
    projected: async (system, externalId) =>
      (await call({ call: "projected", system, externalId })) as Awaited<
        ReturnType<ImportSink["projected"]>
      >,
    skips: async (system, externalId) =>
      (await call({ call: "skips", system, externalId })) === true,
    write: async (body) =>
      (await call({ call: "write", body })) === "written" ? "written" : "invalid",
    projectEvents: async () => Number(await call({ call: "count" })),
  };
}

// The token from stdin with --token-stdin, else from the environment. Notion
// always needs one, and without it prints the setup text; a public GitHub
// repo needs none.
async function readToken(
  options: SourceCommandOptions,
  io: Io,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const name = SOURCE_SYSTEM_NAMES[options.system];
  let token: string;
  if (options.tokenStdin) {
    token = isTerminal(io.stdin) ? await readHiddenLine(io, name) : await readLine(io.stdin);
    if (token === "") {
      throw new NotReadyError(options.system === "notion" ? NOTION_SETUP_TEXT : GITHUB_SETUP_TEXT);
    }
  } else {
    token = env[SOURCE_TOKEN_ENV[options.system]]?.trim() ?? "";
  }
  if (token === "") {
    if (options.system === "notion") {
      throw new NotReadyError(NOTION_SETUP_TEXT);
    }
    return undefined;
  }
  if (/\s/.test(token) || token.length > MAX_TOKEN_LENGTH) {
    throw new NotReadyError(
      `That does not look like a ${name} token: it has a space or is too long.`,
    );
  }
  if (options.system === "github") {
    try {
      checkGitHubToken(token);
    } catch (error) {
      throw error instanceof GitHubImportError ? new NotReadyError(error.message) : error;
    }
  }
  return token;
}

/**
 * One line typed in the terminal, not echoed: readline echoes to an output
 * that drops everything, so the token never shows on screen.
 */
export async function readHiddenLine(io: Io, system: string): Promise<string> {
  io.stderr.write(`Paste the ${system} token and press Enter (it does not show): `);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const lines = createInterface({ input: io.stdin, output: silent, terminal: true });
  try {
    for await (const line of lines) {
      return line.trim();
    }
    return "";
  } finally {
    lines.close();
    io.stderr.write("\n");
  }
}
