// `commons updates` (LLD-12): lists the open proposed updates and sends
// approved ones once with a write token. A person approves or dismisses a
// proposal in the web app only (owner decision, Dec 10): an agent that runs
// commands as the user could answer any terminal prompt, so `approve` and
// `dismiss` only print the web app's link and exit 2.

import { WEB_SOURCE_SYSTEMS, type WebSourceSystem } from "@commons/core";
import { terminalSafe } from "./acp/render.js";
import {
  checkedWriteTokens,
  type Io,
  inviteSite,
  isTerminal,
  NotReadyError,
  readLine,
  requireIdentity,
  UsageError,
} from "./commands.js";
import { readHiddenLine } from "./connect-source.js";
import type { CommonsHome } from "./home.js";
import { StoreHost } from "./host.js";
import { StoreBusyError } from "./open-project.js";
import { ProjectError, resolveProject } from "./project.js";
import { remoteUpdateStore } from "./remote-updates.js";
import { pollUntil } from "./sync/join.js";
import {
  localUpdateStore,
  proposalText,
  type SendReport,
  sendApprovedUpdates,
  sendLine,
  takeWriteTokens,
  UPDATE_TOKEN_ENV,
  UpdateError,
  type UpdateStore,
  type WriteTokens,
  writeTokenProblem,
} from "./updates.js";

/** What `commons updates` was asked to do. */
export type UpdatesOptions =
  | { action: "list"; project?: string }
  /** Decides nothing: names the web app's Updates tab, where a person decides. */
  | { action: "approve" | "dismiss"; project?: string }
  | { action: "send"; system?: WebSourceSystem; tokenStdin: boolean; project?: string };

/** Whether `word` names a system updates are sent to: GitHub or Notion, not a folder. */
export function isUpdateSystem(word: string | undefined): word is WebSourceSystem {
  return (WEB_SOURCE_SYSTEMS as readonly string[]).includes(word ?? "");
}

/**
 * The web app's Updates tab for a project, where a person approves or
 * dismisses its proposals: on COMMONS_WEB_ORIGIN when set, else the hosted site.
 */
export function updatesPageUrl(projectId: string, env: NodeJS.ProcessEnv = process.env): string {
  return `${inviteSite(undefined, env)}/app/#/p/${encodeURIComponent(projectId)}/updates`;
}

/** How long a send's outcome waits to reach the relay, as `commons connect` waits. */
const SEND_WAIT_MS = 15_000;

// The write tokens for a send: from stdin for one system, else the environment.
async function sendTokens(
  options: Extract<UpdatesOptions, { action: "send" }>,
  io: Io,
  env: NodeJS.ProcessEnv,
): Promise<WriteTokens> {
  let tokens: WriteTokens;
  if (options.tokenStdin) {
    if (options.system === undefined) {
      throw new UsageError(
        "--token-stdin reads one token: name the system, commons updates send github.",
      );
    }
    const name = options.system === "github" ? "GitHub write" : "Notion write";
    const token = isTerminal(io.stdin) ? await readHiddenLine(io, name) : await readLine(io.stdin);
    tokens = token === "" ? {} : { [options.system]: token };
  } else {
    tokens = takeWriteTokens({ ...env });
    if (options.system !== undefined) {
      tokens =
        tokens[options.system] === undefined ? {} : { [options.system]: tokens[options.system] };
    }
  }
  for (const system of ["github", "notion"] as const) {
    const token = tokens[system];
    const problem = token === undefined ? null : writeTokenProblem(system, token);
    if (problem !== null) {
      throw new NotReadyError(problem);
    }
  }
  return tokens;
}

/**
 * `commons updates`, and `send [system] [--token-stdin]`. `approve <id>` and
 * `dismiss <id>` decide nothing: they name the web app's Updates tab and exit 2.
 */
export async function updatesCommand(
  home: CommonsHome,
  options: UpdatesOptions,
  io: Io,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const out = (text: string) => io.stdout.write(`${text}\n`);
  // Before anything opens: no terminal path decides a proposal.
  if (options.action === "approve" || options.action === "dismiss") {
    let page: string;
    try {
      page = updatesPageUrl((await resolveProject(home, options.project)).id, env);
    } catch (error) {
      if (!(error instanceof ProjectError)) {
        throw error;
      }
      // No project to name: the web app's start page lists them.
      page = `${inviteSite(undefined, env)}/app/`;
    }
    throw new UsageError(`Approve or dismiss in the web app: ${page}.`);
  }
  const tokens =
    options.action === "send"
      ? await sendTokens(options, io, env)
      : checkedWriteTokens(takeWriteTokens({ ...env }), out);
  if (options.action === "send" && tokens.github === undefined && tokens.notion === undefined) {
    throw new NotReadyError(
      `Sending needs a write token: set ${UPDATE_TOKEN_ENV.github} or ${UPDATE_TOKEN_ENV.notion}, or pass one with --token-stdin.`,
    );
  }
  const identity = await requireIdentity(home);
  const settings = await resolveProject(home, options.project);
  let host: StoreHost | undefined;
  let store: UpdateStore;
  try {
    host = await StoreHost.start({
      home,
      settings,
      identity,
      onNotice: (text) => out(`  ${text}`),
    });
    store = localUpdateStore(host.project);
  } catch (error) {
    if (!(error instanceof StoreBusyError)) {
      throw error;
    }
    const remote = await remoteUpdateStore(home, settings.id);
    if (remote === undefined) {
      throw new NotReadyError(
        `Project "${terminalSafe(settings.name)}" is open in another Commons process that cannot answer for proposed updates. Stop it, then try again.`,
      );
    }
    store = remote;
  }
  try {
    const names = new Map<string, string>();
    if (host !== undefined) {
      for (const member of await host.project.projector.members()) {
        names.set(member.id, member.name ?? member.id);
      }
    }
    const rows = await store.rows();
    let code = 0;
    let wrote = false;
    switch (options.action) {
      case "list": {
        const open = rows.filter(
          (row) => row.proposal.state === "proposed" || row.proposal.state === "approved",
        );
        if (open.length === 0) {
          out("No open proposed updates.");
          break;
        }
        out(`${open.length} open proposed update${open.length === 1 ? "" : "s"}:`);
        for (const row of open) {
          out(proposalText(row, names));
        }
        out(`Approve or dismiss in the web app: ${updatesPageUrl(settings.id, env)}.`);
        break;
      }
      case "send": {
        const reports = await send(home, settings.id, store, tokens, env);
        if (reports.length === 0) {
          out("No approved updates to send with this token.");
        }
        code = reportSends(reports, out);
        wrote = reports.length > 0;
        break;
      }
    }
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
    return code;
  } catch (error) {
    if (error instanceof UpdateError) {
      throw new NotReadyError(terminalSafe(error.message));
    }
    throw error;
  } finally {
    await host?.close();
  }
}

async function send(
  home: CommonsHome,
  projectId: string,
  store: UpdateStore,
  tokens: WriteTokens,
  env: NodeJS.ProcessEnv,
): Promise<SendReport[]> {
  return sendApprovedUpdates({ home, projectId, store, tokens, env });
}

// Prints each send, and returns 1 when any did not send.
function reportSends(reports: readonly SendReport[], out: (text: string) => void): number {
  let code = 0;
  for (const report of reports) {
    out(sendLine(report));
    if (report.result.outcome !== "sent") {
      code = 1;
    }
  }
  return code;
}
