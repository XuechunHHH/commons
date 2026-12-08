// Installs and starts an agent's ACP adapter as a child process over stdio.
//
// LLD-03 names @zed-industries/claude-code-acp and @zed-industries/codex-acp.
// Both are deprecated on npm and renamed: @agentclientprotocol/claude-agent-acp
// and @agentclientprotocol/codex-acp (still Apache-2.0, same maintainers).
// They are not dependencies of Commons: the Claude adapter pulls in Anthropic's
// Claude Agent SDK, which has its own license.
//
// Each adapter is pinned with its whole dependency tree: apps/daemon/adapters/
// <agent> holds a package.json and a lockfile, which `npm run check:lockfile`
// checks like the repo's own. The first `commons run <agent>` copies them to
// ~/.commons/adapters/<agent> and runs `npm ci` there with install scripts off,
// the public registry, and empty npm config files, so neither the person's npm
// config nor a repo's .npmrc can change what is installed. Commons then starts
// the adapter's own script with Node.js, which also works on Windows without a
// shell. COMMONS_ACP_<AGENT> or --adapter replaces the command.
//
// Kiro and Gemini speak ACP themselves. `commons run kiro` starts the Kiro CLI
// found on PATH as `kiro-cli acp --agent-engine v2`; it is not on npm, so
// Commons installs nothing for it. Its v3 engine (the default in kiro-cli
// 3.9.0) ignores the MCP servers that session/new names, so the session
// would have no Commons tools; the v2 engine connects them. It needs no
// --agent: the default agent takes the servers. `commons run gemini` starts a `gemini` found on PATH as
// `gemini --acp`, and otherwise installs the pinned Gemini CLI
// (@google/gemini-cli, Apache-2.0) like the adapters above, without its
// optional native modules (keytar, node-pty), whose install scripts never run.

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ndJsonStream, type Stream } from "@agentclientprotocol/sdk";
import { type CommonsHome, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, readJsonFile } from "../home.js";

/** Thrown for an agent with no known adapter and no --adapter command. */
export class UnknownAgentError extends Error {
  override readonly name = "UnknownAgentError";
}

/** Thrown when installing a pinned adapter fails. */
export class AdapterInstallError extends Error {
  override readonly name = "AdapterInstallError";
}

/** An ACP adapter on npm. */
export type AdapterPackage = {
  package: string;
  version: string;
  /** Arguments its command takes to speak ACP. */
  args?: readonly string[];
  /** Install without optional dependencies, such as native modules that need install scripts. */
  omitOptional?: boolean;
};

/** The adapters `commons run <agent>` installs. Each has a folder in apps/daemon/adapters. */
export const AGENT_ADAPTERS = {
  claude: { package: "@agentclientprotocol/claude-agent-acp", version: "0.114.0" },
  codex: { package: "@agentclientprotocol/codex-acp", version: "2.13.0" },
  gemini: { package: "@google/gemini-cli", version: "0.72.1", args: ["--acp"], omitOptional: true },
} as const satisfies Record<string, AdapterPackage>;

/** An agent CLI that speaks ACP itself, found on PATH. */
export type AgentCommand = {
  /** The program to find on PATH. */
  binary: string;
  /** Its arguments for ACP mode. */
  args: readonly string[];
  /** What to tell the person when it is not on PATH. */
  missing: string;
  /** The adapter to install when it is not on PATH, if there is one. */
  fallback?: keyof typeof AGENT_ADAPTERS;
};

/** The agents `commons run <agent>` starts from a CLI on PATH. */
export const AGENT_COMMANDS = {
  kiro: {
    binary: "kiro-cli",
    args: ["acp", "--agent-engine", "v2"],
    missing:
      "Commons cannot find kiro-cli on PATH. Install the Kiro CLI, log in with kiro-cli login, then try again.",
  },
  gemini: {
    binary: "gemini",
    args: ["--acp"],
    missing: "",
    fallback: "gemini",
  },
} as const satisfies Record<string, AgentCommand>;

/** How to log in to each agent, for a session that fails to start without a login. */
export const AGENT_LOGINS: Record<string, string> = {
  claude: "Run claude once in a terminal and log in, then try again.",
  codex: "Run codex login, then try again.",
  kiro: "Log in with kiro-cli login, then try again.",
  gemini: "Run gemini once in a terminal and log in, then try again.",
};

/** Every agent `commons run` knows by name. */
export const KNOWN_AGENTS: readonly string[] = [
  ...new Set([...Object.keys(AGENT_ADAPTERS), ...Object.keys(AGENT_COMMANDS)]),
].sort();

/** Thrown when an agent's CLI is not on PATH and nothing can be installed for it. */
export class MissingAgentError extends Error {
  override readonly name = "MissingAgentError";
}

/** The full path of `binary` on PATH, or undefined. Windows also tries .cmd and .exe. */
export function findOnPath(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const windows = process.platform === "win32";
  const names = windows ? [binary, `${binary}.cmd`, `${binary}.exe`] : [binary];
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (dir === "") {
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (existsSync(path)) {
        return path;
      }
    }
  }
  return undefined;
}

