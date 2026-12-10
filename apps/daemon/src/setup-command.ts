// `commons share skill`, `commons share mcp`, and `commons setup` (LLD-13).
// A person shares a skill or an MCP server config with the project, lists
// what is shared, and approves or revokes a shared server on this device.
// Approving shows the exact command or URL and the environment variable
// names, and asks the person at the terminal to type yes; outside a
// terminal it is refused, so an agent running commands in a shell cannot
// approve a server for itself.

import { readFile, stat } from "node:fs/promises";
import { MAX_SKILL_BYTES, type SharedMcpServerView } from "@commons/core";
import {
  describeTransport,
  type McpServerInput,
  parseSkillFile,
  SetupError,
  SKILL_PROMPT_PREFIX,
  SKILL_TRUST_NOTE,
  type SkillFile,
} from "@commons/core/setup";
import { showDate } from "@commons/core/tools";
import { terminalSafe } from "./acp/render.js";
import {
  type Io,
  isTerminal,
  NotReadyError,
  readLine,
  requireIdentity,
  UsageError,
} from "./commands.js";
import type { CommonsHome } from "./home.js";
import { StoreHost } from "./host.js";
import { StoreBusyError } from "./open-project.js";
import { resolveProject } from "./project.js";
import { remoteSetupStore } from "./remote-setup.js";
import {
  approvalState,
  approveServer,
  localSetupStore,
  readApprovals,
  revokeServer,
  type SetupStore,
  SetupStoreError,
  type SetupView,
} from "./setup.js";
import { pollUntil } from "./sync/join.js";

/** The largest skill file `commons share skill` reads. Core refuses a body over MAX_SKILL_BYTES. */
const MAX_SKILL_FILE_BYTES = 1024 * 1024;

/** How long a share waits to reach the relay, as `commons updates` waits. */
const SEND_WAIT_MS = 15_000;

/** What `commons share skill` and `commons share mcp` were asked to share. */
export type ShareSetupOptions =
  | { what: "skill"; source: string; project?: string }
  | { what: "mcp"; server: Omit<McpServerInput, "replaces">; project?: string };

/** What `commons setup` was asked to do. */
export type SetupOptions =
  | { action: "list"; project?: string }
  | { action: "approve" | "revoke"; name: string; project?: string };

// Opens the project's setup: in this process, or through the process that
// holds the project. Waits for a write to reach the relay before closing.
async function withSetup<T>(
  home: CommonsHome,
  project: string | undefined,
  out: (text: string) => void,
  work: (store: SetupStore, projectId: string) => Promise<{ value: T; wrote: boolean }>,
): Promise<T> {
  const identity = await requireIdentity(home);
  const settings = await resolveProject(home, project);
  let host: StoreHost | undefined;
  let store: SetupStore;
  try {
    host = await StoreHost.start({
      home,
      settings,
      identity,
      onNotice: (text) => out(`  ${text}`),
    });
    store = localSetupStore(host.project);
  } catch (error) {
    if (!(error instanceof StoreBusyError)) {
      throw error;
    }
    const remote = await remoteSetupStore(home, settings.id);
    if (remote === undefined) {
      throw new NotReadyError(
        `Project "${terminalSafe(settings.name)}" is open in another Commons process that cannot answer for shared setup. Stop it, then try again.`,
      );
    }
    store = remote;
  }
  try {
    const { value, wrote } = await work(store, settings.id);
    const sync = host?.project.sync;
    if (wrote && host === undefined) {
      out("The Commons process that holds the project sends it to teammates.");
    } else if (wrote && sync !== undefined) {
      const sent = await pollUntil(
        () => sync.client.status.state === "live" && sync.client.status.outbox === 0,
        SEND_WAIT_MS,
      );
      if (!sent) {
        out(
          "Not everything reached the relay yet. It goes when a Commons process for this project reaches it.",
        );
      }
    }
    return value;
  } catch (error) {
    if (error instanceof SetupStoreError || error instanceof SetupError) {
      throw new NotReadyError(terminalSafe(error.message));
    }
    throw error;
  } finally {
    await host?.close();
  }
}

// A skill from a SKILL.md file, or from a proposal's ID (or its first 8 characters).
async function skillFrom(source: string, view: SetupView): Promise<SkillFile> {
  const id = source.trim().toLowerCase();
  if (/^[0-9a-f]{8,64}$/.test(id)) {
    const found = view.proposals.filter((proposal) => proposal.id.startsWith(id));
    if (found.length === 1) {
      return (found[0] as (typeof found)[number]).skill;
    }
    if (found.length > 1) {
      throw new NotReadyError("More than one proposed skill starts with that ID. Give more of it.");
    }
  }
  let size: number;
  try {
    size = (await stat(source)).size;
  } catch {
    throw new NotReadyError(
      `No file or proposed skill is "${terminalSafe(source)}". commons setup lists the proposed skills.`,
    );
  }
  if (size > MAX_SKILL_FILE_BYTES) {
    throw new NotReadyError(
      `That file is too big for a skill, which is at most ${MAX_SKILL_BYTES / 1024} KB.`,
    );
  }
  try {
    return parseSkillFile(await readFile(source, "utf8"));
  } catch (error) {
    throw error instanceof SetupError ? new NotReadyError(error.message) : error;
  }
}

