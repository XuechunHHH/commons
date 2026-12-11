// Proposed updates on this device (LLD-12): `commons updates` lists the open
// proposals, and the senders send approved ones with a write token. Nothing
// here decides a proposal: a person approves or dismisses it in the web app,
// and the UpdateDecided event reaches this device by sync. Write tokens come from the environment
// (GITHUB_WRITE_TOKEN, NOTION_WRITE_TOKEN) or stdin, for one process; they
// are never written, synced, or printed, and `commons run` takes both out of
// the agent's environment.
//
// Sending exactly once: before a send, this device takes a claim on the
// proposal, a file only this device sees. A claim another live process
// holds means "being sent now", so it is skipped. A claim left by a process
// that ended means a send may have half happened, so the sender runs in
// recovery: it finds its own comment by the marker, and counts a state it
// already set as its own. The claim goes once UpdateSent is written. Each
// take or takeover creates the next numbered generation of the claim with
// an exclusive create, so of the processes that saw a claim, one wins.

import { mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  EVENT_ID_PATTERN,
  type UpdateOutcome,
  WEB_SOURCE_SYSTEMS,
  type WebSourceSystem,
} from "@commons/core";
import {
  checkNotionWriteToken,
  MAX_UPDATE_SENDS_PER_MINUTE,
  NOTION_API_ORIGIN,
  SOURCE_SYSTEM_NAMES,
  sendNotionUpdate,
  type UpdateProposalRow,
  type UpdateSendResult,
  UpdateTokenError,
  updateProposalRows,
} from "@commons/core/sources";
import {
  checkGitHubWriteToken,
  GITHUB_API_ORIGIN,
  GitHubImportError,
  sendGitHubUpdate,
} from "@commons/core/sources/github";
import { terminalSafe } from "./acp/render.js";
import { NOTION_TEST_API_ENV } from "./connected-sources.js";
import { EventRejectedError } from "./event-writer.js";
import {
  type CommonsHome,
  isNotFound,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readJsonFile,
  writePrivateJson,
} from "./home.js";
import type { OpenProject } from "./open-project.js";
import { isRunning } from "./processes.js";

/** The variable each system's write token is read from. Separate from the read tokens. */
export const UPDATE_TOKEN_ENV = {
  github: "GITHUB_WRITE_TOKEN",
  notion: "NOTION_WRITE_TOKEN",
} as const satisfies Record<WebSourceSystem, string>;

/**
 * For tests only: a fake GitHub API on this machine. Any value that is not
 * http on 127.0.0.1 is refused, so a token cannot be sent anywhere else.
 */
export const GITHUB_TEST_API_ENV = "COMMONS_TEST_GITHUB_API";

/** The window MAX_UPDATE_SENDS_PER_MINUTE counts in. */
const SEND_WINDOW_MS = 60_000;

/** The write tokens one process holds, by system. Never written anywhere. */
export type WriteTokens = { github?: string; notion?: string };

/** Thrown when an update cannot be sent or recorded as asked. The CLI prints it and exits 1. */
export class UpdateError extends Error {
  override readonly name = "UpdateError";
}

/**
 * Takes both write tokens out of `env` and returns them, so `commons run`
 * holds them for its refresh, and the agent it starts, with every tool the
 * agent runs, never inherits them.
 */
export function takeWriteTokens(env: NodeJS.ProcessEnv = process.env): WriteTokens {
  const tokens: WriteTokens = {};
  for (const system of ["github", "notion"] as const) {
    const token = env[UPDATE_TOKEN_ENV[system]]?.trim();
    delete env[UPDATE_TOKEN_ENV[system]];
    if (token !== undefined && token !== "") {
      tokens[system] = token;
    }
  }
  return tokens;
}

/** Checks a write token's shape before any request, in words for the terminal. */
export function writeTokenProblem(system: WebSourceSystem, token: string): string | null {
  try {
    if (system === "github") {
      checkGitHubWriteToken(token);
    } else {
      checkNotionWriteToken(token);
    }
    return null;
  } catch (error) {
    if (error instanceof GitHubImportError || error instanceof UpdateTokenError) {
      return error.message;
    }
    throw error;
  }
}