/** The public registry, the only one Commons installs from. */
export const NPM_REGISTRY = "https://registry.npmjs.org/";

/** The folder that holds each adapter's package.json and lockfile. */
export const BUNDLED_ADAPTERS_DIR = fileURLToPath(new URL("../../adapters/", import.meta.url));

/** The file in an installed adapter folder that records which lockfile it was installed from. */
export const INSTALLED_MARKER = ".commons-installed";

/** How long a stopped adapter has to exit before it is killed. */
export const ADAPTER_STOP_GRACE_MS = 2_000;

/** How often `stop` checks whether the adapter's processes are gone. */
const STOP_POLL_MS = 50;

/** The last part of an adapter's stderr kept to explain a failed start. */
const MAX_STDERR_CHARS = 4_000;

/** The environment variable that replaces an agent's adapter command. */
export function adapterEnvName(agent: string): string {
  return `COMMONS_ACP_${agent.toUpperCase()}`;
}

/** How to start an agent: a command the person gave, or a pinned adapter to install. */
export type AdapterChoice =
  | { kind: "command"; command: string[] }
  | { kind: "pinned"; agent: string; adapter: AdapterPackage };

/**
 * How to start an agent: the person's command (--adapter or
 * COMMONS_ACP_<AGENT>), its own CLI on PATH, or its pinned adapter.
 */
export function chooseAdapter(
  agent: string,
  override: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): AdapterChoice {
  const custom = override ?? env[adapterEnvName(agent)];
  if (custom !== undefined && custom.trim() !== "") {
    return { kind: "command", command: custom.trim().split(/\s+/) };
  }
  const cli = (AGENT_COMMANDS as Record<string, AgentCommand>)[agent];
  if (cli !== undefined) {
    const path = findOnPath(cli.binary, env);
    if (path !== undefined) {
      return { kind: "command", command: [path, ...cli.args] };
    }
    if (cli.fallback === undefined) {
      throw new MissingAgentError(cli.missing);
    }
  }
  const adapter = (AGENT_ADAPTERS as Record<string, AdapterPackage>)[cli?.fallback ?? agent];
  if (adapter === undefined) {
    throw new UnknownAgentError(
      `Commons does not know the agent "${agent}". Use ${KNOWN_AGENTS.join(", ")}, or pass --adapter with an ACP command.`,
    );
  }
  return { kind: "pinned", agent, adapter };
}

/**
 * The npm arguments that install an adapter from its lockfile. The user and
 * global config are two empty files; npm refuses one file for both.
 */
export function npmCiArguments(
  emptyUserConfig: string,
  emptyGlobalConfig: string,
  omitOptional = false,
): string[] {
  return [
    "ci",
    ...(omitOptional ? ["--omit=optional"] : []),
    "--ignore-scripts",
    `--registry=${NPM_REGISTRY}`,
    `--userconfig=${emptyUserConfig}`,
    `--globalconfig=${emptyGlobalConfig}`,
    "--no-audit",
    "--no-fund",
    "--workspaces=false",
  ];
}

/** Runs npm with arguments in a folder. Tests replace it. */
export type NpmRunner = (args: readonly string[], cwd: string) => Promise<void>;

/**
 * Installs a pinned adapter into ~/.commons/adapters/<agent> if it is not
 * installed from the current lockfile yet, and returns the command that
 * starts it. `onInstall` is called before a download starts.
 */
export async function installAdapter(options: {
  home: CommonsHome;
  agent: string;
  adapter: AdapterPackage;
  bundledDir?: string;
  runNpm?: NpmRunner;
  onInstall?: () => void;
}): Promise<string[]> {
  const source = join(options.bundledDir ?? BUNDLED_ADAPTERS_DIR, options.agent);
  const target = join(options.home.adaptersDir, options.agent);
  const lockfile = await readFile(join(source, "package-lock.json"));
  const digest = createHash("sha256").update(lockfile).digest("hex");
  const marker = join(target, INSTALLED_MARKER);
  const installed = existsSync(marker) ? (await readFile(marker, "utf8")).trim() : "";
  if (installed !== digest) {
    options.onInstall?.();
    await rm(join(target, "node_modules"), { recursive: true, force: true });
    await mkdir(target, { recursive: true, mode: PRIVATE_DIR_MODE });
    await copyFile(join(source, "package.json"), join(target, "package.json"));
    await copyFile(join(source, "package-lock.json"), join(target, "package-lock.json"));
    const emptyUser = join(options.home.adaptersDir, "empty-user.npmrc");
    const emptyGlobal = join(options.home.adaptersDir, "empty-global.npmrc");
    for (const file of [emptyUser, emptyGlobal]) {
      await writeFile(file, "", { mode: PRIVATE_FILE_MODE });
    }
    try {
      await (options.runNpm ?? runNpm)(
        npmCiArguments(emptyUser, emptyGlobal, options.adapter.omitOptional === true),
        target,
      );
    } catch (error) {
      throw new AdapterInstallError(
        `Could not install ${options.adapter.package}@${options.adapter.version}: ${(error as Error).message}`,
      );
    }
    await writeFile(marker, `${digest}\n`, { mode: PRIVATE_FILE_MODE });
  }
  return [
    process.execPath,
    await adapterScript(target, options.adapter.package),
    ...(options.adapter.args ?? []),
  ];
}

