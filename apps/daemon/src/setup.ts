// Shared skills and MCP servers on this device (LLD-13): the project's
// setup as this process or the one holding the project reads and writes it,
// this device's approvals, and the shared servers `commons run` passes to an
// agent. A shared server runs only after this device's person approved its
// exact version, and its environment values come from this process's
// environment by name, never from events.

import type { McpServer as AcpMcpServer } from "@agentclientprotocol/sdk";
import {
  compareHlc,
  EventValidationError,
  MAX_SHARED_MCP_SERVERS,
  MAX_SHARED_SKILLS,
  type SharedMcpServerView,
  type SharedSkillView,
} from "@commons/core";
import {
  COMMONS_MCP_SERVER_NAME,
  type McpServerInput,
  mcpServerSharedBody,
  readProposedSkill,
  SetupError,
  type SkillFile,
  skillSharedBody,
} from "@commons/core/setup";
import { terminalSafe } from "./acp/render.js";
import { SOURCE_TOKEN_ENV } from "./connected-sources.js";
import { EventRejectedError } from "./event-writer.js";
import { type CommonsHome, readJsonFile, writePrivateJson } from "./home.js";
import type { OpenProject } from "./open-project.js";
import { UPDATE_TOKEN_ENV } from "./updates.js";

/** A skill an agent on this device proposed (`propose_skill`), waiting for a person to share it. */
export type ProposedSkill = { id: string; agent: string | null; skill: SkillFile };

/** The project's shared setup, as `commons setup` lists it. */
export type SetupView = {
  skills: SharedSkillView[];
  servers: SharedMcpServerView[];
  /** This device's proposed skills not shared yet, oldest first. */
  proposals: ProposedSkill[];
  /** Member names by member id, for who shared what. */
  names: Record<string, string>;
};

/** What a share wrote: the version's event ID, and how many secrets the scrub removed. */
export type Shared = { id: string; removed: number };

/** Thrown when setup cannot be shared. The message is for the person. */
export class SetupStoreError extends Error {
  override readonly name = "SetupStoreError";
}

/** The project's setup, in this process or in the one holding the project. */
export interface SetupStore {
  view(): Promise<SetupView>;
  shareSkill(skill: SkillFile): Promise<Shared>;
  shareMcpServer(server: Omit<McpServerInput, "replaces">): Promise<Shared>;
}

/**
 * The setup of a project this process holds. Every share is checked and
 * scrubbed here (core's `skillSharedBody` and `mcpServerSharedBody`), names
 * the current version of its name as replaced, and is written by this
 * device's writer as a person, never as an agent.
 */
export function localSetupStore(project: OpenProject): SetupStore {
  const view = async (): Promise<SetupView> => {
    const skills = await project.projector.sharedSkills();
    const shared = new Set(skills.map((skill) => `${skill.name}\n${skill.body}`));
    const proposals: ProposedSkill[] = [];
    const facts = (await project.projector.facts()).sort((a, b) => compareHlc(a.hlc, b.hlc));
    for (const fact of facts) {
      const skill = fact.author === project.writer.author ? readProposedSkill(fact) : null;
      if (skill !== null && !shared.has(`${skill.name}\n${skill.body}`)) {
        proposals.push({ id: fact.id, agent: fact.agent, skill });
      }
    }
    const names: Record<string, string> = {};
    for (const member of await project.projector.members()) {
      names[member.id] = member.name ?? member.id;
    }
    return { skills, servers: await project.projector.sharedMcpServers(), proposals, names };
  };
  const write = async (run: () => Promise<{ id: string }>): Promise<string> => {
    try {
      return (await run()).id;
    } catch (error) {
      if (error instanceof EventRejectedError || error instanceof EventValidationError) {
        throw new SetupStoreError(`Commons did not record this: ${error.message}`);
      }
      throw error;
    }
  };
  const checked = <T>(build: () => T): T => {
    try {
      return build();
    } catch (error) {
      throw error instanceof SetupError ? new SetupStoreError(error.message) : error;
    }
  };
  return {
    view,
    shareSkill: async (skill) => {
      const current = await project.projector.sharedSkills();
      const replaced = current.find((item) => item.name === skill.name);
      if (replaced === undefined && current.length >= MAX_SHARED_SKILLS) {
        throw new SetupStoreError(
          `The project has ${MAX_SHARED_SKILLS} shared skills, the most it can have.`,
        );
      }
      const { body, removed } = checked(() =>
        skillSharedBody({
          name: skill.name,
          description: skill.description,
          body: skill.body,
          ...(replaced === undefined ? {} : { replaces: replaced.id }),
        }),
      );
      return { id: await write(() => project.writer.write("SkillShared", body)), removed };
    },
    shareMcpServer: async (server) => {
      const current = await project.projector.sharedMcpServers();
      const replaced = current.find((item) => item.name === server.name);
      if (replaced === undefined && current.length >= MAX_SHARED_MCP_SERVERS) {
        throw new SetupStoreError(
          `The project has ${MAX_SHARED_MCP_SERVERS} shared MCP servers, the most it can have.`,
        );
      }
      const body = checked(() =>
        mcpServerSharedBody({
          ...server,
          ...(replaced === undefined ? {} : { replaces: replaced.id }),
        }),
      );
      return { id: await write(() => project.writer.write("McpServerShared", body)), removed: 0 };
    },
  };
}

