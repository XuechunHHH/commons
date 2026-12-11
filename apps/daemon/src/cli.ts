#!/usr/bin/env node
// The `commons` command line.

import { realpathSync } from "node:fs";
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
  REFUSAL_EXIT_CODE,
  removeCommand,
  rotateCommand,
  runCommand,
  shareCommand,
  statusCommand,
  syncCommand,
  UsageError,
} from "./commands.js";
import { connectFolderCommand } from "./connect-folder.js";
import { connectSourceCommand, isSourceSystem } from "./connect-source.js";
import { SOURCE_REFRESH_MINUTES, SOURCE_TOKEN_ENV } from "./connected-sources.js";
import { CommonsHome } from "./home.js";
import { IdentityFileError } from "./identity.js";
import { StoreBusyError, StoreOpenError } from "./open-project.js";
import { PACKAGE_VERSION } from "./package-dir.js";
import { ProjectError } from "./project.js";
import { SetupStoreError } from "./setup.js";
import { type ShareSetupOptions, setupCommand, shareSetupCommand } from "./setup-command.js";
import { UPDATE_TOKEN_ENV } from "./updates.js";
import { isUpdateSystem, updatesCommand } from "./updates-command.js";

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
      token is refused. commons run refreshes it every ${SOURCE_REFRESH_MINUTES} minutes.
  commons connect folder <path> [--name <label>] [--yes] [--project <id>]
      Imports a local folder's markdown files (*.md, *.markdown), such as docs/, adr/,
      or a notes vault, into the project's memory, so teammates and their agents see
      them through sync. It only reads the folder, skips dot-folders and node_modules,
      and never follows a symlink out of it. Items go by the folder's name, or --name,
      and never by its path: agents cite a file as folder:<label>/<path>. It shows the
      file count and asks you to type yes the first time; --yes answers ahead.
      commons run refreshes it every ${SOURCE_REFRESH_MINUTES} minutes.`,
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
      Shares with the project what agents wrote on this device and you kept.
  commons share skill <SKILL.md or proposed skill id> [--project <id>]
      Shares a skill with the project: markdown with front matter that names it and
      describes it in one line. Every agent on the project gets it as the MCP prompt
      skill:<name> and the resource commons://skills/<name>. It shows the skill and
      asks you to type yes, so it needs a terminal. Secrets in it are removed. An id
      shares a skill an agent proposed with propose_skill (commons setup lists them).
  commons share mcp <name> [--env <NAME>]... [--description <text>] [--project <id>]
                    -- <command> [args...]
  commons share mcp <name> --url <https url> [--description <text>] [--project <id>]
      Shares an MCP server config with the project. It runs on a device only after
      that device's person approves it with commons setup approve. --env names an
      environment variable the server needs; each device passes its own value, and
      no value is ever shared. Options go before --. A command or URL that looks
      like it holds a secret is refused.`,
  setup: `  commons setup [--project <id>]
  commons setup approve <name> | revoke <name> [--project <id>]
      Lists the project's shared skills and MCP servers, with each server's approval
      on this device, and the skills agents here proposed. approve shows the server's
      exact command or URL and the environment variable names it gets, and asks you
      to type yes, so it needs a terminal. A changed config needs approval again.
      commons run passes approved servers to the agent. revoke removes the approval.
      The typed yes guards against accidents, not against an agent that runs commands
      as you: run agents in a sandbox or as another user for that.`,
  sync: `  commons sync [--project <id>]
      Holds the project and keeps it synced until Ctrl-C. Agents' commons mcp pass through it.`,
  run: `  commons run <agent> [--project <id>] [--prompt <text>] [--cwd <dir>]
                      [--adapter <command>] [--show-thinking]
      Starts an agent already connected to the project's memory, and shows its work.
      claude and codex install a pinned adapter; every other agent in commons agents
      runs its own CLI from PATH, which Commons never installs. Run it again in another
      terminal for another agent on the project: a second Kiro session is kiro-2.
      --adapter or COMMONS_ACP_<AGENT> replaces the command. It is split on spaces, so
      put a path with spaces in a wrapper script. With --prompt, it exits ${REFUSAL_EXIT_CODE} when
      the agent refuses the turn ("Turn ended: refusal").`,
  agents: `  commons agents
      Lists the agents commons run knows, and whether each is installed here.`,
  updates: `  commons updates [--project <id>]
  commons updates send [github | notion] [--token-stdin] [--project <id>]
      Lists the open proposed updates to GitHub and Notion: the item and its link, the
      exact change (an issue's state, a Notion row's Status, one comment), the reason,
      and who proposed it. Agents and Commons propose; a person approves or dismisses
      each one in the web app's Updates tab, never in the terminal, so an agent running
      commands as you cannot approve its own proposal. commons updates approve and
      dismiss print that tab's link. An approved update is sent by a process with a
      write token: commons run refreshes every ${SOURCE_REFRESH_MINUTES} minutes, and commons connect, while
      ${UPDATE_TOKEN_ENV.github} or ${UPDATE_TOKEN_ENV.notion} is set, and send sends once, with the
      token from --token-stdin or the environment. A send trusts only an approval a
      project member made. Write tokens are separate from read tokens and never saved:
      a fine-grained GitHub token with Issues read and write (and Pull requests read and
      write to comment on a PR), or a second Notion connection with Update content and
      Insert comments. commons run keeps both out of the agent's environment. A send
      reads the item first, and an item that changed since the proposal is not changed.
      An agent with full access to your account can still act as you. Run agents in a
      sandbox or as another user for strong isolation.`,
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
commons run --prompt exits ${REFUSAL_EXIT_CODE} when the agent refuses the turn.
commons connect folder exits 2 outside a terminal the first time unless --yes is
given, and 1 when you don't type yes or it cannot read the folder.
commons share skill and commons setup approve exit 2 outside a terminal, and 1 when
you don't type yes.
commons updates approve and dismiss exit 2 with the web app's link: updates are
approved there. send exits 1 when an update was not sent: it changed since (stale),
the system refused it, or it waits for a retry.`;

/** The errors whose message is the whole story. Anything else is a bug and keeps its stack. */
const EXPECTED_ERRORS = [
  NotReadyError,
  SetupStoreError,
  AgentStartError,
  AdapterInstallError,
  ProjectError,
  IdentityFileError,
  StoreBusyError,
  StoreOpenError,
];

const HELP_OPTION = { help: { type: "boolean", short: "h" } } as const;

/**
 * The options of `commons share skill` and `commons share mcp`. For mcp, the
 * options come before `--`, and everything after it is the command and its
 * arguments, exactly as given, so an argument such as `--env` stays the
 * server's own.
 */
export function shareSetupOptions(
  what: "skill" | "mcp",
  args: readonly string[],
): ShareSetupOptions {
  const split = args.indexOf("--");
  const before = split === -1 ? [...args] : args.slice(0, split);
  const command = split === -1 ? [] : args.slice(split + 1);
  const { values, positionals } = parseArgs({
    args: before,
    allowPositionals: true,
    options: {
      project: { type: "string" },
      ...(what === "mcp"
        ? {
            env: { type: "string", multiple: true },
            url: { type: "string" },
            description: { type: "string" },
          }
        : {}),
    },
  });
  const projectOption = values.project === undefined ? {} : { project: String(values.project) };
  if (what === "skill") {
    if (positionals.length !== 1 || split !== -1) {
      throw new UsageError(
        `share skill takes one SKILL.md path or proposed skill id.\n${COMMAND_USAGE.share}`,
      );
    }
    return { what, source: positionals[0] as string, ...projectOption };
  }
  const [name, extra] = positionals;
  const url = values.url as string | undefined;
  if (name === undefined || extra !== undefined) {
    throw new UsageError(
      `share mcp takes one server name, then -- and its command.\n${COMMAND_USAGE.share}`,
    );
  }
  if ((url === undefined) === (command.length === 0)) {
    throw new UsageError("share mcp takes either -- <command> [args...] or --url <https url>.");
  }
  const env = (values.env as string[] | undefined) ?? [];
  if (url !== undefined && env.length > 0) {
    throw new UsageError(
      "An http server gets no environment variables: Commons sends it no headers. Leave out --env.",
    );
  }
  const [program, ...programArgs] = command;
  return {
    what,
    server: {
      name,
      description:
        (values.description as string | undefined) ??
        (url === undefined
          ? `The ${name} MCP server, run as ${program}`
          : `The ${name} MCP server at ${url}`),
      transport:
        url === undefined
          ? { type: "stdio", command: program as string, args: programArgs }
          : { type: "http", url },
      env,
    },
    ...projectOption,
  };
}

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
  return PACKAGE_VERSION;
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
            name: { type: "string" },
            yes: { type: "boolean" },
          },
        });
        if (values.help === true) {
          return help(COMMAND_USAGE.connect);
        }
        const [first, target, extra] = positionals;
        if (first === "folder") {
          const otherFlags = [
            "new",
            "goal",
            "as",
            "template",
            "relay",
            "wait",
            "token-stdin",
            "project-board",
          ] as const;
          const wrong = otherFlags.find((flag) => values[flag] !== undefined);
          if (wrong !== undefined) {
            throw new UsageError(`--${wrong} does not go with commons connect folder.`);
          }
          if (extra !== undefined) {
            throw new UsageError("connect folder takes one folder.");
          }
          return await connectFolderCommand(
            home,
            {
              ...(target === undefined ? {} : { path: target }),
              ...(values.name === undefined ? {} : { name: values.name }),
              yes: values.yes === true,
              ...(values.project === undefined ? {} : { project: values.project }),
            },
            io,
          );
        }
        for (const flag of ["name", "yes"] as const) {
          if (values[flag] !== undefined) {
            throw new UsageError(`--${flag} goes with commons connect folder.`);
          }
        }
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
      case "share": {
        const [what] = rest;
        const ownArgs = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
        if (
          (what === "skill" || what === "mcp") &&
          ownArgs.some((a) => a === "--help" || a === "-h")
        ) {
          return help(COMMAND_USAGE.share);
        }
        if (what === "skill" || what === "mcp") {
          return await shareSetupCommand(home, shareSetupOptions(what, rest.slice(1)), io);
        }
        const { values } = parseArgs({
          args: rest,
          options: { ...HELP_OPTION, project: { type: "string" } },
        });
        if (values.help === true) {
          return help(COMMAND_USAGE.share);
        }
        return await shareCommand(
          home,
          values.project === undefined ? {} : { project: values.project },
          io,
        );
      }
      case "setup": {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: { ...HELP_OPTION, project: { type: "string" } },
        });
        if (values.help === true) {
          return help(COMMAND_USAGE.setup);
        }
        const [action = "list", name, extra] = positionals;
        const projectOption = values.project === undefined ? {} : { project: values.project };
        if (action === "list" && name === undefined) {
          return await setupCommand(home, { action: "list", ...projectOption }, io);
        }
        if (
          (action === "approve" || action === "revoke") &&
          name !== undefined &&
          extra === undefined
        ) {
          return await setupCommand(home, { action, name, ...projectOption }, io);
        }
        throw new UsageError(
          `commons setup takes list, approve <name>, or revoke <name>.\n${COMMAND_USAGE.setup}`,
        );
      }
      case "status":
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
        return await syncCommand(home, projectOption, io);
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
        if (action === "approve" || action === "dismiss") {
          // Decides nothing: it prints the web app's link and exits 2.
          return await updatesCommand(home, { action, ...projectOption }, io);
        }
        if (action === "send" && (target === undefined || isUpdateSystem(target))) {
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
          `commons updates takes list or send. Approve or dismiss in the web app.\n${COMMAND_USAGE.updates}`,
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
