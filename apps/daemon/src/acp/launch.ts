// Starts an agent's ACP adapter as a child process over stdio.
//
// LLD-03 names @zed-industries/claude-code-acp and @zed-industries/codex-acp.
// Both are deprecated on npm and renamed: @agentclientprotocol/claude-agent-acp
// and @agentclientprotocol/codex-acp (still Apache-2.0, same maintainers). The
// launcher uses the new names, pinned, through npx with install scripts off.
// They are not dependencies of Commons: the Claude adapter pulls in Anthropic's
// Claude Agent SDK, which has its own license, so the person's npx fetches it
// when they first run the agent. COMMONS_ACP_<AGENT> or --adapter replaces the
// command, for example with an adapter installed globally.

import { type ChildProcess, spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { ndJsonStream, type Stream } from "@agentclientprotocol/sdk";

/** Thrown for an agent with no known adapter and no --adapter command. */
export class UnknownAgentError extends Error {
  override readonly name = "UnknownAgentError";
}

/** An ACP adapter on npm. */
export type AdapterPackage = { package: string; version: string; bin: string };

/** The adapters `commons run <agent>` knows. */
export const AGENT_ADAPTERS = {
  claude: {
    package: "@agentclientprotocol/claude-agent-acp",
    version: "0.114.0",
    bin: "claude-agent-acp",
  },
  codex: { package: "@agentclientprotocol/codex-acp", version: "2.13.0", bin: "codex-acp" },
} as const satisfies Record<string, AdapterPackage>;

export type KnownAgent = keyof typeof AGENT_ADAPTERS;

/** The public registry, the only one Commons installs from. */
export const NPM_REGISTRY = "https://registry.npmjs.org/";

/** The last part of an adapter's stderr kept to explain a failed start. */
const MAX_STDERR_CHARS = 4_000;

/** The environment variable that replaces an agent's adapter command. */
export function adapterEnvName(agent: string): string {
  return `COMMONS_ACP_${agent.toUpperCase()}`;
}

/** The command that starts an agent's adapter: an override, or npx with the pinned package. */
export function adapterCommand(
  agent: string,
  override: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const custom = override ?? env[adapterEnvName(agent)];
  if (custom !== undefined && custom.trim() !== "") {
    return custom.trim().split(/\s+/);
  }
  const adapter = (AGENT_ADAPTERS as Record<string, AdapterPackage>)[agent];
  if (adapter === undefined) {
    throw new UnknownAgentError(
      `Commons does not know the agent "${agent}". Use claude or codex, or pass --adapter with an ACP command.`,
    );
  }
  return [
    process.platform === "win32" ? "npx.cmd" : "npx",
    "--yes",
    "--ignore-scripts",
    `--registry=${NPM_REGISTRY}`,
    `--package=${adapter.package}@${adapter.version}`,
    "--",
    adapter.bin,
  ];
}

/** A running adapter and the ACP stream to it. */
export type AdapterProcess = {
  child: ChildProcess;
  stream: Stream;
  /** The end of the adapter's stderr, for error messages. */
  stderr: () => string;
  /** Resolves when the adapter ends, or could not be started at all. */
  ended: Promise<{ code: number | null; spawnError?: NodeJS.ErrnoException }>;
};

/** Spawns the adapter with its stdin and stdout as the ACP stream. */
export function spawnAdapter(command: readonly string[], cwd: string): AdapterProcess {
  const [file, ...args] = command;
  if (file === undefined) {
    throw new Error("The adapter command is empty.");
  }
  const child = spawn(file, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env: process.env });
  const ended = new Promise<{ code: number | null; spawnError?: NodeJS.ErrnoException }>(
    (resolve) => {
      // A command that cannot be started emits "error" instead of "exit".
      child.once("error", (error: NodeJS.ErrnoException) =>
        resolve({ code: null, spawnError: error }),
      );
      child.once("exit", (code) => resolve({ code }));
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
  return { child, stream, stderr: () => stderr, ended };
}
