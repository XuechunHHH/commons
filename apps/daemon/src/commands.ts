// The `commons` commands: connect, run, and mcp.
//
// Exit codes: 0 when the command did what was asked, 1 when the device or
// project is not ready or something failed (the message says what to do),
// 2 when the command line itself is wrong.

import { resolve } from "node:path";
import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AGENT_ID_PATTERN,
  MAX_NAME_LENGTH,
  MAX_TEXT_LENGTH,
  PROJECT_ID_PATTERN,
} from "@commons/core";
import {
  type AdapterProcess,
  chooseAdapter,
  installAdapter,
  spawnAdapter,
  UnknownAgentError,
} from "./acp/launch.js";
import { type Answerer, type Question, QuestionBroker } from "./acp/questions.js";
import { TerminalRenderer, terminalSafe } from "./acp/render.js";
import { AgentSession, type ShareOutbox } from "./acp/session.js";
import { COMMONS_HOME_ENV, type CommonsHome, readJsonFile, writePrivateJson } from "./home.js";
import { StoreHost } from "./host.js";
import {
  checkMemberName,
  type DeviceIdentity,
  MemberNameError,
  PlaceholderIdentityStore,
} from "./identity.js";
import {
  LIVE_HOST,
  type LiveClientMessage,
  LiveServer,
  webOriginsFromEnvironment,
} from "./live.js";
import { MCP_SERVER_NAME } from "./mcp.js";
import { runMcpCommand } from "./mcp-command.js";
import { openProject, StoreBusyError } from "./open-project.js";
import {
  createProjectSettings,
  listProjects,
  loadProjectSettings,
  randomProjectId,
  resolveProject,
} from "./project.js";
import { builtInTemplate, DEFAULT_TEMPLATE, TEMPLATE_IDS } from "./template.js";
import { randomToken } from "./tokens.js";

/** Thrown for a mistake in how a command was called. The CLI prints it and exits with code 2. */
export class UsageError extends Error {
  override readonly name = "UsageError";
}

/**
 * Thrown when the device or project is not ready for the command, such as
 * before `commons connect`. The CLI prints it and exits with code 1.
 */
export class NotReadyError extends Error {
  override readonly name = "NotReadyError";
}

/** Thrown when the agent's adapter cannot start a session. The CLI prints it and exits with code 1. */
export class AgentStartError extends Error {
  override readonly name = "AgentStartError";
}

/** How long to wait for a failed adapter to exit before explaining the failure. */
const ADAPTER_EXIT_WAIT_MS = 1_000;

/** What the person types at the prompt to end a session. */
export const EXIT_COMMAND = "/exit";

/** Exit codes after a signal ends `commons run`: 128 plus the signal number. */
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

/** What a first install of each known agent's adapter brings, shown before it downloads. */
const ADAPTER_NOTES: Record<string, string> = {
  claude: "It includes Anthropic's Claude Agent SDK, which comes under Anthropic's own terms.",
  codex: "It includes OpenAI's Codex CLI.",
};

// Why the agent did not start, in words the person can act on.
function startFailure(
  agent: string,
  command: readonly string[],
  ended: { code: number | null; spawnError?: NodeJS.ErrnoException } | undefined,
  stderr: string,
  error: unknown,
): string {
  if (ended?.spawnError?.code === "ENOENT") {
    return `Could not start ${agent}: "${command[0]}" was not found. Check the --adapter command.`;
  }
  if (ended?.spawnError !== undefined) {
    return `Could not start ${agent}: ${ended.spawnError.message}`;
  }
  const output = stderr.trim();
  const reason =
    ended === undefined
      ? `the session did not start (${(error as Error).message})`
      : `the adapter exited with code ${ended.code} before the session started`;
  return `Could not start ${agent}: ${reason}.${output === "" ? "" : `\nThe adapter said:\n${output}`}`;
}

/** The name a member gets when `--as` is not given. */
export const DEFAULT_MEMBER_NAME = "Member";

export type Io = { stdin: Readable; stdout: Writable; stderr: Writable };

/** The parts of an invite link `https://<site>/#join=<projectId>.<secret>` (LLD-05). */
export function parseInviteLink(link: string): { project: string } | undefined {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return undefined;
  }
  const match = /^#join=([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9_-]+)$/.exec(url.hash);
  const project = match?.[1];
  return project !== undefined && PROJECT_ID_PATTERN.test(project) ? { project } : undefined;
}

// A project name or goal from the command line, checked before anything is written.
function checkProjectText(value: string, flag: string, max: number, required: boolean): string {
  const trimmed = value.trim();
  if (required && trimmed === "") {
    throw new UsageError(`${flag} needs a project name.`);
  }
  if (trimmed.length > max) {
    throw new UsageError(`${flag} can be at most ${max} characters.`);
  }
  return trimmed;
}