/** A system's API origin: its own, or a test's fake on 127.0.0.1 named in `env`. */
export function updateApiOrigin(
  system: WebSourceSystem,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const name = system === "github" ? GITHUB_TEST_API_ENV : NOTION_TEST_API_ENV;
  const override = env[name];
  if (override === undefined || override === "") {
    return system === "github" ? GITHUB_API_ORIGIN : NOTION_API_ORIGIN;
  }
  let url: URL | undefined;
  try {
    url = new URL(override);
  } catch {
    url = undefined;
  }
  if (url?.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/") {
    throw new UpdateError(`${name} must be an http URL on 127.0.0.1.`);
  }
  return url.origin;
}

/**
 * Where proposals are read and sends recorded: this process's store, or its
 * holder's. It has no way to decide a proposal: only the web app decides.
 */
export interface UpdateStore {
  rows(): Promise<UpdateProposalRow[]>;
  /** The IDs of the members an accepted MemberAdded named: the only authors a sender trusts a decision from. */
  members(): Promise<string[]>;
  recordSent(proposal: string, outcome: UpdateOutcome, detail?: string): Promise<void>;
}

/** The UpdateStore of a project this process holds. Sends are recorded through this device's writer, never as an agent. */
export function localUpdateStore(project: OpenProject): UpdateStore {
  const write = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      throw error instanceof EventRejectedError ? new UpdateError(error.message) : error;
    }
  };
  return {
    rows: () => updateProposalRows(project.projector),
    // Only members an accepted MemberAdded named: the graph also lists any
    // event's author as a member, and that alone proves nothing.
    members: async () =>
      (await project.projector.members())
        .filter((member) => member.name !== null)
        .map((member) => member.id),
    recordSent: (proposal, outcome, detail) =>
      write(() =>
        project.writer.write("UpdateSent", {
          proposal,
          outcome,
          ...(detail === undefined || detail.trim() === "" ? {} : { detail }),
        }),
      ),
  };
}

/** A proposal as `commons updates` prints it: the exact change, the reason, who proposed it. */
export function proposalText(row: UpdateProposalRow, names: ReadonlyMap<string, string>): string {
  const { proposal } = row;
  const who = names.get(proposal.author) ?? proposal.author;
  const lines = [
    `${proposal.id.slice(0, 8)}  ${row.systemName} ${row.ref}  (${proposal.state})`,
    `  ${row.item?.url ?? "The item is not in this project's memory anymore."}`,
    ...row.changes.map((change) => `  ${change.replaceAll("\n", "\n    ")}`),
    `  Why: ${proposal.reason}`,
    `  Proposed by ${who}${proposal.agent === null ? "" : ` with ${proposal.agent}`}`,
  ];
  return lines.map(terminalSafe).join("\n");
}

type ClaimFile = { pid: number | null; at: number };

/**
 * This device's claims on proposals it is sending, one file each, so two
 * processes never send one proposal at once and a crash is noticed.
 */
export class UpdateClaims {
  readonly #dir: string;
  readonly #now: () => number;
  // The generation this process holds, by proposal.
  readonly #held = new Map<string, number>();

  constructor(home: CommonsHome, project: string, now: () => number = Date.now) {
    this.#dir = join(home.projectDir(project), "update-claims");
    this.#now = now;
  }

