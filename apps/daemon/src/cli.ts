#!/usr/bin/env node
// The `commons` command line.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AdapterInstallError } from "./acp/launch.js";
import {
  AgentStartError,
  agentsCommand,
  connectCommand,
  DEFAULT_SITE_ORIGIN,
  type Io,
  inviteCommand,
  mcpCommand,
  NotReadyError,
  removeCommand,
  rotateCommand,
  runCommand,
  shareCommand,
  statusCommand,
  syncCommand,
  UsageError,
} from "./commands.js";
import { connectSourceCommand, isSourceSystem } from "./connect-source.js";
import { SOURCE_REFRESH_MINUTES, SOURCE_TOKEN_ENV } from "./connected-sources.js";
import { CommonsHome } from "./home.js";
import { IdentityFileError } from "./identity.js";
import { StoreBusyError, StoreOpenError } from "./open-project.js";
import { ProjectError } from "./project.js";
import { UPDATE_TOKEN_ENV } from "./updates.js";
import { updatesCommand } from "./updates-command.js";

/** How long the CLI waits for output to flush before it ends the process. */
const EXIT_GRACE_MS = 2_000;

const USAGE_HEADER = "commons, from the npm package @commons-memory/cli";

/** Help for each command. */
export const COMMAND_USAGE = {
  connect: `  commons connect [- | <invite link> | --new <name> [--goal <text>] [--template <id>]]
                  [--as <your name>] [--relay <ws url>] [--wait <minutes>]
      Sets up this device's keys, then joins a project by invite link, or creates one.
      With -, it reads the link from stdin: a link typed as an argument stays in the
      shell history and the process list. Joining waits up to --wait minutes (2 by
      default) for an admin's device to let this device in. --template is feature-work
      (the default), simple, or research. --as sets or changes the name teammates see.
      --relay names the sync relay, else COMMONS_RELAY, else the hosted relay; the
      project keeps the one it was created or joined with.
  commons connect notion <page or database url> [--token-stdin] [--project <id>]
      Imports a Notion page or database, and everything under it that the Notion
      connection can see, into the project's memory. It only reads Notion. The token
      comes from --token-stdin, else ${SOURCE_TOKEN_ENV.notion}; it is never saved. Without one, it
      prints how to make a read-only connection. Teammates see what it imports through
      sync, with no token. commons run refreshes connected pages every ${SOURCE_REFRESH_MINUTES}
      minutes while ${SOURCE_TOKEN_ENV.notion} is set. --project picks the project when the
      device has more than one.
  commons connect github <owner/repo> [--project-board <url>]... [--token-stdin] [--project <id>]
      Imports a repo's issues, pull requests with their reviews, milestones, docs
      (README, docs/, ADRs), and Projects boards into the project's memory. It only
      reads GitHub. A public repo needs no token; a private repo or a board needs a
      fine-grained read-only token from --token-stdin, else ${SOURCE_TOKEN_ENV.github}. A classic
      token is refused. commons run refreshes it every ${SOURCE_REFRESH_MINUTES} minutes.`,
  invite: `  commons invite [--project <id>] [--site <origin>] [--wait <minutes>]
      Creates a one-time invite link (admins only), on ${DEFAULT_SITE_ORIGIN}
      unless --site or COMMONS_WEB_ORIGIN names another site. If no Commons process holds the project,
      this one does, and waits up to --wait minutes (10 by default) to let the new
      member in.`,
  rotate: `  commons rotate [--project <id>]
      Rotates the project key (admins only): a new key, sealed to every device in the
      project. Open invite links stop working.`,
  remove: `  commons remove <member name or ID> [--project <id>] [--yes]
      Removes a member (admins only): their devices leave the project and the key
      rotates without them, so they cannot read what is written after. It asks you
      to confirm; --yes confirms it ahead, and is needed outside a terminal.`,
  status: `  commons status [--project <id>]
      Shows each project's sync state (live, connecting, waiting for an admin, removed, or not
      running), the last time it was in sync, what waits to send, and the key epoch.`,
  share: `  commons share [--project <id>]
      Shares with the project what agents wrote on this device and you kept.`,
  sync: `  commons sync [--project <id>]
      Holds the project and keeps it synced until Ctrl-C. Agents' commons mcp pass through it.`,
  run: `  commons run <agent> [--project <id>] [--prompt <text>] [--cwd <dir>]
                      [--adapter <command>] [--show-thinking]
      Starts an agent already connected to the project's memory, and shows its work.
      claude and codex install a pinned adapter; every other agent in commons agents
      runs its own CLI from PATH, which Commons never installs. Run it again in another
      terminal for another agent on the project: a second Kiro session is kiro-2.
      --adapter or COMMONS_ACP_<AGENT> replaces the command. It is split on spaces, so
      put a path with spaces in a wrapper script.`,
  agents: `  commons agents
      Lists the agents commons run knows, and whether each is installed here.`,
  updates: `  commons updates [--project <id>]
  commons updates approve <id> | dismiss <id> [--project <id>]
  commons updates send [github | notion] [--token-stdin] [--project <id>]
      Lists the open proposed updates to GitHub and Notion: the item and its link, the
      exact change (an issue's state, a Notion row's Status, one comment), the reason,
      and who proposed it. Agents and Commons propose; a person approves each one.
      approve shows the change and asks you to type yes, so it needs a terminal; any
      member can approve or dismiss. An approved update is sent by a process with a
      write token: commons run refreshes every ${SOURCE_REFRESH_MINUTES} minutes, and commons connect, while
      ${UPDATE_TOKEN_ENV.github} or ${UPDATE_TOKEN_ENV.notion} is set, and send sends once, with the
      token from --token-stdin or the environment. Write tokens are separate from read
      tokens and never saved: a fine-grained GitHub token with Issues read and write
      (and Pull requests read and write to comment on a PR), or a second Notion
      connection with Update content and Insert comments. commons run keeps both out
      of the agent's environment. A send reads the item first, and an item that
      changed since the proposal is not changed.`,
  mcp: `  commons mcp [--project <id>] [--agent <name>]
      Serves the project's MCP tools over stdio, for any MCP agent. Agents started
      without --agent share one brief cursor.`,
} as const;

