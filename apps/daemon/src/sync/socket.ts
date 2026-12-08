// The WebSocket the sync client uses in Node.js: the `ws` library (MIT), a
// dependency of the daemon, as a `SyncSocket`.

import {
  manifestHash,
  type RelayManifest,
  type SigningKeyPair,
  verifyManifest,
} from "@commons/core";
import {
  MAX_MESSAGE_LENGTH,
  parseRelayMessage,
  projectPath,
  type SocketFactory,
  type SyncSocket,
  signHello,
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
      // A socket still connecting reports its close as an error; with no
      // handler, `ws` throws it and ends the process.
      connection.onerror = () => undefined;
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

/**
 * Whether the relay holds this very manifest at its version: "same", a
 * different one there ("other", another admin's won), none yet ("missing"),
 * or undefined if the relay did not answer. It joins as `signer`, asks for
 * the manifests from that version on, compares the one at that version by
 * hash, and closes. The relay sends nothing back to a manifest's publisher,
 * and a version alone cannot tell two admins' manifests apart.
 */
export function relayHoldsManifest(
  relay: string,
  project: string,
  socket: SocketFactory,
  signer: SigningKeyPair,
  manifest: { version: number },
  /** The manifest before it, which another admin's manifest must follow. */
  previous: RelayManifest,
): Promise<"same" | "other" | "missing" | undefined> {
  return new Promise((resolve) => {
    const connection = socket(`${relay}${projectPath(project)}`);
    let done = false;
    const finish = (answer: "same" | "other" | "missing" | undefined) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      connection.onmessage = null;
      connection.onclose = null;
      // A socket still connecting reports its close as an error; with no
      // handler, `ws` throws it and ends the process.
      connection.onerror = () => undefined;
      try {
        connection.close(CLOSE_NORMAL, "done");
      } catch {
        // Already closed.
      }
      resolve(answer);
    };
    const timer = setTimeout(() => finish(undefined), RELAY_PROBE_MS);
    // One message at a time, in order: the manifests come before `need`.
    let queue: Promise<void> = Promise.resolve();
    connection.onmessage = (event) => {
      queue = queue.then(async () => {
        let message: ReturnType<typeof parseRelayMessage>;
        try {
          message = parseRelayMessage(event.data);
        } catch {
          finish(undefined);
          return;
        }
        if (message.type === "challenge") {
          if (message.manifestVersion < manifest.version) {
            finish("missing");
            return;
          }
          const { device, sig } = await signHello(project, message.nonce, signer);
          connection.send(
            JSON.stringify({
              type: "hello",
              project,
              device,
              manifestVersion: manifest.version - 1,
              buckets: {},
              sig,
            }),
          );
        } else if (message.type === "manifest") {
          const held = message.signed as { version?: unknown };
          if (held.version === manifest.version) {
            if ((await manifestHash(held)) === (await manifestHash(manifest))) {
              finish("same");
              return;
            }
            // "Other" only for a manifest that really follows the previous
            // one, signed by its admin: a relay that sends junk must not make
            // this device drop its own change. Anything else is no answer.
            try {
              await verifyManifest(held, previous);
              finish("other");
            } catch {
              finish(undefined);
            }
          }
        } else if (message.type === "need" || message.type === "reject") {
          // The relay sends the manifests before `need`; none at that version means none yet.
          finish(message.type === "need" ? "missing" : undefined);
        }
      });
    };
    connection.onclose = () => finish(undefined);
    connection.onerror = () => finish(undefined);
  });
}
