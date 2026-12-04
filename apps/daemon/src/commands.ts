// The `commons` commands: connect, run, and mcp.

import { resolve } from "node:path";
import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { AGENT_ID_PATTERN, PROJECT_ID_PATTERN } from "@commons/core";
import { adapterCommand, spawnAdapter, UnknownAgentError } from "./acp/launch.js";
import { type Answerer, type Question, QuestionBroker } from "./acp/questions.js";
import { TerminalRenderer } from "./acp/render.js";
import { AgentSession, type ShareOutbox } from "./acp/session.js";
import { COMMONS_HOME_ENV, type CommonsHome, readJsonFile, writePrivateJson } from "./home.js";
import { StoreHost } from "./host.js";
import { type DeviceIdentity, PlaceholderIdentityStore } from "./identity.js";
import { type LiveClientMessage, LiveServer, webOriginsFromEnvironment } from "./live.js";
import { runMcpCommand } from "./mcp-command.js";
import { openProject, StoreBusyError } from "./open-project.js";
import { createProjectSettings, listProjects, randomProjectId, resolveProject } from "./project.js";

/** Thrown for a mistake in how a command was called. The CLI prints it and exits with code 2. */
export class UsageError extends Error {
  override readonly name = "UsageError";
}

/** Thrown when the agent's adapter cannot start a session. The CLI prints it and exits with code 1. */
export class AgentStartError extends Error {
  override readonly name = "AgentStartError";
}

/** How long to wait for a failed adapter to exit before explaining the failure. */
const ADAPTER_EXIT_WAIT_MS = 1_000;

