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
// Every other known agent speaks ACP itself (the ACP registry at
// agentclientprotocol.com lists them): `commons run <agent>` starts its CLI
// when it is on PATH, and otherwise says how to install it and log in.
// Commons never installs a third-party agent. KNOWN_AGENTS is the one table.
//
// Kiro runs as `kiro-cli acp --agent-engine v2`: its v3 engine, the default
// in kiro-cli 3.9.0, ignores the MCP servers session/new names, so the
// session would have no Commons tools. It needs no --agent.

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { ndJsonStream, type Stream } from "@agentclientprotocol/sdk";
import { type CommonsHome, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, readJsonFile } from "../home.js";
import { PACKAGE_DIR } from "../package-dir.js";

/** Thrown for an agent with no known adapter and no --adapter command. */
export class UnknownAgentError extends Error {
  override readonly name = "UnknownAgentError";
}

/** Thrown when installing a pinned adapter fails. */
export class AdapterInstallError extends Error {
  override readonly name = "AdapterInstallError";
}

/** An ACP adapter on npm, pinned with a lockfile in apps/daemon/adapters/<agent>. */
export type AdapterPackage = { package: string; version: string };

/** One agent `commons run` knows by name. */
export type KnownAgent = {
  /** What `commons run <name>` takes, and the agent id its writes carry. */
  name: string;
  /** The pinned adapter Commons installs, for Claude and Codex. */
  adapter?: AdapterPackage;
  /** Otherwise the agent's own CLI on PATH, with its arguments for ACP mode. */
  command?: { binary: string; args: readonly string[] };
  /** How to install it, when it is not on PATH. */
  install: string;
  /** How to log in, when it starts without a login. */
  login: string;
};

/** The agents `commons run` knows, by the ACP registry and each agent's docs. */
export const KNOWN_AGENTS: readonly KnownAgent[] = [
  {
    name: "claude",
    adapter: { package: "@agentclientprotocol/claude-agent-acp", version: "0.114.0" },
    install: "Commons installs its adapter on the first run.",
    login: "Run claude once in a terminal and log in, then try again.",
  },
  {
    name: "codex",
    adapter: { package: "@agentclientprotocol/codex-acp", version: "2.13.0" },
    install: "Commons installs its adapter on the first run.",
    login: "Run codex login, then try again.",
  },
  {
    name: "gemini",
    command: { binary: "gemini", args: ["--acp"] },
    install:
      "Install the Gemini CLI 0.33.0 or later, the first with --acp: npm install -g @google/gemini-cli (https://geminicli.com).",
    login: "Run gemini once in a terminal and sign in, then try again.",
  },
  {
    name: "kiro",
    command: { binary: "kiro-cli", args: ["acp", "--agent-engine", "v2"] },
    install: "Install the Kiro CLI (https://kiro.dev/docs/cli/).",
    login: "Log in with kiro-cli login, then try again.",
  },
  {
    name: "qwen",
    command: { binary: "qwen", args: ["--acp"] },
    install:
      "Install Qwen Code 0.6.1 or later, the first with --acp: npm install -g @qwen-code/qwen-code (https://qwenlm.github.io/qwen-code-docs/).",
    login: "Run qwen once in a terminal and sign in, then try again.",
  },
  {
    name: "opencode",
    command: { binary: "opencode", args: ["acp"] },
    install: "Install OpenCode: npm install -g opencode-ai (https://opencode.ai/docs/).",
    login: "Run opencode auth login, then try again.",
  },
  {
    name: "goose",
    command: { binary: "goose", args: ["acp"] },
    install: "Install Goose (https://block.github.io/goose/).",
    login: "Run goose configure to choose a provider, then try again.",
  },
  {
    name: "copilot",
    command: { binary: "copilot", args: ["--acp", "--stdio"] },
    install:
      "Install the GitHub Copilot CLI: npm install -g @github/copilot (https://docs.github.com/copilot).",
    login: "Run copilot once in a terminal and log in with /login, then try again.",
  },
  {
    name: "kimi",
    command: { binary: "kimi", args: ["acp"] },
    install:
      "Install the Kimi CLI: uv tool install kimi-cli (https://moonshotai.github.io/kimi-code/).",
    login: "Run kimi once in a terminal and log in with /login, then try again.",
  },
  {
    name: "vibe",
    command: { binary: "vibe-acp", args: [] },
    install: "Install Mistral Vibe: uv tool install mistral-vibe (https://docs.mistral.ai/vibe/).",
    login: "Run vibe once in a terminal to set your Mistral API key, then try again.",
  },
  {
    name: "junie",
    command: { binary: "junie", args: ["--acp", "true"] },
    install: "Install the Junie CLI (https://junie.jetbrains.com/docs/).",
    login: "Run junie once in a terminal and log in, then try again.",
  },
  {
    name: "auggie",
    command: { binary: "auggie", args: ["--acp"] },
    install:
      "Install the Augment CLI: npm install -g @augmentcode/auggie (https://docs.augmentcode.com/cli/).",
    login: "Run auggie login, then try again.",
  },
  {
    name: "openhands",
    command: { binary: "openhands", args: ["acp"] },
    install:
      "Install the OpenHands CLI: uv tool install openhands --python 3.12 (https://docs.openhands.dev/).",
    login: "Run openhands once in a terminal to set up your model provider, then try again.",
  },
];