export const USAGE = `${USAGE_HEADER}

Usage:
${Object.values(COMMAND_USAGE).join("\n")}

  commons --version    commons --help    commons <command> --help

Exit codes: 0 done, 1 not ready or failed (the message says why), 2 wrong command line.
commons connect notion and github exit 1 without a token they need, when the system
refuses the token or the target, and when an import stopped before it read
everything (it keeps what it read, and says why).
commons updates approve exits 2 outside a terminal, and 1 when you don't type yes or
the ID names no open proposal. approve and send exit 1 when an update was not sent:
it changed since (stale), the system refused it, or it waits for a retry.`;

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

/** A --wait value in minutes, as milliseconds. */
function minutes(value: string): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > MAX_WAIT_MINUTES) {
    throw new UsageError(`--wait must be a number of minutes from 0 to ${MAX_WAIT_MINUTES}.`);
  }
  return number * 60_000;
}

/** The longest --wait. */
const MAX_WAIT_MINUTES = 24 * 60;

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
            relay: { type: "string" },
            wait: { type: "string" },
            "token-stdin": { type: "boolean" },
            project: { type: "string" },
            "project-board": { type: "string", multiple: true },
          },
        });
        if (values.help === true) {
          return help(COMMAND_USAGE.connect);
        }
        const [first, target, extra] = positionals;
        if (isSourceSystem(first)) {
          const projectFlags = ["new", "goal", "as", "template", "relay", "wait"] as const;
          const wrong = projectFlags.find((flag) => values[flag] !== undefined);
          if (wrong !== undefined) {
            throw new UsageError(
              `--${wrong} is for joining or creating a project, not for connecting ${first}.`,
            );
          }
          if (extra !== undefined) {
            throw new UsageError(
              `connect ${first} takes one ${first === "notion" ? "page or database link" : "repo"}.`,
            );
          }
          return await connectSourceCommand(
            home,
            {
              system: first,
              ...(target === undefined ? {} : { target }),
              tokenStdin: values["token-stdin"] === true,
              boards: values["project-board"] ?? [],
              ...(values.project === undefined ? {} : { project: values.project }),
            },
            io,
          );
        }
        for (const flag of ["token-stdin", "project", "project-board"] as const) {
          if (values[flag] !== undefined) {
            throw new UsageError(`--${flag} goes with commons connect notion or github.`);
          }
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
            ...(values.relay === undefined ? {} : { relay: values.relay }),
            ...(values.wait === undefined ? {} : { waitMs: minutes(values.wait) }),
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
      case "invite": {
        const { values } = parseArgs({
          args: rest,
          options: {
            ...HELP_OPTION,
            project: { type: "string" },
            site: { type: "string" },
            wait: { type: "string" },
          },
        });
        if (values.help === true) {
          return help(COMMAND_USAGE.invite);
        }
        return await inviteCommand(
          home,
          {
            ...(values.project === undefined ? {} : { project: values.project }),
            ...(values.site === undefined ? {} : { site: values.site }),
            ...(values.wait === undefined ? {} : { waitMs: minutes(values.wait) }),
          },
          io,
        );
      }
      case "remove": {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: { ...HELP_OPTION, project: { type: "string" }, yes: { type: "boolean" } },
        });
        if (values.help === true) {
          return help(COMMAND_USAGE.remove);
        }
        if (positionals.length !== 1) {
          throw new UsageError("remove takes one member: a name or a member ID.");
        }
        return await removeCommand(
          home,
          {
            member: positionals[0] as string,
            yes: values.yes === true,
            ...(values.project === undefined ? {} : { project: values.project }),
          },
          io,
        );
      }
      case "status":
      case "share":
      case "rotate":
      case "sync": {
        const { values } = parseArgs({
          args: rest,
          options: { ...HELP_OPTION, project: { type: "string" } },
        });
        if (values.help === true) {
          return help(COMMAND_USAGE[command]);
        }
        const projectOption = values.project === undefined ? {} : { project: values.project };
        if (command === "status") {
          return await statusCommand(home, projectOption, io);
        }
        if (command === "rotate") {
          return await rotateCommand(home, projectOption, io);
        }
        return command === "share"
          ? await shareCommand(home, projectOption, io)
          : await syncCommand(home, projectOption, io);
      }
      case "agents": {
        const { values } = parseArgs({ args: rest, options: { ...HELP_OPTION } });
        if (values.help === true) {
          return help(COMMAND_USAGE.agents);
        }
        return await agentsCommand(home, io);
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
      case "updates": {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            ...HELP_OPTION,
            project: { type: "string" },
            "token-stdin": { type: "boolean" },
          },
        });
        if (values.help === true) {
          return help(COMMAND_USAGE.updates);
        }
        const [action = "list", target, extra] = positionals;
        const projectOption = values.project === undefined ? {} : { project: values.project };
        if (extra !== undefined || (action !== "send" && values["token-stdin"] === true)) {
          throw new UsageError(`Unexpected arguments.\n${COMMAND_USAGE.updates}`);
        }
        if (action === "list" && target === undefined) {
          return await updatesCommand(home, { action: "list", ...projectOption }, io);
        }
        if ((action === "approve" || action === "dismiss") && target !== undefined) {
          return await updatesCommand(home, { action, id: target, ...projectOption }, io);
        }
        if (action === "send" && (target === undefined || isSourceSystem(target))) {
          return await updatesCommand(
            home,
            {
              action: "send",
              ...(target === undefined ? {} : { system: target }),
              tokenStdin: values["token-stdin"] === true,
              ...projectOption,
            },
            io,
          );
        }
        throw new UsageError(
          `commons updates takes list, approve <id>, dismiss <id>, or send.\n${COMMAND_USAGE.updates}`,
        );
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