// Why the agent did not start, in words the person can act on.
function startFailure(
  agent: string,
  command: readonly string[],
  ended: { code: number | null; spawnError?: NodeJS.ErrnoException } | undefined,
  stderr: string,
  error: unknown,
): string {
  if (ended?.spawnError?.code === "ENOENT") {
    return (
      `Could not start ${agent}: "${command[0]}" was not found. ` +
      "Install Node.js 22.12 or later, which includes npx, or pass --adapter with an ACP command."
    );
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

/**
 * `commons connect [invite link] [--new <name> --goal <text>] [--as <name>]`:
 * sets up this device, then joins a project or creates a local one.
 */
export async function connectCommand(
  home: CommonsHome,
  options: { invite?: string; newName?: string; goal?: string; as?: string },
  io: Io,
): Promise<number> {
  const identity = await new PlaceholderIdentityStore(home).loadOrCreate(
    options.as ?? DEFAULT_MEMBER_NAME,
  );
  const out = (text: string) => io.stdout.write(`${text}\n`);
  out(`This device writes as ${identity.name} (member ${identity.memberId}).`);
  if (options.invite !== undefined) {
    const invite = parseInviteLink(options.invite);
    if (invite === undefined) {
      throw new UsageError(
        "That is not a Commons invite link. It looks like https://<site>/#join=<project>.<secret>.",
      );
    }
    out(
      `Joining project ${invite.project} needs sync, which is not built yet (LLD-04). ` +
        'For now, start a local project with: commons connect --new "<name>" --goal "<goal>"',
    );
    return 2;
  }
  if (options.newName === undefined) {
    const projects = await listProjects(home);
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
    name: options.newName,
    goal: options.goal ?? "",
    creator: identity.memberId,
  });
  const project = await openProject({ home, settings, identity });
  await project.memory.addMember(identity.name);
  project.checkpoint();
  out(`Created project "${settings.name}" (${settings.id}).`);
  out("Next: commons run claude   (or: commons run codex)");
  out(`Other MCP agents: commons mcp --project ${settings.id}`);
  return 0;
}

/** `commons mcp [--project <id>] [--agent <name>]`: MCP over stdio. Logs go to stderr only. */
export async function mcpCommand(
  home: CommonsHome,
  options: { project?: string; agent?: string },
  io: Io,
): Promise<void> {
  if (options.agent !== undefined && !AGENT_ID_PATTERN.test(options.agent)) {
    throw new UsageError("--agent must be 1 to 64 letters, digits, _ or -.");
  }
  const identity = await requireIdentity(home);
  const settings = await resolveProject(home, options.project);
  const served = await runMcpCommand({
    home,
    settings,
    identity,
    agent: options.agent,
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
  const identity = await requireIdentity(home);
  const settings = await resolveProject(home, options.project);
  const cwd = resolve(options.cwd ?? process.cwd());
  let command: string[];
  try {
    command = adapterCommand(options.agent, options.adapter);
  } catch (error) {
    throw error instanceof UnknownAgentError ? new UsageError(error.message) : error;
  }
  const out = (text: string) => io.stdout.write(`${text}\n`);

  let host: StoreHost;
  try {
    host = await StoreHost.start({ home, settings, identity });
  } catch (error) {
    if (error instanceof StoreBusyError) {
      throw new UsageError(
        `Project "${settings.name}" is open in another Commons process. Stop it, or use that session.`,
      );
    }
    throw error;
  }
  const rl = createInterface({ input: io.stdin, output: io.stdout, terminal: false });
  const questions = new QuestionBroker();
  const lines = new LineReader(rl);
  questions.add(terminalAnswerer(lines, out, io.stdout));
  const live = new LiveAnswerer();
  let session: AgentSession | undefined;
  const server = await LiveServer.start({
    home,
    webOrigins: webOriginsFromEnvironment(),
    onPairingCode: (code) => out(`  Live view: pair the web app with code ${code}`),
    onMessage: (message) => {
      if (message.type === "cancel") {
        void session?.cancel();
      } else {
        live.answer(message);
      }
    },
    snapshot: () => (session === undefined ? [] : [{ type: "state", state: session.view.state }]),
  });
  live.attach(server);
  questions.add(live);

  out(`Starting ${options.agent} in ${cwd} for "${settings.name}"...`);
  // The adapter starts in a folder Commons owns; the agent works in `cwd`,
  // which session/new passes to it.
  await home.ensure();
  const adapter = spawnAdapter(command, home.adaptersDir);
  const cleanup = async () => {
    session?.close();
    adapter.child.kill();
    rl.close();
    await server.close();
    await host.close();
  };
  try {
    const starting = AgentSession.start({
      agent: options.agent,
      memory: host.memory,
      questions,
      cwd,
      mcpServer: {
        name: "commons",
        command: process.execPath,
        // `--name=value`, so an id that starts with "-" is not read as an option.
        args: [options.cliPath, "mcp", `--project=${settings.id}`, `--agent=${options.agent}`],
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
  const onInterrupt = () => {
    void running.cancel();
  };
  process.on("SIGINT", onInterrupt);
  try {
    if (options.prompt !== undefined) {
      await running.prompt(options.prompt);
    } else {
      out(
        "Type a prompt and press Enter. Ctrl-C stops a turn. Ctrl-D or an empty line ends the session.",
      );
      for (;;) {
        io.stdout.write("> ");
        const line = await lines.next();
        if (line === undefined || line.trim() === "") {
          break;
        }
        await running.prompt(line);
      }
    }
  } finally {
    process.off("SIGINT", onInterrupt);
    await cleanup();
  }
  return 0;
}

async function requireIdentity(home: CommonsHome): Promise<DeviceIdentity> {
  const identity = await new PlaceholderIdentityStore(home).load();
  if (identity === undefined) {
    throw new UsageError('This device is not set up yet. Run "commons connect" first.');
  }
  return identity;
}

// Lines typed in the terminal, queued so a line typed early is not lost.
class LineReader {
  readonly #queued: string[] = [];
  readonly #waiting: ((line: string | undefined) => void)[] = [];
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
    });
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

// Sends questions to the paired web app and takes its answers.
class LiveAnswerer implements Answerer {
  #server: LiveServer | undefined;
  readonly #waiting = new Map<string, (choice: string) => void>();

  attach(server: LiveServer): void {
    this.#server = server;
  }

  answer(message: LiveClientMessage): void {
    if (message.type === "answer") {
      this.#waiting.get(message.question)?.(message.choice);
    }
  }

  ask(question: Question, signal: AbortSignal): Promise<string> {
    if (this.#server === undefined || this.#server.clientCount === 0) {
      return Promise.reject(new Error("no web app is paired"));
    }
    this.#server.broadcast({ type: "question", question });
    return new Promise((done, fail) => {
      this.#waiting.set(question.id, done);
      signal.addEventListener(
        "abort",
        () => {
          this.#waiting.delete(question.id);
          this.#server?.broadcast({ type: "question_closed", id: question.id });
          fail(new Error("closed"));
        },
        { once: true },
      );
    });
  }
}

// The share outbox: event IDs the person chose to share, for LLD-04 to send.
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