/** `commons share skill <path or id>` and `commons share mcp <name> ...`. */
export async function shareSetupCommand(
  home: CommonsHome,
  options: ShareSetupOptions,
  io: Io,
): Promise<number> {
  const out = (text: string) => io.stdout.write(`${terminalSafe(text)}\n`);
  // A person shares a skill, after reading it: an agent running commands in
  // a shell cannot share the skill it proposed or wrote.
  if (options.what === "skill" && !isTerminal(io.stdin)) {
    throw new UsageError(
      "share skill needs a person at a terminal: it shows the skill and asks you to type yes. Run it yourself in a terminal.",
    );
  }
  return withSetup(home, options.project, out, async (store) => {
    if (options.what === "skill") {
      const skill = await skillFrom(options.source, await store.view());
      out(`${skill.name}: ${skill.description}`);
      out("---");
      out(skill.body);
      out("---");
      out(SKILL_TRUST_NOTE);
      io.stderr.write("Share this skill with every agent on the project? Type yes to share: ");
      if ((await readLine(io.stdin, { blank: true })).trim().toLowerCase() !== "yes") {
        out("Nothing was shared.");
        return { value: 1, wrote: false };
      }
      const shared = await store.shareSkill(skill);
      if (shared.removed > 0) {
        out(
          `Removed ${shared.removed} ${shared.removed === 1 ? "thing" : "things"} that looked like a secret from the skill.`,
        );
      }
      out(
        `Shared the skill ${skill.name}. Every agent on the project gets it as the MCP prompt ${SKILL_PROMPT_PREFIX}${skill.name}.`,
      );
      return { value: 0, wrote: true };
    }
    await store.shareMcpServer(options.server);
    out(
      `Shared the MCP server ${options.server.name}. It runs on a device only after its person runs commons setup approve ${options.server.name}.`,
    );
    return { value: 0, wrote: true };
  });
}

/** `commons setup`, `commons setup approve <name>`, and `commons setup revoke <name>`. */
export async function setupCommand(
  home: CommonsHome,
  options: SetupOptions,
  io: Io,
  now: () => Date = () => new Date(),
): Promise<number> {
  const out = (text: string) => io.stdout.write(`${terminalSafe(text)}\n`);
  // Before anything opens: a person approves at a terminal, or not at all.
  if (options.action === "approve" && !isTerminal(io.stdin)) {
    throw new UsageError(
      "approve needs a person at a terminal: it shows the exact command and asks you to type yes. Run it yourself in a terminal.",
    );
  }
  if (options.action === "revoke") {
    const settings = await resolveProject(home, options.project);
    out(
      (await revokeServer(home, settings.id, options.name))
        ? `Revoked ${options.name} on this device. commons run no longer passes it to agents.`
        : `${options.name} was not approved on this device.`,
    );
    return 0;
  }
  return withSetup(home, options.project, out, async (store, projectId) => {
    const view = await store.view();
    const approvals = await readApprovals(home, projectId);
    if (options.action === "list") {
      listSetup(view, approvals, out);
      return { value: 0, wrote: false };
    }
    const server = view.servers.find((item) => item.name === options.name);
    if (server === undefined) {
      throw new NotReadyError(
        `No shared MCP server is named "${terminalSafe(options.name)}". commons setup lists them.`,
      );
    }
    if (approvalState(server, approvals) === "approved") {
      out(`${server.name} is approved on this device already.`);
      return { value: 0, wrote: false };
    }
    for (const line of serverLines(server, view)) {
      out(line);
    }
    out(
      "It runs as you, with your files and network, each time commons run starts an agent on this project.",
    );
    io.stderr.write(`Run this exact server on this device? Type yes to approve: `);
    if ((await readLine(io.stdin, { blank: true })).trim().toLowerCase() !== "yes") {
      out("Nothing was approved.");
      return { value: 1, wrote: false };
    }
    await approveServer(home, projectId, server, now());
    out(`Approved ${server.name} on this device. commons run passes it to agents from now on.`);
    return { value: 0, wrote: false };
  });
}

// The exact config a person approves.
function serverLines(server: SharedMcpServerView, view: SetupView): string[] {
  return [
    `${server.name}: ${server.description}`,
    `  Shared by ${view.names[server.author] ?? server.author} on ${showDate(server.at)}`,
    server.transport.type === "stdio"
      ? `  Runs: ${describeTransport(server.transport)}`
      : `  Connects to: ${server.transport.url}`,
    `  Environment variables it gets from yours: ${server.env.length === 0 ? "none" : server.env.join(", ")}`,
  ];
}

function listSetup(
  view: SetupView,
  approvals: Awaited<ReturnType<typeof readApprovals>>,
  out: (text: string) => void,
): void {
  if (view.skills.length === 0 && view.servers.length === 0 && view.proposals.length === 0) {
    out("Nothing is shared yet. Share a skill with commons share skill <SKILL.md>.");
    return;
  }
  out(`Skills (${view.skills.length}): every agent gets them as MCP prompts.`);
  for (const skill of view.skills) {
    out(
      `  ${skill.name}: ${skill.description} (shared by ${view.names[skill.author] ?? skill.author} on ${showDate(skill.at)})`,
    );
  }
  out(SKILL_TRUST_NOTE);
  out(`MCP servers (${view.servers.length}): each runs only on devices that approve it.`);
  for (const server of view.servers) {
    const state = approvalState(server, approvals);
    out(
      `  ${server.name}: ${describeTransport(server.transport)}` +
        `${server.env.length === 0 ? "" : ` (needs ${server.env.join(", ")})`}, ` +
        (state === "approved"
          ? "approved on this device"
          : state === "changed"
            ? `changed since you approved it: commons setup approve ${server.name}`
            : `not approved: commons setup approve ${server.name}`),
    );
  }
  if (view.proposals.length > 0) {
    out(`Skills agents proposed on this device (${view.proposals.length}), not shared:`);
    for (const proposal of view.proposals) {
      out(
        `  ${proposal.id.slice(0, 8)} ${proposal.skill.name}: ${proposal.skill.description}` +
          `${proposal.agent === null ? "" : ` (from ${proposal.agent})`}. Share it with commons share skill ${proposal.id.slice(0, 8)}`,
      );
    }
  }
}
