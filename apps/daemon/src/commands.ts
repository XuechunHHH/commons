// The `commons` commands: connect, run, and mcp.
//
// Exit codes: 0 when the command did what was asked, 1 when the device or
// project is not ready or something failed (the message says what to do),
// 2 when the command line itself is wrong.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AGENT_ID_PATTERN,
  MAX_NAME_LENGTH,
  MAX_TEXT_LENGTH,
  parseInviteLink,
  siteOrigin,
} from "@commons/core";
import { agentDisplayName } from "@commons/core/tools";
import {
  type AdapterProcess,
  adapterEnvName,
  chooseAdapter,
  findOnPath,
  INSTALLED_MARKER,
  installAdapter,
  KNOWN_AGENTS,
  knownAgent,
  MissingAgentError,
  spawnAdapter,
  UnknownAgentError,
} from "./acp/launch.js";
import {
  type Answerer,
  PERMISSION_QUESTION_PREFIX,
  type Question,
  QuestionBroker,
} from "./acp/questions.js";
import { TerminalRenderer, terminalSafe } from "./acp/render.js";
import { AgentSession, type ShareOutbox } from "./acp/session.js";
import {
  canRefresh,
  loadSources,
  SOURCE_REFRESH_MINUTES,
  SOURCE_TOKEN_ENV,
  SourceRefresher,
  type SourceTokens,
  takeSourceToken,
} from "./connected-sources.js";
import { COMMONS_HOME_ENV, type CommonsHome, readJsonFile, writePrivateJson } from "./home.js";
import { type ControlReply, type ControlRequest, controlRequest, StoreHost } from "./host.js";
import {
  checkMemberName,
  type DeviceIdentity,
  KeyFileIdentityStore,
  MemberNameError,
} from "./identity.js";
import {
  LIVE_HOST,
  type LiveClientMessage,
  LiveServer,
  WEB_ORIGIN_ENV,
  webOriginsFromEnvironment,
} from "./live.js";
import { MCP_SERVER_NAME } from "./mcp.js";
import { runMcpCommand } from "./mcp-command.js";
import { openProject, StoreBusyError } from "./open-project.js";
import {
  listProjects,
  loadProjectSettings,
  type ProjectSettings,
  resolveProject,
} from "./project.js";
import { RemoteMemory, RemoteMemoryError, type SessionMemory } from "./remote-memory.js";
import { remoteSetupStore } from "./remote-setup.js";
import { localSetupStore, planSharedServers, readApprovals } from "./setup.js";
import {
  createSyncedProject,
  DEFAULT_JOIN_WAIT_MS,
  type JoinResult,
  joinProject,
  pollUntil,
} from "./sync/join.js";
import {
  DEFAULT_RELAY_URL,
  LOOPBACK_HOSTS,
  type ProjectSync,
  relayUrlOf,
  relayUrlProblem,
  SyncError,
  type SyncStatusFile,
} from "./sync/service.js";
import { builtInTemplate, DEFAULT_TEMPLATE, TEMPLATE_IDS } from "./template.js";
import { randomToken } from "./tokens.js";
import {
  localUpdateStore,
  sendApprovedUpdates,
  sendLine,
  takeWriteTokens,
  UPDATE_TOKEN_ENV,
  type WriteTokens,
  writeTokenProblem,
} from "./updates.js";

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

/** The exit code of `commons run --prompt` when the agent refuses the turn. */
export const REFUSAL_EXIT_CODE = 3;

/** The ACP stop reason of a turn the agent refused. */
const REFUSAL_STOP_REASON = "refusal";

/** What a first install of each known agent's adapter brings, shown before it downloads. */
const ADAPTER_NOTES: Record<string, string> = {
  claude: "It includes Anthropic's Claude Agent SDK, which comes under Anthropic's own terms.",
  codex: "It includes OpenAI's Codex CLI.",
};

/** What an agent says when it is not logged in. */
const LOGGED_OUT =
  /auth(entication)? required|not (logged|signed) in|log ?in (first|required)|unauthori[sz]ed|no credentials|credentials? (not found|expired|missing)|sign in/i;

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
  // An agent that is not logged in says so in its error or its stderr.
  const login = knownAgent(agent)?.login;
  const loggedOut =
    login !== undefined &&
    LOGGED_OUT.test(`${(error as Error | undefined)?.message ?? ""}\n${output}`);
  return `Could not start ${agent}: ${reason}.${loggedOut ? ` ${login}` : ""}${output === "" ? "" : `\nThe adapter said:\n${output}`}`;
}

/** The name a member gets when `--as` is not given. */
export const DEFAULT_MEMBER_NAME = "Member";

export type Io = { stdin: Readable; stdout: Writable; stderr: Writable };

/** A relay URL from the command line: wss://, or ws:// to this machine. */
function checkRelayUrl(value: string): string {
  const problem = relayUrlProblem(value);
  if (problem !== undefined) {
    throw new UsageError(`--relay ${problem}.`);
  }
  return value.replace(/\/+$/, "");
}