/** A known agent by name, or undefined. */
export function knownAgent(name: string): KnownAgent | undefined {
  return KNOWN_AGENTS.find((agent) => agent.name === name);
}

/** The pinned adapters, by agent: each has a folder in apps/daemon/adapters. */
export const AGENT_ADAPTERS: Readonly<Record<string, AdapterPackage>> = Object.fromEntries(
  KNOWN_AGENTS.flatMap((agent) =>
    agent.adapter === undefined ? [] : [[agent.name, agent.adapter]],
  ),
);

/** Thrown when an agent's CLI is not on PATH: Commons does not install a third-party agent. */
export class MissingAgentError extends Error {
  override readonly name = "MissingAgentError";
}

/**
 * The full path of `binary` on PATH, or undefined. Only absolute PATH entries
 * count, so a relative one such as "." never picks a file from the current
 * folder, and only a regular file that this user may run. Windows looks for
 * .cmd and .exe only: an npm install puts a shell script with the bare name
 * beside them, which Windows cannot run.
 */
export function findOnPath(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const windows = process.platform === "win32";
  const names = windows ? [`${binary}.cmd`, `${binary}.exe`] : [binary];
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) {
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (isRunnableFile(path, windows)) {
        return path;
      }
    }
  }
  return undefined;
}

// A regular file, and on Unix one this user may execute.
function isRunnableFile(path: string, windows: boolean): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    if (!windows) {
      accessSync(path, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/** The public registry, the only one Commons installs from. */
export const NPM_REGISTRY = "https://registry.npmjs.org/";

/** The folder that holds each adapter's package.json and lockfile. */
export const BUNDLED_ADAPTERS_DIR = join(PACKAGE_DIR, "adapters");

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
  const known = knownAgent(agent);
  if (known === undefined) {
    throw new UnknownAgentError(
      `Commons does not know the agent "${agent}". Run commons agents for the list, or pass --adapter with an ACP command.`,
    );
  }
  if (known.adapter !== undefined) {
    return { kind: "pinned", agent, adapter: known.adapter };
  }
  const command = known.command as NonNullable<KnownAgent["command"]>;
  const path = findOnPath(command.binary, env);
  if (path === undefined) {
    throw new MissingAgentError(
      `Commons cannot find ${command.binary} on PATH. ${known.install} ${known.login}`,
    );
  }
  return { kind: "command", command: [path, ...command.args] };
}

/**
 * The npm arguments that install an adapter from its lockfile. The user and
 * global config are two empty files; npm refuses one file for both.
 */
export function npmCiArguments(emptyUserConfig: string, emptyGlobalConfig: string): string[] {
  return [
    "ci",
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
      await (options.runNpm ?? runNpm)(npmCiArguments(emptyUser, emptyGlobal), target);
    } catch (error) {
      throw new AdapterInstallError(
        `Could not install ${options.adapter.package}@${options.adapter.version}: ${(error as Error).message}`,
      );
    }
    await writeFile(marker, `${digest}\n`, { mode: PRIVATE_FILE_MODE });
  }
  return [process.execPath, await adapterScript(target, options.adapter.package)];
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
