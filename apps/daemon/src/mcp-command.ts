// `commons mcp --project <id>`: the MCP server any agent can start over
// stdio. If another Commons process already holds the project's store, this
// one passes the agent's messages through to it; otherwise it opens the store
// and serves the agent itself.

import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { CommonsHome } from "./home.js";
import { connectToHost, StoreHost } from "./host.js";
import type { DeviceIdentity } from "./identity.js";
import { StoreBusyError } from "./open-project.js";
import type { ProjectSettings } from "./project.js";

/** How many times to try reaching or becoming the host, while another process starts up. */
const HOST_ATTEMPTS = 25;
const HOST_RETRY_MS = 200;

export type McpCommandOptions = {
  home: CommonsHome;
  settings: ProjectSettings;
  identity: DeviceIdentity;
  agent: string | undefined;
  /** The tag the agent's writes carry, such as one `commons run` session's. */
  origin?: string | undefined;
  input: Readable;
  output: Writable;
};

/**
 * Serves MCP on `input` and `output` until the agent disconnects. Resolves
 * with how it was served: by passing through to a host, or by hosting.
 */
export async function runMcpCommand(
  options: McpCommandOptions,
): Promise<{ mode: "proxy"; done: Promise<void> } | { mode: "host"; host: StoreHost }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < HOST_ATTEMPTS; attempt += 1) {
    const connection = await connectToHost(options.home, options.settings.id, {
      ...(options.agent === undefined ? {} : { agent: options.agent }),
      ...(options.origin === undefined ? {} : { origin: options.origin }),
    });
    if (connection !== undefined) {
      const { socket, rest } = connection;
      if (rest.length > 0) {
        options.output.write(rest);
      }
      socket.pipe(options.output);
      options.input.pipe(socket);
      socket.resume();
      const done = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      return { mode: "proxy", done };
    }
    try {
      const host = await StoreHost.start(options);
      await host.serveMcp(options.input, options.output, options.agent, options.origin);
      return { mode: "host", host };
    } catch (error) {
      if (!(error instanceof StoreBusyError)) {
        throw error;
      }
      lastError = error;
    }
    await sleep(HOST_RETRY_MS);
  }
  throw lastError;
}