// The JavaScript file an installed package's bin runs.
async function adapterScript(folder: string, name: string): Promise<string> {
  const packageDir = join(folder, "node_modules", ...name.split("/"));
  const manifest = (await readJsonFile(join(packageDir, "package.json"))) as
    | { bin?: string | Record<string, string> }
    | undefined;
  const bin = manifest?.bin;
  const script = typeof bin === "string" ? bin : Object.values(bin ?? {})[0];
  if (script === undefined) {
    throw new AdapterInstallError(`${name} in ${folder} has no command to run.`);
  }
  return join(packageDir, script);
}

// npm, run by this Node.js, so no shell is needed on Windows.
const runNpm: NpmRunner = (args, cwd) =>
  new Promise((resolve, reject) => {
    const cli = npmCliPath();
    const child =
      cli === undefined
        ? spawn("npm", args, { cwd, stdio: "inherit", shell: process.platform === "win32" })
        : spawn(process.execPath, [cli, ...args], { cwd, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`npm ci exited with code ${code}`)),
    );
  });

function npmCliPath(): string | undefined {
  const node = dirname(process.execPath);
  const candidates = [
    process.env.npm_execpath,
    join(node, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    join(node, "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  return candidates.find(
    (path): path is string => path?.endsWith("npm-cli.js") === true && existsSync(path),
  );
}

/** A running adapter and the ACP stream to it. */
export type AdapterProcess = {
  child: ChildProcess;
  stream: Stream;
  /** The end of the adapter's stderr, for error messages. */
  stderr: () => string;
  /** Resolves when the adapter ends, or could not be started at all. */
  ended: Promise<{ code: number | null; spawnError?: NodeJS.ErrnoException }>;
  /** Stops the adapter and every process it started, waiting for them to exit. */
  stop: () => Promise<void>;
  /** Kills the adapter's processes at once, without waiting. For process exit. */
  kill: () => void;
};

/**
 * Spawns the adapter with its stdin and stdout as the ACP stream. On Unix it
 * gets its own process group, so a Ctrl-C in the terminal reaches only
 * Commons, which then cancels the turn through `session/cancel`.
 */
export function spawnAdapter(command: readonly string[], cwd: string): AdapterProcess {
  const [file, ...args] = command;
  if (file === undefined) {
    throw new Error("The adapter command is empty.");
  }
  const windows = process.platform === "win32";
  const child = spawn(file, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
    detached: !windows,
    // Windows runs .cmd and .bat files only through a shell.
    shell: windows && /\.(cmd|bat)$/i.test(file),
  });
  let exited = false;
  const ended = new Promise<{ code: number | null; spawnError?: NodeJS.ErrnoException }>(
    (resolve) => {
      // A command that cannot be started emits "error" instead of "exit".
      child.once("error", (error: NodeJS.ErrnoException) => {
        exited = true;
        resolve({ code: null, spawnError: error });
      });
      child.once("exit", (code) => {
        exited = true;
        resolve({ code });
      });
    },
  );
  // Writing to an adapter that never started, or already exited, must not crash Commons.
  child.stdin?.on("error", () => undefined);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-MAX_STDERR_CHARS);
  });
  if (child.stdin === null || child.stdout === null) {
    throw new Error("The adapter has no stdio.");
  }
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );
  const signal = (name: NodeJS.Signals) => {
    if (child.pid === undefined) {
      return;
    }
    try {
      // The negative pid names the whole group: the adapter and what it started.
      process.kill(windows ? child.pid : -child.pid, name);
    } catch {
      // Already gone.
    }
  };
  // Whether any process in the adapter's group is still running.
  const groupAlive = () => {
    if (child.pid === undefined) {
      return false;
    }
    try {
      process.kill(windows ? child.pid : -child.pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // SIGTERM to the group, then SIGKILL to whatever is left after the grace
  // period, the adapter itself or anything it started that ignores SIGTERM.
  const stop = async () => {
    child.stdin?.end();
    signal("SIGTERM");
    for (let waited = 0; waited < ADAPTER_STOP_GRACE_MS && groupAlive(); waited += STOP_POLL_MS) {
      await sleep(STOP_POLL_MS);
    }
    if (groupAlive()) {
      signal("SIGKILL");
    }
    if (!exited) {
      await ended;
    }
  };
  // Synchronous, for process exit: kill the group without waiting.
  const kill = () => signal("SIGKILL");
  return { child, stream, stderr: () => stderr, ended, stop, kill };
}