// The first line of stdin: `commons connect -` reads the invite link there,
// so the link stays out of the process list and the shell history.
export async function readLine(
  stdin: Readable,
  options: { blank?: boolean } = {},
): Promise<string> {
  const lines = createInterface({ input: stdin });
  try {
    for await (const line of lines) {
      if (options.blank === true || line.trim() !== "") {
        return line.trim();
      }
    }
    return "";
  } finally {
    lines.close();
  }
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
  options: {
    invite?: string;
    newName?: string;
    goal?: string;
    as?: string;
    template?: string;
    relay?: string;
    waitMs?: number;
  },
  io: Io,
): Promise<number> {
  if (options.invite !== undefined && options.newName !== undefined) {
    throw new UsageError(
      "Pass an invite link to join a project, or --new to create one, not both.",
    );
  }
  const relay = options.relay === undefined ? undefined : checkRelayUrl(options.relay);
  if (options.waitMs !== undefined && options.invite === undefined) {
    throw new UsageError("--wait goes with an invite link.");
  }
  let link = options.invite;
  if (link === "-") {
    if (isTerminal(io.stdin)) {
      io.stderr.write("Paste the invite link and press Enter: ");
    }
    link = await readLine(io.stdin);
    if (link === "") {
      throw new UsageError("No invite link on stdin. Paste the link, or pass it as an argument.");
    }
  }
  // A link that does not parse is a wrong command line: say so before any key is made.
  let joining: string | undefined;
  if (link !== undefined) {
    try {
      joining = (await parseInviteLink(link)).project;
    } catch {
      throw new UsageError(
        "That is not a Commons invite link. It looks like https://<site>/app/#join=<project>.<secret>.",
      );
    }
  }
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
  const identities = new KeyFileIdentityStore(home);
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
  if (link !== undefined) {
    let result: JoinResult;
    const waitMs = options.waitMs ?? DEFAULT_JOIN_WAIT_MS;
    try {
      result = await joinProject({
        home,
        identity,
        link,
        ...(relay === undefined ? {} : { relay }),
        waitMs,
        onProgress: (progress) => {
          if (progress.step === "fetched") {
            out(`Joining "${terminalSafe(progress.name)}".`);
          } else if (progress.step === "waiting") {
            out(
              `Waiting up to ${durationText(waitMs)} for an admin's device to let this device in. Ask an admin to run commons sync --project=${joining} (or commons run) for this project.`,
            );
          } else if (progress.step === "relay-slow") {
            out(
              "The relay has not sent the manifest that lists this invite yet. This device asks to join as soon as it does.",
            );
          } else if (progress.step === "admitted") {
            out("Let in. Fetching the project's history...");
          }
        },
      });
    } catch (error) {
      throw error instanceof SyncError ? new NotReadyError(error.message) : error;
    }
    if (!result.admitted) {
      throw new NotReadyError(
        `No admin let this device in yet. It joins as soon as one does, while a Commons process for the project runs here: commons sync --project=${result.settings.id}`,
      );
    }
    out(`Joined project "${terminalSafe(result.settings.name)}" (${result.settings.id}).`);
    out("Next: commons run claude   (commons agents lists the others)");
    return 0;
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
  const { settings } = await createSyncedProject({
    home,
    identity,
    name,
    goal,
    template,
    ...(relay === undefined ? {} : { relay }),
  });
  out(`Created project "${settings.name}" (${settings.id}) from the "${template.name}" template.`);
  out(`It syncs through ${settings.sync?.relay} while a Commons process for it runs.`);
  out(`Invite a teammate with: commons invite --project=${settings.id}`);
  out("Next: commons run claude   (commons agents lists the others)");
  out(`Other MCP agents: commons mcp --project=${settings.id}`);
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

/**
 * `commons agents`: the agents `commons run` knows, and whether each is
 * ready here: its CLI on PATH, its adapter installed, or a command of the
 * person's own in COMMONS_ACP_<AGENT>.
 */
export async function agentsCommand(home: CommonsHome, io: Io): Promise<number> {
  const out = (text: string) => io.stdout.write(`${text}\n`);
  out("Agents commons run knows. Any other ACP agent runs with --adapter.");
  for (const agent of KNOWN_AGENTS) {
    const env = adapterEnvName(agent.name);
    const custom = process.env[env];
    let state: string;
    if (custom !== undefined && custom.trim() !== "") {
      state = `runs ${terminalSafe(custom.trim())} (from ${env})`;
    } else if (agent.adapter !== undefined) {
      state = existsSync(join(home.adaptersDir, agent.name, INSTALLED_MARKER))
        ? `adapter installed (${agent.adapter.package}@${agent.adapter.version})`
        : `adapter installs on the first run (${agent.adapter.package}@${agent.adapter.version})`;
    } else {
      const command = agent.command as NonNullable<typeof agent.command>;
      const path = findOnPath(command.binary);
      state =
        path === undefined
          ? `not installed: ${command.binary} is not on PATH. ${agent.install}`
          : `installed: ${terminalSafe([path, ...command.args].join(" "))}`;
    }
    out(`  ${agent.name.padEnd(10)} ${agentDisplayName(agent.name).padEnd(10)} ${state}`);
  }
  return 0;
}

/**
 * The write tokens whose shape is right, with a line for each one refused,
 * so a classic or OAuth token never reaches a send.
 */
export function checkedWriteTokens(tokens: WriteTokens, out: (text: string) => void): WriteTokens {
  const kept: WriteTokens = {};
  for (const system of ["github", "notion"] as const) {
    const token = tokens[system];
    if (token === undefined) {
      continue;
    }
    const problem = writeTokenProblem(system, token);
    if (problem === null) {
      kept[system] = token;
    } else {
      out(`  ${UPDATE_TOKEN_ENV[system]} is not used: ${problem}`);
    }
  }
  return kept;
}

/** `commons run <agent>`: the agent over ACP, connected to the project's memory, with a live view. */
export async function runCommand(home: CommonsHome, options: RunOptions, io: Io): Promise<number> {
  if (!AGENT_ID_PATTERN.test(options.agent)) {
    throw new UsageError("The agent name must be 1 to 64 letters, digits, _ or -.");
  }
  // Checked first, before any socket, token, or adapter exists, so a bad
  // value leaves nothing behind.
  const webOrigins = liveWebOrigins();
  let choice: ReturnType<typeof chooseAdapter>;
  try {
    choice = chooseAdapter(options.agent, options.adapter);
  } catch (error) {
    if (error instanceof MissingAgentError) {
      throw new NotReadyError(error.message);
    }
    throw error instanceof UnknownAgentError ? new UsageError(error.message) : error;
  }
  const identity = await requireIdentity(home);
  const settings = await resolveProject(home, options.project);
  const cwd = resolve(options.cwd ?? process.cwd());
  // Out of the environment before the adapter starts: the agent and its
  // tools never see the Notion token, which only the refresh uses.
  const notionToken = takeSourceToken(process.env);
  // Both write tokens too (LLD-12): only the refresh sends approved updates.
  const writeTokens = checkedWriteTokens(takeWriteTokens(process.env), (text) =>
    io.stdout.write(`${terminalSafe(text)}\n`),
  );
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

  // Each session's MCP writes carry this tag, so the session counts only its own.
  const origin = randomToken().replace(/^-+/, "x").slice(0, 22);
  // This process holds the project, or another `commons run` (or `commons
  // sync`) does and this session reaches its memory through the local socket.
  // Either way the session gets a name of its own: the agent's, or "kiro-2"
  // while another Kiro session runs, so each one's writes and card are apart.
  let host: StoreHost | undefined;
  let remote: RemoteMemory | undefined;
  let memory: SessionMemory;
  let agentName: string;
  try {
    host = await StoreHost.start({ home, settings, identity });
    memory = host.memory;
    agentName = host.sessions.claim(options.agent);
    // This session's origin too, so no session through the socket can take it.
    host.sessions.claimOrigin(origin);
  } catch (error) {
    if (!(error instanceof StoreBusyError)) {
      throw error;
    }
    try {
      remote = await RemoteMemory.connect({ home, settings, agent: options.agent, origin });
    } catch (connectError) {
      throw connectError instanceof RemoteMemoryError
        ? new NotReadyError(connectError.message)
        : connectError;
    }
    if (remote === undefined) {
      throw new NotReadyError(
        `Project "${settings.name}" is open in another Commons process that does not answer. Stop it, then try again.`,
      );
    }
    memory = remote;
    agentName = remote.session;
    out(`  Another Commons process holds this project; this session is ${agentName}.`);
  }
  // The project's shared MCP servers (LLD-13): only the ones this device's
  // person approved, at their current version, with env values from here.
  const setup =
    host === undefined ? await remoteSetupStore(home, settings.id) : localSetupStore(host.project);
  const sharedPlan =
    setup === undefined
      ? []
      : planSharedServers(
          (await setup.view()).servers,
          await readApprovals(home, settings.id),
          process.env,
        );
  if (setup === undefined) {
    out("  Shared MCP servers skipped: the Commons process that holds this project is older.");
  }
  const rl = createInterface({ input: io.stdin, output: io.stdout, terminal: false });
  const lines = new LineReader(rl);
  const questions = new QuestionBroker();
  questions.add(terminalAnswerer(lines, out, io.stdout));
  const live = new LiveAnswerer(() => lines.closed);
  lines.onClose(() => live.terminalClosed());
  // A permission question nobody can answer, because input is not a
  // terminal and has ended, gets one line on how to answer it.
  let unansweredHinted = false;
  questions.onSettled((question, choice) => {
    if (
      choice === undefined &&
      !unansweredHinted &&
      question.id.startsWith(PERMISSION_QUESTION_PREFIX) &&
      lines.closed &&
      !isTerminal(io.stdin)
    ) {
      unansweredHinted = true;
      out(
        // A new line: the terminal's "Choose a number:" prompt has none.
        `\n  Nobody could answer ${options.agent}'s permission question: input is not a terminal. Run commons run in a terminal to answer, or allow the tool in ${options.agent}'s own settings.`,
      );
    }
  });
  let session: AgentSession | undefined;
  let refresher: SourceRefresher | undefined;
  const server = await LiveServer.start({
    home,
    webOrigins,
    onPaired: (origin) => out(`  Live view paired with ${origin ?? "a local tool"}.`),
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
      ...(session === undefined ? [] : [{ type: "state", state: session.view.snapshot() }]),
      ...live.openQuestions().map((question) => ({ type: "question", question })),
    ],
  });
  live.attach(server);
  questions.add(live);
  // Every paired page learns how each question ended, and the view's log
  // keeps it, so a page that connects later shows the real answer.
  questions.onSettled((question, choice) => {
    server.broadcast({ type: "question_closed", id: question.id, choice: choice ?? null });
    // A permission question's card already records how it ended, and its
    // text holds the whole command, so the log keeps only the card.
    if (!question.id.startsWith(PERMISSION_QUESTION_PREFIX)) {
      session?.view.emit({ type: "question", question, choice: choice ?? null });
    }
  });

  out(`Starting ${options.agent} in ${cwd} for "${settings.name}"...`);
  // The adapter starts in a folder Commons owns; the agent works in `cwd`,
  // which session/new passes to it.
  const adapter: AdapterProcess = spawnAdapter(command, home.adaptersDir);
  let cleaned: Promise<void> | undefined;
  // Every step runs even if one before it fails, so a failed step never
  // leaves the socket, the token file, or the live.json entry behind.
  const cleanup = () => {
    cleaned ??= (async () => {
      const steps = [
        () => refresher?.stop(),
        () => session?.close(),
        () => adapter.stop(),
        () => rl.close(),
        () => server.close(),
        () => host?.sessions.release(agentName),
        () => host?.close(),
        () => remote?.close(),
      ];
      let failure: unknown;
      for (const step of steps) {
        try {
          await step();
        } catch (error) {
          failure ??= error;
        }
      }
      if (failure !== undefined) {
        throw failure;
      }
    })();
    return cleaned;
  };
  // A signal that ends the process still removes the socket, the token
  // files, and the live.json entry, and stops the adapter's processes.
  // Cleans up, says on stderr if a step failed, and never throws, so the
  // error that ended the session is the one the caller sees.
  const cleanupAndReport = async () => {
    try {
      await cleanup();
    } catch (error) {
      io.stderr.write(`Cleanup failed: ${terminalSafe(errorText(error))}\n`);
    }
  };
  const onSignal = (signal: keyof typeof SIGNAL_EXIT_CODES) => {
    void cleanupAndReport().finally(() => process.exit(SIGNAL_EXIT_CODES[signal]));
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
  try {
    const starting = AgentSession.start({
      agent: agentName,
      memory,
      questions,
      cwd,
      origin,
      sharedMcpServers: sharedPlan.flatMap((item) =>
        item.server === undefined ? [] : [item.server],
      ),
      mcpServer: {
        name: MCP_SERVER_NAME,
        command: process.execPath,
        // `--name=value`, so an id that starts with "-" is not read as an option.
        args: [
          options.cliPath,
          "mcp",
          `--project=${settings.id}`,
          `--agent=${agentName}`,
          `--origin=${origin}`,
        ],
        env: [{ name: COMMONS_HOME_ENV, value: home.root }],
      },
      outbox:
        host === undefined && settings.sync !== undefined
          ? {
              // "Share all" goes to the process that holds the project.
              add: async (ids) => {
                const reply = await controlRequest(home, settings.id, {
                  op: "share",
                  ids: [...ids],
                });
                if (reply?.ok !== true) {
                  throw new NotReadyError(
                    reply?.ok === false
                      ? reply.error
                      : "The Commons process that holds this project is gone.",
                  );
                }
              },
            }
          : host === undefined
            ? // Without sync, "Share all" goes to the outbox file both processes read.
              fileOutbox(home, settings.id)
            : shareOutbox(host, home, settings.id),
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
    await cleanupAndReport();
    removeHandlers();
    // The adapter's stderr and errors are its own text: escape codes in them stay out of the terminal.
    throw new AgentStartError(
      terminalSafe(startFailure(options.agent, command, ended, adapter.stderr(), error)),
    );
  }
  for (const item of sharedPlan) {
    out(
      `  ${
        session.unsupportedServers.includes(item.name)
          ? `skipped ${item.name}: ${options.agent} does not take http MCP servers`
          : item.line
      }`,
    );
  }

  // Connected sources refresh beside the agent while this process holds the
  // project, with the token from the environment only.
  if (host !== undefined) {
    const connected = await loadSources(home, settings.id);
    const githubToken = process.env[SOURCE_TOKEN_ENV.github]?.trim();
    const tokens: SourceTokens = {
      ...(notionToken === undefined ? {} : { notion: notionToken }),
      ...(githubToken === undefined || githubToken === "" ? {} : { github: githubToken }),
    };
    const refreshable = connected.filter((source) => canRefresh(source, tokens));
    const sending = writeTokens.github !== undefined || writeTokens.notion !== undefined;
    const hostProject = host.project;
    refresher = new SourceRefresher({
      home,
      project: hostProject,
      projectId: settings.id,
      tokens,
      env: process.env,
      out,
      ...(sending
        ? {
            afterImports: async (signal: AbortSignal) =>
              (
                await sendApprovedUpdates({
                  home,
                  projectId: settings.id,
                  store: localUpdateStore(hostProject),
                  tokens: writeTokens,
                  signal,
                })
              ).map(sendLine),
          }
        : {}),
    });
    if (sending) {
      out(
        `  Sending approved updates to ${[
          ...(writeTokens.github === undefined ? [] : ["GitHub"]),
          ...(writeTokens.notion === undefined ? [] : ["Notion"]),
        ].join(
          " and ",
        )} every ${SOURCE_REFRESH_MINUTES} minutes. The agent can't see the write tokens.`,
      );
    }
    // It runs even with nothing to refresh yet: a source connected while
    // this process holds the project is refreshed with the rest.
    refresher.start();
    if (refreshable.length > 0) {
      out(
        `  Refreshing ${refreshable.length === 1 ? "the connected source" : `${refreshable.length} connected sources`} every ${SOURCE_REFRESH_MINUTES} minutes.`,
      );
    }
    if (refreshable.length < connected.length) {
      out(
        `  ${connected.length - refreshable.length} connected source${connected.length - refreshable.length === 1 ? " is" : "s are"} not refreshed: start commons run with ${SOURCE_TOKEN_ENV.notion} (or ${SOURCE_TOKEN_ENV.github} for a private repo) set to refresh them.`,
      );
    }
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
  const turn = async (text: string): Promise<string> => {
    turnRunning = true;
    cancelling = false;
    try {
      return await running.prompt(text);
    } finally {
      turnRunning = false;
    }
  };
  // A second session ends, with a message, when the process that holds the
  // project exits, since its memory and its agent's Commons tools go with it.
  const hostLost = remote?.lost.then(() => {
    throw new NotReadyError(
      `The Commons process that holds this project exited, so this session has no memory. Run commons run ${options.agent} again.`,
    );
  });
  hostLost?.catch(() => undefined);
  const unlessHostLost = <T>(work: Promise<T>): Promise<T> =>
    hostLost === undefined ? work : Promise.race([work, hostLost]);
  let code = 0;
  try {
    if (options.prompt !== undefined) {
      const reason = await unlessHostLost(turn(options.prompt));
      if (reason === REFUSAL_STOP_REASON) {
        code = REFUSAL_EXIT_CODE;
      }
    } else {
      out(
        `Type a prompt and press Enter. Ctrl-C stops a turn. Type ${EXIT_COMMAND} or press Ctrl-D to end the session.`,
      );
      for (;;) {
        io.stdout.write("> ");
        const line = await unlessHostLost(lines.next());
        if (line === undefined || line.trim() === EXIT_COMMAND) {
          break;
        }
        if (line.trim() !== "") {
          await unlessHostLost(turn(line));
        }
      }
    }
  } catch (error) {
    throw error instanceof RemoteMemoryError ? new NotReadyError(error.message) : error;
  } finally {
    await cleanupAndReport();
    removeHandlers();
  }
  return code;
}

/** A thrown value's message, for anything that was thrown. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function requireIdentity(home: CommonsHome): Promise<DeviceIdentity> {
  const identity = await new KeyFileIdentityStore(home).load();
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
    return [...this.#open.values()].map((open) => forPage(open.question));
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
    this.#server?.broadcast({ type: "question", question: forPage(question) });
    return new Promise((done, fail) => {
      // The broker says how a question was settled, with the choice, once
      // every answerer has stopped (commands.ts, `questions.onSettled`).
      const close = () => {
        this.#open.delete(question.id);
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

// What "Share all" does: with sync, the agent writes that wait on this device
// are published now; without it, their IDs are kept for later.
function shareOutbox(host: StoreHost, home: CommonsHome, project: string): ShareOutbox {
  const sync = host.sync;
  if (sync === undefined) {
    return fileOutbox(home, project);
  }
  return {
    async add(eventIds) {
      await sync.share(eventIds);
    },
  };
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

/** What a sync command says on a device an admin removed. */
const REMOVED_TEXT =
  "An admin removed this device from the project, so it no longer syncs. What it holds stays here.";

/** How long a sync command (invite, share, rotate, remove) waits for the relay before giving up. */
const RELAY_CONNECT_WAIT_MS = 15_000;

/** How long `commons invite` stays running to let the new member in, by default. */
export const DEFAULT_INVITE_WAIT_MS = 10 * 60 * 1000;

/** The web app's public origin, where invite links point by default. */
export const DEFAULT_SITE_ORIGIN = "https://commons-memory.pages.dev";

/**
 * A question as a paired page gets it: only what the page renders. A
 * permission question's page shows its card, which the view already capped,
 * so the page gets the choices only, never the text with the whole command.
 */
export function forPage(question: Question): Question {
  return question.id.startsWith(PERMISSION_QUESTION_PREFIX)
    ? { id: question.id, text: "", choices: question.choices }
    : question;
}

/**
 * The sites whose pages may pair with the live view, besides 127.0.0.1:
 * COMMONS_WEB_ORIGIN if it names any, which replaces the hosted site, as it
 * does for invite links; else the hosted site.
 */
export function liveWebOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const named = webOriginsFromEnvironment(env);
  return named.length === 0
    ? [DEFAULT_SITE_ORIGIN]
    : named.map((value) => checkedOrigin(value, WEB_ORIGIN_ENV));
}

/**
 * The site invite links point at: --site, then COMMONS_WEB_ORIGIN, then the
 * web app, checked as an origin; a bad --site is a usage error.
 */
export function inviteSite(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = webOriginsFromEnvironment(env)[0];
  const site = flag ?? fromEnv ?? DEFAULT_SITE_ORIGIN;
  // The error names where the bad value came from.
  const source =
    flag !== undefined ? "--site" : fromEnv !== undefined ? WEB_ORIGIN_ENV : "The site";
  return checkedOrigin(site, source);
}

/**
 * A site as a browser names it in its Origin header: scheme, host, and port,
 * nothing else. https://, or http:// only on this machine, as core's
 * createInvite requires. A user name, password, path, query, or fragment is
 * refused rather than dropped, so what someone reads in their shell config
 * is exactly what is allowed: `https://site@evil.example` is refused, never
 * read as `https://evil.example`. One trailing slash is allowed.
 */
export function checkedOrigin(value: string, source: string): string {
  // One strict reading for every site (core's siteOrigin): exactly an
  // origin, as typed, with nothing the URL parser would decode or change.
  const origin = siteOrigin(value);
  if (origin === null) {
    throw new UsageError(
      `${source} must be an https:// origin, such as https://commons.example (http:// only for this machine), in plain ASCII with nothing after the host and port. "${value}" isn't one.`,
    );
  }
  return origin;
}

/**
 * Asks the person at the terminal to confirm a removal, which cannot be
 * undone. Only "yes" (any case) confirms; Enter alone does not. Outside a
 * terminal there is no one to ask, so it is a usage error: the caller must
 * pass --yes. This guards against accidents, not against a program that
 * passes --yes or uses the control socket.
 */
export async function confirmRemoval(io: Io, member: string, project: string): Promise<boolean> {
  if (!isTerminal(io.stdin)) {
    throw new UsageError("remove cannot be undone: pass --yes to confirm it.");
  }
  io.stderr.write(
    `Remove ${terminalSafe(member)} from "${terminalSafe(project)}"? Their devices leave the project for good. Type yes to confirm: `,
  );
  return (await readLine(io.stdin, { blank: true })).toLowerCase() === "yes";
}

// Whether a stream is a terminal a person types into.
export function isTerminal(stream: Readable): boolean {
  return (stream as { isTTY?: boolean }).isTTY === true;
}

/**
 * `commons invite [--project <id>] [--site <origin>] [--wait <minutes>]`:
 * creates an invite link (admins only). If a Commons process holds the
 * project, it creates the invite and lets the new member in. Otherwise this
 * command holds the project, and keeps running to let the member in.
 */
export async function inviteCommand(
  home: CommonsHome,
  options: { project?: string; site?: string; waitMs?: number },
  io: Io,
): Promise<number> {
  const identity = await requireIdentity(home);
  const settings = await resolveSyncedProject(home, options.project);
  const site = inviteSite(options.site);
  const out = (text: string) => io.stdout.write(`${text}\n`);
  const relay = relayUrlOf(settings);
  const printLink = (link: string, expiresAt: number) => {
    out(
      `Invite link for "${terminalSafe(settings.name)}" (works once, until ${new Date(expiresAt).toISOString()}):`,
    );
    out(`  ${link}`);
    out("Send it to one person over a channel you trust. Anyone with the link can join.");
    out(
      `They run: commons connect -${relay === DEFAULT_RELAY_URL ? "" : ` --relay=${relay}`} --as "<their name>", then paste the link.`,
    );
  };
  const reply = await controlRequest(home, settings.id, { op: "invite", site });
  if (reply !== undefined) {
    if (!reply.ok) {
      throw new NotReadyError(reply.error);
    }
    if ("link" in reply) {
      printLink(reply.link, reply.expiresAt);
      out("The Commons process that holds this project lets the new member in.");
    }
    return 0;
  }
  const { host, sync } = await holdProject(home, settings, identity, out);
  try {
    let invite: { link: string; expiresAt: number };
    try {
      invite = await sync.invite(site);
    } catch (error) {
      throw error instanceof SyncError ? new NotReadyError(error.message) : error;
    }
    printLink(invite.link, invite.expiresAt);
    const devices = sync.membership.chain.latest.devices.length;
    const waitMs = options.waitMs ?? DEFAULT_INVITE_WAIT_MS;
    out(
      `Waiting up to ${durationText(waitMs)} to let the new member in. Ctrl-C stops waiting; they can still join while a Commons process for this project runs.`,
    );
    const stop = new AbortController();
    const onInterrupt = () => stop.abort();
    process.once("SIGINT", onInterrupt);
    try {
      // Joined means the relay holds the manifest that lets them in, not only this device.
      const joined = await pollUntil(() => sync.confirmedDevices > devices, waitMs, stop.signal);
      if (joined) {
        out("The new member joined.");
      } else {
        out(
          `Nobody joined${stop.signal.aborted ? " yet" : ` in ${durationText(waitMs)}`}. The link works until ${new Date(invite.expiresAt).toISOString()} while a Commons process for this project runs, such as commons sync --project=${settings.id}.`,
        );
      }
    } finally {
      process.off("SIGINT", onInterrupt);
    }
    await keepServingAgents(host, out);
    return 0;
  } finally {
    await host.close();
  }
}

// A project for a sync command: one made with sync.
async function resolveSyncedProject(
  home: CommonsHome,
  project: string | undefined,
): Promise<ProjectSettings> {
  const settings = await resolveProject(home, project);
  if (settings.sync === undefined) {
    throw new NotReadyError(`Project "${terminalSafe(settings.name)}" was made without sync.`);
  }
  return settings;
}

/**
 * Holds a project in this process, for a sync command when no other Commons
 * process holds it, and waits until the relay answers.
 */
async function holdProject(
  home: CommonsHome,
  settings: ProjectSettings,
  identity: DeviceIdentity,
  out: (text: string) => void,
  requireLive = true,
): Promise<{ host: StoreHost; sync: ProjectSync }> {
  let host: StoreHost;
  try {
    host = await StoreHost.start({
      home,
      settings,
      identity,
      onNotice: (text) => out(`  ${text}`),
    });
  } catch (error) {
    throw error instanceof StoreBusyError
      ? new NotReadyError(
          `Project "${terminalSafe(settings.name)}" is open in another Commons process that does not answer.`,
        )
      : error;
  }
  const sync = host.sync;
  if (sync?.removed === true) {
    await host.close();
    throw new NotReadyError(REMOVED_TEXT);
  }
  const failed = sync?.status().failed;
  if (failed !== undefined) {
    await host.close();
    throw new NotReadyError(syncOffText(failed));
  }
  if (
    sync === undefined ||
    (requireLive &&
      !(await pollUntil(() => sync.client.status.state === "live", RELAY_CONNECT_WAIT_MS)))
  ) {
    await host.close();
    throw new NotReadyError(
      sync === undefined
        ? `Project "${terminalSafe(settings.name)}" has no sync.`
        : `Could not reach the relay at ${sync.relay}. Check the network. (A project keeps the relay it was created or joined with.)`,
    );
  }
  return { host, sync };
}

// Agents' `commons mcp` that connected to this process while it held the
// project would end with it, so it keeps running until they stop.
async function keepServingAgents(host: StoreHost, out: (text: string) => void): Promise<void> {
  if (host.connections === 0) {
    return;
  }
  out(
    "Agents use this project through this process, so it keeps running until they stop. Ctrl-C stops it.",
  );
  const stop = new AbortController();
  const onInterrupt = () => stop.abort();
  process.once("SIGINT", onInterrupt);
  try {
    await pollUntil(() => host.connections === 0, Number.POSITIVE_INFINITY, stop.signal);
  } finally {
    process.off("SIGINT", onInterrupt);
  }
}

/** `commons rotate`: a new project key, sealed to every device in the project (admins only). */
export async function rotateCommand(
  home: CommonsHome,
  options: { project?: string },
  io: Io,
): Promise<number> {
  const identity = await requireIdentity(home);
  const settings = await resolveSyncedProject(home, options.project);
  const out = (text: string) => io.stdout.write(`${text}\n`);
  const report = (result: RotateResult) => {
    out(
      `Rotated the key of "${terminalSafe(settings.name)}" to epoch ${result.epoch}, sealed to ${plural(result.devices, "device")}.`,
    );
    if (result.droppedInvites > 0) {
      out(
        `${plural(result.droppedInvites, "open invite")} stopped working, because ${result.droppedInvites === 1 ? "its link holds" : "their links hold"} the old key. Make a new one with commons invite.`,
      );
    }
  };
  return runSyncOp(
    home,
    settings,
    identity,
    { op: "rotate" },
    out,
    async (sync) => {
      report(await sync.rotate());
    },
    (reply) => {
      if ("rotated" in reply) {
        report(reply.rotated);
      }
    },
  );
}

/** `commons remove <member>`: drops the member's devices and rotates the key without them (admins only). */
export async function removeCommand(
  home: CommonsHome,
  options: { project?: string; member: string; yes?: boolean },
  io: Io,
): Promise<number> {
  const identity = await requireIdentity(home);
  const settings = await resolveSyncedProject(home, options.project);
  const out = (text: string) => io.stdout.write(`${text}\n`);
  if (options.yes !== true && !(await confirmRemoval(io, options.member, settings.name))) {
    out("Nothing was removed.");
    return 1;
  }
  const report = (result: RemoveResult) => {
    out(
      result.rotated
        ? `Removed ${terminalSafe(result.name)} (member ${terminalSafe(result.member)}, ${plural(result.removed, "device")}) from "${terminalSafe(settings.name)}". The key rotated to epoch ${result.epoch}, so they cannot read what is written from now on. What they already had stays with them.`
        : `Recorded the removal of ${terminalSafe(result.name)}'s ${plural(result.removed, "device")}, which an earlier remove did not finish. Their devices were already out of the project; nothing rotated, and the key stays at epoch ${result.epoch}.`,
    );
    if (result.droppedInvites > 0) {
      out(
        `${plural(result.droppedInvites, "open invite")} stopped working. Make a new one with commons invite.`,
      );
    }
  };
  return runSyncOp(
    home,
    settings,
    identity,
    { op: "remove", member: options.member },
    out,
    async (sync) => {
      report(await sync.remove(options.member));
    },
    (reply) => {
      if ("removed" in reply) {
        report(reply.removed);
      }
    },
  );
}

type RotateResult = Awaited<ReturnType<ProjectSync["rotate"]>>;
type RemoveResult = Awaited<ReturnType<ProjectSync["remove"]>>;

// Runs a sync operation through the process that holds the project, or in a
// process of its own that waits until what it wrote reached the relay.
async function runSyncOp(
  home: CommonsHome,
  settings: ProjectSettings,
  identity: DeviceIdentity,
  request: ControlRequest,
  out: (text: string) => void,
  here: (sync: ProjectSync) => Promise<void>,
  there: (reply: Extract<ControlReply, { ok: true }>) => void,
  requireLive = true,
): Promise<number> {
  const reply = await controlRequest(home, settings.id, request);
  if (reply !== undefined) {
    if (!reply.ok) {
      throw new NotReadyError(reply.error);
    }
    there(reply);
    return 0;
  }
  const { host, sync } = await holdProject(home, settings, identity, out, requireLive);
  try {
    try {
      await here(sync);
    } catch (error) {
      throw error instanceof SyncError ? new NotReadyError(error.message) : error;
    }
    const sent = await pollUntil(
      () => sync.client.status.state === "live" && sync.client.status.outbox === 0,
      RELAY_CONNECT_WAIT_MS,
    );
    if (!sent) {
      out(
        "Not everything reached the relay yet. It goes when a Commons process for this project reaches it, such as commons sync.",
      );
    }
    await keepServingAgents(host, out);
    return 0;
  } finally {
    await host.close();
  }
}

/** `commons status [--project <id>]`: each project's sync state and last sync time. */
export async function statusCommand(
  home: CommonsHome,
  options: { project?: string },
  io: Io,
): Promise<number> {
  await requireIdentity(home);
  const ids = options.project === undefined ? await listProjects(home) : [options.project];
  if (ids.length === 0) {
    io.stdout.write('No projects yet. Create one with: commons connect --new "<name>"\n');
    return 0;
  }
  for (const id of ids) {
    const settings = await loadProjectSettings(home, id);
    io.stdout.write(`${statusLines(settings, await currentStatus(home, settings)).join("\n")}\n`);
  }
  return 0;
}

// The live state from the process that holds the project, else the last one it wrote.
async function currentStatus(
  home: CommonsHome,
  settings: ProjectSettings,
): Promise<{ status: SyncStatusFile | null; running: boolean }> {
  const reply = await controlRequest(home, settings.id, { op: "status" });
  if (reply?.ok === true && "status" in reply) {
    return { status: reply.status, running: true };
  }
  const saved = (await readJsonFile(home.syncStatusFile(settings.id))) as
    | SyncStatusFile
    | undefined;
  return { status: saved ?? null, running: false };
}

const RESTART_TEXT = "Start Commons again to retry; if sync stays off, update Commons.";

// What a command that needs sync says when sync is off for the project.
function syncOffText(failed: string): string {
  return `Sync is off for this project. ${terminalSafe(failed)} ${RESTART_TEXT}`;
}

/** The lines `commons status` prints for one project. */
export function statusLines(
  settings: ProjectSettings,
  { status, running }: { status: SyncStatusFile | null; running: boolean },
  now = Date.now(),
): string[] {
  const lines = [`${terminalSafe(settings.name)} (${settings.id})`];
  if (settings.sync === undefined) {
    return [...lines, "  Sync: none. This project was made without sync."];
  }
  // The relay the next process uses, which is the one the settings keep.
  lines.push(`  Relay: ${relayUrlOf(settings)}`);
  if (status?.state === "removed") {
    lines.push(
      "  Sync: removed. An admin removed this device from the project. What it holds stays here.",
    );
    return lines;
  }
  if (running && status?.failed !== undefined) {
    lines.push(`  Sync: off. ${terminalSafe(status.failed)} Writes are refused. ${RESTART_TEXT}`);
    return lines;
  }
  if (!running) {
    lines.push(
      `  Sync: not running. No Commons process holds this project; start one with commons sync --project=${settings.id}`,
    );
    if (status?.waitingForAdmin === true) {
      lines.push(
        "  This device is still waiting for an admin to let it in. It finishes joining while commons sync runs.",
      );
    }
    if (status?.failed !== undefined) {
      lines.push(`  Last run: sync was off. ${terminalSafe(status.failed)} ${RESTART_TEXT}`);
    }
  } else if (status?.waitingForAdmin === true) {
    lines.push("  Sync: waiting for an admin's device to let this device in.");
  } else {
    lines.push(`  Sync: ${stateText(status?.state)}`);
  }
  if (status !== null) {
    lines.push(
      `  Last in sync: ${status.lastSyncAt === null ? "never" : `${agoText(now - status.lastSyncAt)} (${new Date(status.lastSyncAt).toISOString()})`}`,
    );
    lines.push(`  Waiting to send: ${status.outbox} ${status.outbox === 1 ? "change" : "changes"}`);
    if (status.unshared > 0) {
      lines.push(
        // Private facts are not counted: they never leave this device, so
        // commons share cannot send them, though a turn's "keep" kept them too.
        `  Not shared yet: ${plural(status.unshared, "agent write")} (commons share sends them; private facts stay on this device and are not counted)`,
      );
    }
    lines.push(
      `  Members' devices: ${status.devices}${status.admin ? ", and this device is an admin" : ""}`,
    );
    if (status.epoch !== undefined && status.epoch > 0) {
      lines.push(`  Key epoch: ${status.epoch}`);
    }
    if (typeof status.pendingManifest === "number") {
      lines.push(
        `  Not confirmed by the relay yet: manifest version ${status.pendingManifest}, a change this device made. It goes when this device reaches the relay; do not make it again.`,
      );
    }
  }
  return lines;
}

// The client's state in words for the person.
function stateText(state: SyncStatusFile["state"] | undefined): string {
  switch (state) {
    case "live":
      return "live";
    case "idle":
    case "connecting":
    case "joining":
      return "connecting to the relay (it retries until the relay answers)";
    case "paused":
      return "paused";
    case "stopped":
      return "stopped";
    case "removed":
      return "removed. An admin removed this device from the project. What it holds stays here.";
    default:
      return "unknown";
  }
}

/** A wait for the person: seconds below a minute, else minutes. */
function durationText(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return plural(seconds, "second");
  }
  return plural(Math.round(seconds / 60), "minute");
}

function agoText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) {
    return `${seconds} s ago`;
  }
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

/**
 * `commons sync [--project <id>]`: holds the project and keeps it synced
 * until Ctrl-C. Agents' `commons mcp` processes pass through it.
 */
export async function syncCommand(
  home: CommonsHome,
  options: { project?: string },
  io: Io,
): Promise<number> {
  const identity = await requireIdentity(home);
  const settings = await resolveProject(home, options.project);
  if (settings.sync === undefined) {
    throw new NotReadyError(`Project "${settings.name}" was made without sync.`);
  }
  const out = (text: string) => io.stdout.write(`${text}\n`);
  let host: StoreHost;
  try {
    host = await StoreHost.start({
      home,
      settings,
      identity,
      onNotice: (text) => out(`  ${text}`),
    });
  } catch (error) {
    throw error instanceof StoreBusyError
      ? new NotReadyError(
          `Project "${settings.name}" is open in another Commons process, which syncs it.`,
        )
      : error;
  }
  const sync = host.sync;
  if (sync?.removed === true) {
    await host.close();
    throw new NotReadyError(REMOVED_TEXT);
  }
  const failed = sync?.status().failed;
  if (failed !== undefined) {
    await host.close();
    throw new NotReadyError(syncOffText(failed));
  }
  out(`Syncing "${terminalSafe(settings.name)}" through ${sync?.relay}. Ctrl-C stops.`);
  const stopped = new Promise<keyof typeof SIGNAL_EXIT_CODES | "removed">((resolve) => {
    process.once("SIGINT", () => resolve("SIGINT"));
    process.once("SIGTERM", () => resolve("SIGTERM"));
    process.once("SIGHUP", () => resolve("SIGHUP"));
    // A removal stops sync for good, so the command ends with it.
    void pollUntil(() => sync?.removed === true, Number.POSITIVE_INFINITY).then(() =>
      resolve("removed"),
    );
  });
  const signal = await stopped;
  await host.close();
  if (signal === "removed") {
    throw new NotReadyError(REMOVED_TEXT);
  }
  out("Stopped.");
  return signal === "SIGINT" ? 0 : SIGNAL_EXIT_CODES[signal];
}

/**
 * `commons share`: publishes the agent writes that wait on this device,
 * through the process that holds the project, or by holding it here until
 * they are sent.
 */
export async function shareCommand(
  home: CommonsHome,
  options: { project?: string },
  io: Io,
): Promise<number> {
  const identity = await requireIdentity(home);
  const settings = await resolveSyncedProject(home, options.project);
  const out = (text: string) => io.stdout.write(`${text}\n`);
  return runSyncOp(
    home,
    settings,
    identity,
    { op: "share" },
    out,
    async (sync) => {
      out(`Shared ${plural(await sync.share(), "item")}.`);
    },
    (reply) => {
      if ("shared" in reply) {
        out(
          `Shared ${plural(reply.shared, "item")}. The Commons process that holds the project sends them.`,
        );
      }
    },
    // Sharing works offline: the writes wait in the outbox for the relay.
    false,
  );
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
