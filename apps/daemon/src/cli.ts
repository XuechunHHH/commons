#!/usr/bin/env node
// The `commons` command line.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AdapterInstallError } from "./acp/launch.js";
import {
  AgentStartError,
  connectCommand,
  type Io,
  mcpCommand,
  NotReadyError,
  runCommand,
  UsageError,
} from "./commands.js";
import { CommonsHome } from "./home.js";
import { IdentityFileError } from "./identity.js";
import { StoreBusyError, StoreOpenError } from "./open-project.js";
import { ProjectError } from "./project.js";

/** How long the CLI waits for output to flush before it ends the process. */
const EXIT_GRACE_MS = 2_000;

const USAGE_HEADER = "commons, from the npm package @commons-memory/cli";

/** Help for each command. */
export const COMMAND_USAGE = {
  connect: `  commons connect [<invite link>] [--new <name> [--goal <text>] [--template <id>]]
                  [--as <your name>]
      Sets up this device, and joins a project or creates a local one.
      --template is feature-work (the default), simple, or research.
      --as sets or changes the name teammates see.`,
  run: `  commons run <claude|codex> [--project <id>] [--prompt <text>] [--cwd <dir>]
                             [--adapter <command>] [--show-thinking]
      Starts an agent already connected to the project's memory, and shows its work.
      --adapter replaces the agent's ACP adapter. It is split on spaces, so put a
      path with spaces in COMMONS_ACP_<AGENT> through a wrapper script instead.`,
  mcp: `  commons mcp [--project <id>] [--agent <name>]
      Serves the project's MCP tools over stdio, for any MCP agent. Agents started
      without --agent share one brief cursor.`,
} as const;

export const USAGE = `${USAGE_HEADER}

Usage:
${Object.values(COMMAND_USAGE).join("\n")}

  commons --version    commons --help    commons <command> --help

Exit codes: 0 done, 1 not ready or failed (the message says why), 2 wrong command line.`;

/** The errors whose message is the whole story. Anything else is a bug and keeps its stack. */
const EXPECTED_ERRORS = [
  NotReadyError,
  AgentStartError,
  AdapterInstallError,
  ProjectError,
  IdentityFileError,
  StoreBusyError,
  StoreOpenError,
];

const HELP_OPTION = { help: { type: "boolean", short: "h" } } as const;

/** This package's version. */
export function version(): string {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  return manifest.version;
}

/** Runs the CLI with `args` (without node and the script) and returns the exit code. */
export async function main(args: readonly string[], io: Io, cliPath: string): Promise<number> {
  const [command, ...rest] = args;
  const home = CommonsHome.fromEnvironment();
  const help = (text: string) => {
    io.stdout.write(`${USAGE_HEADER}\n\n${text}\n`);
    return 0;
  };
  try {
    switch (command) {
      case "connect": {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            ...HELP_OPTION,
            new: { type: "string" },
            goal: { type: "string" },
            as: { type: "string" },
            template: { type: "string" },
          },
        });
        if (values.help === true) {
          return help(COMMAND_USAGE.connect);
        }
        if (positionals.length > 1) {
          throw new UsageError("connect takes at most one invite link.");
        }
        return await connectCommand(
          home,
          {
            ...(positionals[0] === undefined ? {} : { invite: positionals[0] }),
            ...(values.new === undefined ? {} : { newName: values.new }),
            ...(values.goal === undefined ? {} : { goal: values.goal }),
            ...(values.as === undefined ? {} : { as: values.as }),
            ...(values.template === undefined ? {} : { template: values.template }),
          },
          io,
        );
      }
      case "run": {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            ...HELP_OPTION,
            project: { type: "string" },
            prompt: { type: "string" },
            cwd: { type: "string" },
            adapter: { type: "string" },
            "show-thinking": { type: "boolean" },
          },
        });
        if (values.help === true) {
          return help(COMMAND_USAGE.run);
        }
        const [agent, extra] = positionals;
        if (agent === undefined) {
          throw new UsageError("Name the agent: commons run claude, or commons run codex.");
        }
        if (extra !== undefined) {
          throw new UsageError("run takes one agent. Put a prompt in --prompt.");
        }
        return await runCommand(
          home,
          {
            agent,
            cliPath,
            ...(values.project === undefined ? {} : { project: values.project }),
            ...(values.prompt === undefined ? {} : { prompt: values.prompt }),
            ...(values.cwd === undefined ? {} : { cwd: values.cwd }),
            ...(values.adapter === undefined ? {} : { adapter: values.adapter }),
            showThinking: values["show-thinking"] ?? false,
          },
          io,
        );
      }
      case "mcp": {
        const { values } = parseArgs({
          args: rest,
          options: {
            ...HELP_OPTION,
            project: { type: "string" },
            agent: { type: "string" },
            origin: { type: "string" },
          },
        });
        if (values.help === true) {
          return help(COMMAND_USAGE.mcp);
        }
        await mcpCommand(
          home,
          {
            ...(values.project === undefined ? {} : { project: values.project }),
            ...(values.agent === undefined ? {} : { agent: values.agent }),
            ...(values.origin === undefined ? {} : { origin: values.origin }),
          },
          io,
        );
        return 0;
      }
      case "--version":
      case "-v":
        io.stdout.write(`${version()}\n`);
        return 0;
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.stdout.write(`${USAGE}\n`);
        return 0;
      default:
        throw new UsageError(`Unknown command "${command}".\n${USAGE}`);
    }
  } catch (error) {
    if (
      error instanceof UsageError ||
      (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")
    ) {
      io.stderr.write(`${(error as Error).message}\n`);
      return 2;
    }
    if (EXPECTED_ERRORS.some((type) => error instanceof type)) {
      io.stderr.write(`${(error as Error).message}\n`);
      return 1;
    }
    throw error;
  }
}

const script = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(script)) {
  const code = await main(
    process.argv.slice(2),
    { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
    script,
  );
  // Set the code and let pending output flush, rather than cutting it off. If
  // a handle still keeps the process alive after that, end it anyway.
  process.exitCode = code;
  setTimeout(() => process.exit(code), EXIT_GRACE_MS).unref();
}
