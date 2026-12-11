// The proposed updates of a project another Commons process holds (LLD-12),
// read and written over its control socket. The write token and the calls
// to GitHub or Notion stay in this process.

import type { UpdateOutcome } from "@commons/core";
import type { UpdateProposalRow } from "@commons/core/sources";
import { terminalSafe } from "./acp/render.js";
import { NotReadyError } from "./commands.js";
import type { CommonsHome } from "./home.js";
import { controlRequest, type UpdateControlCall } from "./host.js";
import type { UpdateStore } from "./updates.js";

/**
 * The UpdateStore of the process that holds the project, over its control
 * socket, or undefined when no process holds it or it is older than
 * proposed updates.
 */
export async function remoteUpdateStore(
  home: CommonsHome,
  project: string,
): Promise<UpdateStore | undefined> {
  const call = async (request: UpdateControlCall): Promise<unknown> => {
    const reply = await controlRequest(home, project, { op: "updates", ...request });
    if (reply === undefined) {
      throw new NotReadyError("The Commons process that holds this project is gone.");
    }
    if (!reply.ok) {
      throw new NotReadyError(terminalSafe(reply.error));
    }
    return "result" in reply ? reply.result : undefined;
  };
  try {
    if (!Array.isArray(await call({ call: "rows" }))) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return {
    rows: async () => (await call({ call: "rows" })) as UpdateProposalRow[],
    members: async () => {
      const members = await call({ call: "members" });
      if (!Array.isArray(members) || !members.every((id) => typeof id === "string")) {
        throw new NotReadyError("The Commons process that holds this project sent no member list.");
      }
      return members as string[];
    },
    recordSent: async (proposal: string, outcome: UpdateOutcome, detail?: string) => {
      await call({ call: "sent", proposal, outcome, ...(detail === undefined ? {} : { detail }) });
    },
  };
}