/**
 * `commons connect [invite link] [--new <name> --goal <text>] [--as <name>]`:
 * sets up this device, then joins a project or creates a local one.
 */
export async function connectCommand(
  home: CommonsHome,
  options: { invite?: string; newName?: string; goal?: string; as?: string; template?: string },
  io: Io,
): Promise<number> {
  for (const [flag, value] of [
    ["--goal", options.goal],
    ["--template", options.template],
  ] as const) {
    if (value !== undefined && options.newName === undefined) {
      throw new UsageError(`${flag} goes with --new, which names the project to create.`);
    }
  }
  const template =
    options.template === undefined ? DEFAULT_TEMPLATE : builtInTemplate(options.template);
  if (template === undefined) {
    throw new UsageError(`--template must be one of: ${TEMPLATE_IDS.join(", ")}.`);
  }
  const name =
    options.newName === undefined
      ? undefined
      : checkProjectText(options.newName, "--new", MAX_NAME_LENGTH, true);
  const goal =
    options.goal === undefined
      ? ""
      : checkProjectText(options.goal, "--goal", MAX_TEXT_LENGTH, false);
  let as: string | undefined;
  try {
    as = options.as === undefined ? undefined : checkMemberName(options.as);
  } catch (error) {
    throw error instanceof MemberNameError ? new UsageError(`--as: ${error.message}`) : error;
  }
  const out = (text: string) => io.stdout.write(`${text}\n`);
  const identities = new PlaceholderIdentityStore(home);
  const existing = await identities.load();
  let identity = await identities.loadOrCreate(as ?? DEFAULT_MEMBER_NAME);
  if (existing !== undefined && as !== undefined && as !== existing.name) {
    identity = await identities.rename(as);
    await renameInProjects(home, identity, out);
  }
  out(`This device writes as ${identity.name} (member ${identity.memberId}).`);
  if (as === undefined && identity.name === DEFAULT_MEMBER_NAME) {
    out('Choose the name teammates see with: commons connect --as "<your name>"');
  }
  if (options.invite !== undefined) {
    const invite = parseInviteLink(options.invite);
    if (invite === undefined) {
      throw new UsageError(
        "That is not a Commons invite link. It looks like https://<site>/#join=<project>.<secret>.",
      );
    }
    throw new NotReadyError(
      `Joining project ${invite.project} needs sync, which Commons does not have yet. ` +
        'For now, start a local project with: commons connect --new "<name>" --goal "<goal>"',
    );
  }
  if (name === undefined) {
    const projects = await describeProjects(home);
    out(
      projects.length === 0
        ? "No projects yet."
        : `Projects on this device: ${projects.join(", ")}`,
    );
    out('Create one with: commons connect --new "<name>" --goal "<goal>"');
    return 0;
  }
  const settings = await createProjectSettings(home, {
    id: randomProjectId(),
    name,
    goal,
    creator: identity.memberId,
    template,
  });
  const project = await openProject({ home, settings, identity });
  await project.memory.addMember(identity.name);
  project.checkpoint();
  out(`Created project "${settings.name}" (${settings.id}) from the "${template.name}" template.`);
  out("Next: commons run claude   (or: commons run codex)");
  out(`Other MCP agents: commons mcp --project ${settings.id}`);
  return 0;
}

// Tells each local project the new name. A project open in another process
// is left for later, and the person is told.
async function renameInProjects(
  home: CommonsHome,
  identity: DeviceIdentity,
  out: (text: string) => void,
): Promise<void> {
  for (const id of await listProjects(home)) {
    const settings = await loadProjectSettings(home, id);
    try {
      const project = await openProject({ home, settings, identity });
      await project.memory.addMember(identity.name);
      project.checkpoint();
    } catch (error) {
      if (!(error instanceof StoreBusyError)) {
        throw error;
      }
      out(
        `"${settings.name}" is open in another Commons process, so it still shows your old name. Run this again when it is closed.`,
      );
    }
  }
}

// Each project as `Name (id)`.
async function describeProjects(home: CommonsHome): Promise<string[]> {
  const described: string[] = [];
  for (const id of await listProjects(home)) {
    const settings = await loadProjectSettings(home, id).catch(() => undefined);
    described.push(settings === undefined ? id : `${settings.name} (${id})`);
  }
  return described;
}

