// `commons updates` (LLD-12): lists the open proposed updates, lets a person
// approve or dismiss one, and sends approved ones once with a write token.
// Approving asks the person at the terminal to type yes after reading the
// exact change; outside a terminal it is refused, so an agent running
// commands in a shell cannot approve what it proposed.

import { WEB_SOURCE_SYSTEMS, type WebSourceSystem } from "@commons/core";
import { terminalSafe } from "./acp/render.js";
import {
  checkedWriteTokens,
  type Io,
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
import { resolveProject } from "./project.js";
import { remoteUpdateStore } from "./remote-updates.js";
import { pollUntil } from "./sync/join.js";
import {
  findProposal,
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
  | { action: "approve" | "dismiss"; id: string; project?: string }
  | { action: "send"; system?: WebSourceSystem; tokenStdin: boolean; project?: string };

/** Whether `word` names a system updates are sent to: GitHub or Notion, not a folder. */
export function isUpdateSystem(word: string | undefined): word is WebSourceSystem {
  return (WEB_SOURCE_SYSTEMS as readonly string[]).includes(word ?? "");
}

/** How long a decision waits to reach the relay, as `commons connect` waits. */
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

/** `commons updates`, `commons updates approve <id>`, `dismiss <id>`, and `send [system] [--token-stdin]`. */
export async function updatesCommand(
  home: CommonsHome,
  options: UpdatesOptions,
  io: Io,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const out = (text: string) => io.stdout.write(`${text}\n`);
  // Before anything opens: a person approves at a terminal, or not at all.
  if (options.action === "approve" && !isTerminal(io.stdin)) {
    throw new UsageError(
      "approve needs a person at a terminal: it shows the exact change and asks you to type yes. Run it yourself in a terminal.",
    );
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
        out(
          "Approve one with commons updates approve <id>, or dismiss it with commons updates dismiss <id>.",
        );
        break;
      }
      case "approve":
      case "dismiss": {
        const row = findProposal(rows, options.id);
        if (row.proposal.state !== "proposed") {
          throw new UpdateError(
            `That proposal is ${row.proposal.state} already, so nothing changed.`,
          );
        }
        if (options.action === "approve") {
          out(proposalText(row, names));
          io.stderr.write("Send this exact update? Type yes to approve: ");
          if ((await readLine(io.stdin, { blank: true })).toLowerCase() !== "yes") {
            out("Nothing was approved.");
            return 1;
          }
        }
        await store.decide(
          row.proposal.id,
          options.action === "approve" ? "approved" : "dismissed",
        );
        wrote = true;
        if (options.action === "dismiss") {
          out("Dismissed. Nothing is sent.");
          break;
        }
        if (tokens[row.proposal.system] === undefined) {
          out(
            `Approved. A Commons process with ${UPDATE_TOKEN_ENV[row.proposal.system]} set sends it: commons run, commons connect, or commons updates send.`,
          );
          break;
        }
        code = reportSends(await send(home, settings.id, store, tokens, env, row.proposal.id), out);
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
  only?: string,
): Promise<SendReport[]> {
  return sendApprovedUpdates({
    home,
    projectId,
    store,
    tokens,
    env,
    ...(only === undefined ? {} : { only }),
  });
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
