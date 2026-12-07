// The WebSocket the sync client uses in Node.js: the `ws` library (MIT), a
// dependency of the daemon, as a `SyncSocket`.

import {
  MAX_MESSAGE_LENGTH,
  parseRelayMessage,
  projectPath,
  type SocketFactory,
  type SyncSocket,
} from "@commons/core/sync";
import { WebSocket } from "ws";

/** Opens a `ws` WebSocket to `url`. Text messages arrive as strings. */
export const wsSocketFactory: SocketFactory = (url) =>
  new WebSocket(url, { maxPayload: MAX_MESSAGE_LENGTH }) as unknown as SyncSocket;

/** How long `relayManifestVersion` waits for the relay's first message. */
const RELAY_PROBE_MS = 5_000;

/** The WebSocket close code for a normal close. */
const CLOSE_NORMAL = 1000;

/**
 * The manifest version a relay holds for a project, from the challenge it
 * sends first on a new connection, or undefined if it does not answer. The
 * relay sends nothing back to the device that published a manifest, so this
 * is how a device learns the relay took one. Opens one short connection.
 */
export function relayManifestVersion(
  relay: string,
  project: string,
  socket: SocketFactory,
): Promise<number | undefined> {
  return new Promise((resolve) => {
    const connection = socket(`${relay}${projectPath(project)}`);
    const finish = (version: number | undefined) => {
      clearTimeout(timer);
      connection.onmessage = null;
      connection.onclose = null;
      connection.onerror = null;
      try {
        connection.close(CLOSE_NORMAL, "done");
      } catch {
        // Already closed.
      }
      resolve(version);
    };
    const timer = setTimeout(() => finish(undefined), RELAY_PROBE_MS);
    connection.onmessage = (event) => {
      try {
        const message = parseRelayMessage(event.data);
        finish(message.type === "challenge" ? message.manifestVersion : undefined);
      } catch {
        finish(undefined);
      }
    };
    connection.onclose = () => finish(undefined);
    connection.onerror = () => finish(undefined);
  });
}