/** `commons mcp [--project <id>] [--agent <name>]`: MCP over stdio. Logs go to stderr only. */
export async function mcpCommand(
  home: CommonsHome,
  options: { project?: string; agent?: string; origin?: string },
  io: Io,
): Promise<void> {
  if (options.agent !== undefined && !AGENT_ID_PATTERN.test(options.agent)) {
    throw new UsageError("--agent must be 1 to 64 letters, digits, _ or -.");
  }
  if (options.origin !== undefined && !AGENT_ID_PATTERN.test(options.origin)) {
    throw new UsageError("--origin must be 1 to 64 letters, digits, _ or -.");
  }
  const identity = await requireIdentity(home);
  const settings = await resolveProject(home, options.project);
  const served = await runMcpCommand({
    home,
    settings,
    identity,
    agent: options.agent,
    origin: options.origin,
    input: io.stdin,
    output: io.stdout,
  });
  if (served.mode === "proxy") {
    await served.done;
  } else {
    await new Promise<void>((done) => io.stdin.once("end", () => done()));
    await served.host.close();
  }
}

export type RunOptions = {
  agent: string;
  project?: string;
  prompt?: string;
  cwd?: string;
  adapter?: string;
  showThinking?: boolean;
  /** The absolute path of the CLI script, so the agent can start `commons mcp`. */
  cliPath: string;
};