// ---- Approvals on this device ----

/** One approval: a shared server's name and the exact version this device's person approved. */
export type Approval = { name: string; version: string; approvedAt: string };

/** This device's approvals for a project. A file that is missing or malformed approves nothing. */
export async function readApprovals(home: CommonsHome, project: string): Promise<Approval[]> {
  const value = (await readJsonFile(home.setupFile(project))) as
    | { approvals?: unknown }
    | undefined;
  const list = Array.isArray(value?.approvals) ? value.approvals : [];
  return list.filter(
    (item): item is Approval =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as Approval).name === "string" &&
      typeof (item as Approval).version === "string" &&
      typeof (item as Approval).approvedAt === "string",
  );
}

/** Approves `server`'s current version on this device, replacing any earlier approval of its name. */
export async function approveServer(
  home: CommonsHome,
  project: string,
  server: SharedMcpServerView,
  now: Date = new Date(),
): Promise<void> {
  const others = (await readApprovals(home, project)).filter((item) => item.name !== server.name);
  await writeApprovals(home, project, [
    ...others,
    { name: server.name, version: server.id, approvedAt: now.toISOString() },
  ]);
}

/** Removes this device's approval of `name`. Says whether there was one. */
export async function revokeServer(
  home: CommonsHome,
  project: string,
  name: string,
): Promise<boolean> {
  const approvals = await readApprovals(home, project);
  const kept = approvals.filter((item) => item.name !== name);
  if (kept.length === approvals.length) {
    return false;
  }
  await writeApprovals(home, project, kept);
  return true;
}

async function writeApprovals(
  home: CommonsHome,
  project: string,
  approvals: readonly Approval[],
): Promise<void> {
  await home.ensure();
  await writePrivateJson(home.setupFile(project), { approvals });
}

/** Where a shared server stands on this device. */
export type ApprovalState = "approved" | "changed" | "not approved";

/**
 * Whether this device approved `server`'s current version: `changed` when
 * it approved an earlier version of the name, whose config may differ.
 */
export function approvalState(
  server: SharedMcpServerView,
  approvals: readonly Approval[],
): ApprovalState {
  const mine = approvals.filter((item) => item.name === server.name);
  return mine.some((item) => item.version === server.id)
    ? "approved"
    : mine.length > 0
      ? "changed"
      : "not approved";
}

// ---- The shared servers of one `commons run` ----

/**
 * Environment variables Commons keeps out of every agent's environment, so
 * no shared server may ask for them either.
 */
const KEPT_FROM_AGENTS: ReadonlySet<string> = new Set([
  SOURCE_TOKEN_ENV.notion,
  UPDATE_TOKEN_ENV.github,
  UPDATE_TOKEN_ENV.notion,
]);

/** One shared server's place in a run: the ACP config to pass, or why it is skipped. */
export type SharedServerPlan = { name: string; server?: AcpMcpServer; line: string };

/**
 * The shared servers to pass to an agent's ACP `session/new`, and one line
 * each for the person: "using linear (approved)", or why it is skipped. A
 * server is passed only when this device approved its current version and
 * every environment variable it names is set here. Values come from `env`
 * by name; nothing in an event is ever a value.
 */
export function planSharedServers(
  servers: readonly SharedMcpServerView[],
  approvals: readonly Approval[],
  env: NodeJS.ProcessEnv,
): SharedServerPlan[] {
  return servers.map((server): SharedServerPlan => {
    const name = server.name;
    const skip = (why: string) => ({ name, line: terminalSafe(`skipped ${name}: ${why}`) });
    if (name === COMMONS_MCP_SERVER_NAME) {
      return skip("that name is Commons' own server");
    }
    const state = approvalState(server, approvals);
    if (state !== "approved") {
      return skip(
        state === "changed"
          ? `its config changed since you approved it. Run \`commons setup approve ${name}\``
          : `run \`commons setup approve ${name}\``,
      );
    }
    const kept = server.env.find((variable) => KEPT_FROM_AGENTS.has(variable));
    if (kept !== undefined) {
      return skip(`it asks for ${kept}, which Commons keeps from agents`);
    }
    const missing = server.env.filter((variable) => (env[variable] ?? "") === "");
    if (missing.length > 0) {
      return skip(`set ${missing.join(", ")} first`);
    }
    if (server.transport.type === "http") {
      if (server.env.length > 0) {
        return skip("Commons cannot pass environment variables to an http server");
      }
      return {
        name,
        server: { type: "http", name, url: server.transport.url, headers: [] },
        line: terminalSafe(`using ${name} (approved)`),
      };
    }
    return {
      name,
      server: {
        name,
        command: server.transport.command,
        args: [...server.transport.args],
        env: server.env.map((variable) => ({ name: variable, value: env[variable] as string })),
      },
      line: terminalSafe(`using ${name} (approved)`),
    };
  });
}