  #prefix(proposal: string): string {
    if (!EVENT_ID_PATTERN.test(proposal)) {
      throw new UpdateError("Not a proposal ID.");
    }
    return `${proposal}.`;
  }

  #file(proposal: string, generation: number): string {
    return join(this.#dir, `${this.#prefix(proposal)}${generation}.json`);
  }

  // The generations of a proposal's claim on disk, oldest first.
  async #generations(proposal: string): Promise<number[]> {
    const prefix = this.#prefix(proposal);
    let names: string[];
    try {
      names = await readdir(this.#dir);
    } catch (error) {
      if (isNotFound(error)) {
        return [];
      }
      throw error;
    }
    return names
      .filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
      .map((name) => Number(name.slice(prefix.length, -".json".length)))
      .filter((generation) => Number.isSafeInteger(generation) && generation >= 0)
      .sort((a, b) => a - b);
  }

  /**
   * What is on disk for a proposal: the newest generation of its claim
   * (or -1 for none), and whether that claim is `free` (none), `live` (a
   * running process holds it, however long its send waits), or `dead`
   * (an ended process left it).
   */
  async inspect(
    proposal: string,
  ): Promise<{ generation: number; state: "free" | "live" | "dead" }> {
    const generation = (await this.#generations(proposal)).at(-1);
    if (generation === undefined) {
      return { generation: -1, state: "free" };
    }
    let held: Partial<ClaimFile> | undefined;
    try {
      held = (await readJsonFile(this.#file(proposal, generation))) as
        | Partial<ClaimFile>
        | undefined;
    } catch {
      // Its creator is still writing it.
      return { generation, state: "live" };
    }
    if (held === undefined) {
      // Removed by a finish since the listing: as good as none.
      return { generation, state: "dead" };
    }
    return {
      generation,
      state: typeof held.pid === "number" && isRunning(held.pid) ? "live" : "dead",
    };
  }

  /**
   * Takes the claim after `seen`, the generation `inspect` saw, by creating
   * generation `seen + 1` with an exclusive create. Of any number of
   * processes that saw the same generation, exactly one creates the next,
   * and one that saw an older generation finds the next one there already.
   */
  async takeAfter(proposal: string, seen: number): Promise<boolean> {
    await mkdir(this.#dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    const generation = seen + 1;
    try {
      const handle = await open(this.#file(proposal, generation), "wx", PRIVATE_FILE_MODE);
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, at: this.#now() } satisfies ClaimFile),
        );
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return false;
      }
      throw error;
    }
    this.#held.set(proposal, generation);
    // The older generations stay until `finish`: removing one would let a
    // process that saw an even older one create it again.
    return true;
  }

  /**
   * Takes the claim: `fresh` when no claim was there, `recovering` when an
   * ended process left one, or `busy` when a live process holds it or
   * another process took it first.
   */
  async take(proposal: string): Promise<"fresh" | "recovering" | "busy"> {
    const { generation, state } = await this.inspect(proposal);
    if (state === "live" || !(await this.takeAfter(proposal, generation))) {
      return "busy";
    }
    return state === "free" ? "fresh" : "recovering";
  }

  /** Lets go of a claim whose send ended without an outcome: the next send recovers. */
  async leave(proposal: string): Promise<void> {
    const generation = this.#held.get(proposal);
    if (generation === undefined) {
      return;
    }
    this.#held.delete(proposal);
    await writePrivateJson(this.#file(proposal, generation), {
      pid: null,
      at: this.#now(),
    } satisfies ClaimFile);
  }

  /** Removes a claim once its outcome is recorded. */
  async finish(proposal: string): Promise<void> {
    this.#held.delete(proposal);
    for (const generation of await this.#generations(proposal)) {
      await rm(this.#file(proposal, generation), { force: true });
    }
  }
}

/** The sends this device made in the last minute, across processes, for MAX_UPDATE_SENDS_PER_MINUTE. */
export class SendLimit {
  readonly #path: string;
  readonly #now: () => number;

  constructor(home: CommonsHome, now: () => number = Date.now) {
    this.#path = join(home.runDir, "update-sends.json");
    this.#now = now;
  }

  async #recent(): Promise<number[]> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(this.#path, "utf8"));
    } catch (error) {
      if (isNotFound(error) || error instanceof SyntaxError) {
        return [];
      }
      throw error;
    }
    const since = this.#now() - SEND_WINDOW_MS;
    return Array.isArray(value)
      ? value.filter((at): at is number => typeof at === "number" && at > since)
      : [];
  }

  /** Counts one send, or returns false when this device sent MAX_UPDATE_SENDS_PER_MINUTE in the last minute. */
  async take(): Promise<boolean> {
    const recent = await this.#recent();
    if (recent.length >= MAX_UPDATE_SENDS_PER_MINUTE) {
      return false;
    }
    await writePrivateJson(this.#path, [...recent, this.#now()]);
    return true;
  }
}

/** What one send did, for one line in the terminal. */
export type SendReport = {
  row: UpdateProposalRow;
  result: UpdateSendResult | { outcome: "busy" | "limited" };
};

/** What a run of the senders needs. */
export type SendContext = {
  home: CommonsHome;
  projectId: string;
  store: UpdateStore;
  tokens: WriteTokens;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  now?: () => number;
};

/**
 * Whether a send may trust the proposal's approval: its winning decision is
 * "approved" and a member of the project made it. The validator already
 * refuses an agent's decision, and sync refuses an event a non-member signed;
 * this checks again where the token is used.
 */
export function approvedByMember(row: UpdateProposalRow, members: ReadonlySet<string>): boolean {
  const { proposal } = row;
  return (
    proposal.state === "approved" &&
    proposal.decision === "approved" &&
    proposal.decidedBy !== null &&
    members.has(proposal.decidedBy)
  );
}

/**
 * Sends every approved update this process has a write token for, at most
 * MAX_UPDATE_SENDS_PER_MINUTE a minute on this device, and records each
 * outcome. A send that should be tried again records nothing.
 */
export async function sendApprovedUpdates(context: SendContext): Promise<SendReport[]> {
  const env = context.env ?? process.env;
  // A token of the wrong kind never reaches a claim or a request.
  const tokens: WriteTokens = {};
  for (const system of WEB_SOURCE_SYSTEMS) {
    const token = context.tokens[system];
    if (token !== undefined && writeTokenProblem(system, token) === null) {
      tokens[system] = token;
    }
  }
  const claims = new UpdateClaims(context.home, context.projectId, context.now);
  const limit = new SendLimit(context.home, context.now);
  await context.home.ensure();
  const members = new Set(await context.store.members());
  const rows = (await context.store.rows()).filter(
    (row) => approvedByMember(row, members) && tokens[row.proposal.system] !== undefined,
  );
  const reports: SendReport[] = [];
  for (const row of rows) {
    if (context.signal?.aborted === true) {
      break;
    }
    const { proposal } = row;
    const token = tokens[proposal.system] as string;
    const claim = await claims.take(proposal.id);
    if (claim === "busy") {
      reports.push({ row, result: { outcome: "busy" } });
      continue;
    }
    if (!(await limit.take())) {
      // Nothing was sent, so the next send is not a recovery.
      await claims.finish(proposal.id);
      reports.push({ row, result: { outcome: "limited" } });
      break;
    }
    // Another process may have sent it since the list was read.
    const current = (await context.store.rows()).find((item) => item.proposal.id === proposal.id);
    if (current === undefined || !approvedByMember(current, members)) {
      await claims.finish(proposal.id);
      continue;
    }
    let result: UpdateSendResult;
    try {
      const options = {
        proposal,
        item: row.item,
        token,
        fetch: context.fetch ?? fetch,
        recovering: claim === "recovering",
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      };
      result =
        proposal.system === "github"
          ? await sendGitHubUpdate({ ...options, origin: updateApiOrigin("github", env) })
          : await sendNotionUpdate({ ...options, apiOrigin: updateApiOrigin("notion", env) });
    } catch (error) {
      await claims.leave(proposal.id);
      throw error;
    }
    if (result.outcome === "retry") {
      await claims.leave(proposal.id);
    } else {
      await context.store.recordSent(proposal.id, result.outcome, result.detail);
      await claims.finish(proposal.id);
    }
    reports.push({ row, result });
  }
  return reports;
}

/** One line on what a send did. Never holds a token. */
export function sendLine(report: SendReport): string {
  const { row, result } = report;
  const name = `${SOURCE_SYSTEM_NAMES[row.proposal.system]} ${row.ref}`;
  switch (result.outcome) {
    case "sent":
      return terminalSafe(
        `Sent the update to ${name}${result.detail === undefined ? "" : `: ${result.detail}`}.`,
      );
    case "stale":
      return terminalSafe(
        `Did not send the update to ${name}: it changed since the proposal. Propose it again.`,
      );
    case "failed":
      return terminalSafe(
        `Could not send the update to ${name}: ${result.detail ?? "it was refused"}`,
      );
    case "retry":
      return terminalSafe(
        `Did not send the update to ${name} yet (${result.reason}); the next refresh tries again.`,
      );
    case "busy":
      return terminalSafe(`Another Commons process is sending the update to ${name}.`);
    case "limited":
      return `This device sent ${MAX_UPDATE_SENDS_PER_MINUTE} updates in the last minute; the rest wait for the next refresh.`;
  }
}
