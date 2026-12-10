// The shared setup of a project another Commons process holds (LLD-13),
// read and written over its control socket. The checks and the secret
// scrub run in that process, as for a share made there.

import { terminalSafe } from "./acp/render.js";
import type { CommonsHome } from "./home.js";
import { controlRequest, type SetupControlCall } from "./host.js";
import { type SetupStore, SetupStoreError, type SetupView, type Shared } from "./setup.js";

/**
 * The SetupStore of the process that holds the project, over its control
 * socket, or undefined when no process holds it or it is older than
 * shared setup. The checks and the scrub run in that process.
 */
export async function remoteSetupStore(
  home: CommonsHome,
  project: string,
): Promise<SetupStore | undefined> {
  const call = async (request: SetupControlCall): Promise<unknown> => {
    const reply = await controlRequest(home, project, { op: "setup", ...request });
    if (reply === undefined) {
      throw new SetupStoreError("The Commons process that holds this project is gone.");
    }
    if (!reply.ok) {
      throw new SetupStoreError(terminalSafe(reply.error));
    }
    return "result" in reply ? reply.result : undefined;
  };
  try {
    const first = (await call({ call: "view" })) as Partial<SetupView> | null;
    if (!Array.isArray(first?.servers)) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return {
    view: async () => (await call({ call: "view" })) as SetupView,
    shareSkill: async (skill) => (await call({ call: "share-skill", skill })) as Shared,
    shareMcpServer: async (server) => (await call({ call: "share-mcp", server })) as Shared,
  };
}