/** `commons run <agent>`: the agent over ACP, connected to the project's memory, with a live view. */
export async function runCommand(home: CommonsHome, options: RunOptions, io: Io): Promise<number> {
  if (!AGENT_ID_PATTERN.test(options.agent)) {
    throw new UsageError("The agent name must be 1 to 64 letters, digits, _ or -.");
  }
  let choice: ReturnType<typeof chooseAdapter>;
  try {
    choice = chooseAdapter(options.agent, options.adapter);
  } catch (error) {
    throw error instanceof UnknownAgentError ? new UsageError(error.message) : error;
  }
  const identity = await requireIdentity(home);
  const settings = await resolveProject(home, options.project);
  const cwd = resolve(options.cwd ?? process.cwd());
  const out = (text: string) => io.stdout.write(`${terminalSafe(text)}\n`);

  await home.ensure();
  const command =
    choice.kind === "command"
      ? choice.command
      : await installAdapter({
          home,
          agent: choice.agent,
          adapter: choice.adapter,
          onInstall: () =>
            out(
              `First run of ${choice.agent}: installing ${choice.adapter.package}@${choice.adapter.version} ` +
                `into ${home.adaptersDir}. ${ADAPTER_NOTES[choice.agent] ?? ""} This can take a few minutes.`,
            ),
        });

  let host: StoreHost;
  try {
    host = await StoreHost.start({ home, settings, identity });
  } catch (error) {
    if (error instanceof StoreBusyError) {
      throw new NotReadyError(
        `Project "${settings.name}" is open in another Commons process. Stop it, or use that session.`,
      );
    }
    throw error;
  }
  const rl = createInterface({ input: io.stdin, output: io.stdout, terminal: false });
  const lines = new LineReader(rl);
  const questions = new QuestionBroker();
  questions.add(terminalAnswerer(lines, out, io.stdout));
  const live = new LiveAnswerer(() => lines.closed);
  lines.onClose(() => live.terminalClosed());
  let session: AgentSession | undefined;
  const server = await LiveServer.start({
    home,
    webOrigins: webOriginsFromEnvironment(),
    onPairingCode: (code, port) =>
      out(`  Live view: ws://${LIVE_HOST}:${port}, pairing code ${code}`),
    onPairingPaused: (ms) =>
      out(
        `  Too many wrong pairing codes. Pairing is paused for ${Math.round(ms / 1000)} seconds.`,
      ),
    onMessage: (message) => {
      if (message.type === "cancel") {
        void session?.cancel();
      } else {
        live.answer(message);
      }
    },
    snapshot: () => [
      ...(session === undefined ? [] : [{ type: "state", state: session.view.state }]),
      ...live.openQuestions().map((question) => ({ type: "question", question })),
    ],
  });
  live.attach(server);
  questions.add(live);

  out(`Starting ${options.agent} in ${cwd} for "${settings.name}"...`);
  // The adapter starts in a folder Commons owns; the agent works in `cwd`,
  // which session/new passes to it.
  const adapter: AdapterProcess = spawnAdapter(command, home.adaptersDir);
  let cleaned: Promise<void> | undefined;
  const cleanup = () => {
    cleaned ??= (async () => {
      session?.close();
      await adapter.stop();
      rl.close();
      await server.close();
      await host.close();
    })();
    return cleaned;
  };
  // A signal that ends the process still removes the socket, the token
  // files, and the live.json entry, and stops the adapter's processes.
  const onSignal = (signal: keyof typeof SIGNAL_EXIT_CODES) => {
    void cleanup().finally(() => process.exit(SIGNAL_EXIT_CODES[signal]));
  };
  const onTerminate = () => onSignal("SIGTERM");
  const onHangup = () => onSignal("SIGHUP");
  // Ctrl-C during a turn cancels it through session/cancel. A second Ctrl-C
  // while it is cancelling, one at the prompt, or one before the session has
  // started ends the session, with the same cleanup. It is handled from the
  // moment the adapter exists, because the adapter has its own process group
  // and never sees the terminal's Ctrl-C.
  let turnRunning = false;
  let cancelling = false;
  const onInterrupt = () => {
    if (session !== undefined && turnRunning && !cancelling) {
      cancelling = true;
      out("\n  Stopping the turn. Press Ctrl-C again to end the session.");
      void session.cancel();
      return;
    }
    onSignal("SIGINT");
  };
  // If Commons ends any other way, such as a crash, the adapter's processes still go.
  const onExit = () => adapter.kill();
  process.on("SIGTERM", onTerminate);
  process.on("SIGHUP", onHangup);
  process.on("SIGINT", onInterrupt);
  process.on("exit", onExit);
  const removeHandlers = () => {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    process.off("SIGHUP", onHangup);
    process.off("exit", onExit);
  };
  // Each session's MCP writes carry this tag, so the session counts only its own.
  const origin = randomToken().replace(/^-+/, "x").slice(0, 22);
  try {
    const starting = AgentSession.start({
      agent: options.agent,
      memory: host.memory,
      questions,
      cwd,
      origin,
      mcpServer: {
        name: MCP_SERVER_NAME,
        command: process.execPath,
        // `--name=value`, so an id that starts with "-" is not read as an option.
        args: [
          options.cliPath,
          "mcp",
          `--project=${settings.id}`,
          `--agent=${options.agent}`,
          `--origin=${origin}`,
        ],
        env: [{ name: COMMONS_HOME_ENV, value: home.root }],
      },
      outbox: fileOutbox(home, settings.id),
      target: adapter.stream,
    });
    const failed = adapter.ended.then(() => {
      throw new Error("the adapter ended");
    });
    // Whichever loses the race must not become an unhandled rejection.
    starting.catch(() => undefined);
    failed.catch(() => undefined);
    session = await Promise.race([starting, failed]);
  } catch (error) {
    // Give the adapter a moment to exit, so its stderr and exit code explain the failure.
    const ended = await Promise.race([adapter.ended, sleep(ADAPTER_EXIT_WAIT_MS, undefined)]);
    await cleanup();
    removeHandlers();
    throw new AgentStartError(startFailure(options.agent, command, ended, adapter.stderr(), error));
  }
  const renderer = new TerminalRenderer((text) => io.stdout.write(text), {
    showThinking: options.showThinking ?? false,
  });
  const running = session;
  running.view.subscribe((event) => {
    renderer.render(event);
    server.broadcast({ type: "view", event });
  });
  if (running.modeWarning !== undefined) {
    out(`  ${running.modeWarning}`);
  }
  const turn = async (text: string) => {
    turnRunning = true;
    cancelling = false;
    try {
      await running.prompt(text);
    } finally {
      turnRunning = false;
    }
  };
  try {
    if (options.prompt !== undefined) {
      await turn(options.prompt);
    } else {
      out(
        `Type a prompt and press Enter. Ctrl-C stops a turn. Type ${EXIT_COMMAND} or press Ctrl-D to end the session.`,
      );
      for (;;) {
        io.stdout.write("> ");
        const line = await lines.next();
        if (line === undefined || line.trim() === EXIT_COMMAND) {
          break;
        }
        if (line.trim() !== "") {
          await turn(line);
        }
      }
    }
  } finally {
    await cleanup();
    removeHandlers();
  }
  return 0;
}

async function requireIdentity(home: CommonsHome): Promise<DeviceIdentity> {
  const identity = await new PlaceholderIdentityStore(home).load();
  if (identity === undefined) {
    throw new NotReadyError('This device is not set up yet. Run "commons connect" first.');
  }
  return identity;
}

// Lines typed in the terminal, queued so a line typed early is not lost.
class LineReader {
  readonly #queued: string[] = [];
  readonly #waiting: ((line: string | undefined) => void)[] = [];
  readonly #onClose: (() => void)[] = [];
  #closed = false;

  constructor(rl: Interface) {
    rl.on("line", (line) => {
      const waiter = this.#waiting.shift();
      if (waiter === undefined) {
        this.#queued.push(line);
      } else {
        waiter(line);
      }
    });
    rl.on("close", () => {
      this.#closed = true;
      for (const waiter of this.#waiting.splice(0)) {
        waiter(undefined);
      }
      for (const listener of this.#onClose) {
        listener();
      }
    });
  }

