#!/usr/bin/env node
// The `commons` command line.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { connectCommand, type Io, mcpCommand, runCommand, UsageError } from "./commands.js";
import { CommonsHome } from "./home.js";

export const USAGE = `commons, from the npm package @commons-memory/cli

Usage:
  commons connect [<invite link>] [--new <name> --goal <text>] [--as <your name>]
  commons run <claude|codex> [--project <id>] [--prompt <text>] [--cwd <dir>]
                             [--adapter <command>] [--show-thinking]
  commons mcp [--project <id>] [--agent <name>]

  connect  Sets up this device, and joins a project or creates a local one.
  run      Starts an agent already connected to the project's memory, and shows its work.
  mcp      Serves the project's MCP tools over stdio, for any MCP agent.`;

/** Runs the CLI with `args` (without node and the script) and returns the exit code. */
export async function main(args: readonly string[], io: Io, cliPath: string): Promise<number> {
  const [command, ...rest] = args;
  const home = CommonsHome.fromEnvironment();
  try {
    switch (command) {
      case "connect": {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: { new: { type: "string" }, goal: { type: "string" }, as: { type: "string" } },
        });
        return await connectCommand(
          home,
          {
            ...(positionals[0] === undefined ? {} : { invite: positionals[0] }),
            ...(values.new === undefined ? {} : { newName: values.new }),
            ...(values.goal === undefined ? {} : { goal: values.goal }),
            ...(values.as === undefined ? {} : { as: values.as }),
          },
          io,
        );
      }
      case "run": {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            project: { type: "string" },
            prompt: { type: "string" },
            cwd: { type: "string" },
            adapter: { type: "string" },
            "show-thinking": { type: "boolean" },
          },
        });
        const agent = positionals[0];
        if (agent === undefined) {
          throw new UsageError("Name the agent: commons run claude, or commons run codex.");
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
          options: { project: { type: "string" }, agent: { type: "string" } },
        });
        await mcpCommand(
          home,
          {
            ...(values.project === undefined ? {} : { project: values.project }),
            ...(values.agent === undefined ? {} : { agent: values.agent }),
          },
          io,
        );
        return 0;
      }
      case undefined:
      case "help":
      case "--help":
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
    if (error instanceof Error && error.name.endsWith("Error") && error.name !== "Error") {
      io.stderr.write(`${error.message}\n`);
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
  process.exit(code);
}