  /** Whether input has ended and no line is left. */
  get closed(): boolean {
    return this.#closed && this.#queued.length === 0;
  }

  onClose(listener: () => void): void {
    this.#onClose.push(listener);
  }

  /** The next line, or undefined once input ends or `signal` aborts. */
  next(signal?: AbortSignal): Promise<string | undefined> {
    const queued = this.#queued.shift();
    if (queued !== undefined || this.#closed || signal?.aborted) {
      return Promise.resolve(queued);
    }
    return new Promise((resolve) => {
      const waiter = (line: string | undefined) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(line);
      };
      const onAbort = () => {
        const index = this.#waiting.indexOf(waiter);
        if (index !== -1) {
          this.#waiting.splice(index, 1);
        }
        resolve(undefined);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiting.push(waiter);
    });
  }
}

// Asks in the terminal: the question, numbered choices, and a line to answer.
function terminalAnswerer(
  lines: LineReader,
  out: (text: string) => void,
  stdout: Writable,
): Answerer {
  return {
    async ask(question: Question, signal: AbortSignal): Promise<string> {
      out(`\n  ${question.text}`);
      for (const [index, choice] of question.choices.entries()) {
        out(`    ${index + 1}. ${choice.label}`);
      }
      for (;;) {
        stdout.write("  Choose a number: ");
        const line = await lines.next(signal);
        if (line === undefined) {
          throw new Error(signal.aborted ? "answered elsewhere" : "input ended");
        }
        const text = line.trim();
        const choice =
          question.choices[Number(text) - 1] ?? question.choices.find((item) => item.id === text);
        if (choice !== undefined) {
          return choice.id;
        }
      }
    },
  };
}

/**
 * Sends questions to the paired web app and takes its answers. A question
 * stays open while the terminal can still answer, so a web app that pairs
 * in the middle of a question gets it in its snapshot. Once the terminal
 * input has ended and no web app is paired, nobody can answer, so it gives up.
 */
export class LiveAnswerer implements Answerer {
  #server: LiveServer | undefined;
  readonly #terminalEnded: () => boolean;
  readonly #open = new Map<
    string,
    { question: Question; done: (choice: string) => void; fail: (error: Error) => void }
  >();

  constructor(terminalEnded: () => boolean) {
    this.#terminalEnded = terminalEnded;
  }

  attach(server: LiveServer): void {
    this.#server = server;
  }

  /** Takes an answer from the web app. A choice the question did not offer is ignored. */
  answer(message: LiveClientMessage): void {
    if (message.type !== "answer") {
      return;
    }
    const open = this.#open.get(message.question);
    if (open?.question.choices.some((choice) => choice.id === message.choice)) {
      open.done(message.choice);
    }
  }

  /** The questions still waiting for an answer, for a web app that just connected. */
  openQuestions(): Question[] {
    return [...this.#open.values()].map((open) => open.question);
  }

  /** Called when terminal input ends: with no web app paired, open questions give up. */
  terminalClosed(): void {
    if ((this.#server?.clientCount ?? 0) > 0) {
      return;
    }
    for (const open of this.#open.values()) {
      open.fail(new Error("nobody can answer"));
    }
  }

  ask(question: Question, signal: AbortSignal): Promise<string> {
    if (this.#terminalEnded() && (this.#server?.clientCount ?? 0) === 0) {
      return Promise.reject(new Error("nobody can answer"));
    }
    this.#server?.broadcast({ type: "question", question });
    return new Promise((done, fail) => {
      const close = () => {
        this.#open.delete(question.id);
        this.#server?.broadcast({ type: "question_closed", id: question.id });
      };
      this.#open.set(question.id, {
        question,
        done: (choice) => {
          close();
          done(choice);
        },
        fail: (error) => {
          close();
          fail(error);
        },
      });
      signal.addEventListener(
        "abort",
        () => this.#open.get(question.id)?.fail(new Error("closed")),
        {
          once: true,
        },
      );
    });
  }
}

// The share outbox: event IDs the person chose to share, for sync (LLD-04) to send.
function fileOutbox(home: CommonsHome, project: string): ShareOutbox {
  return {
    async add(eventIds) {
      const path = home.outboxFile(project);
      const value = (await readJsonFile(path)) as { events?: string[] } | undefined;
      const events = new Set(value?.events ?? []);
      for (const id of eventIds) {
        events.add(id);
      }
      await writePrivateJson(path, { events: [...events] });
    },
  };
}
