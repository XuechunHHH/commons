// The WebSocket the sync client uses in Node.js: the `ws` library (MIT),
// which every supported Node.js version has, as a `SyncSocket`.

import { MAX_MESSAGE_LENGTH, type SocketFactory, type SyncSocket } from "@commons/core/sync";
import { WebSocket } from "ws";

/** Opens a `ws` WebSocket to `url`. Text messages arrive as strings. */
export const wsSocketFactory: SocketFactory = (url) =>
  new WebSocket(url, { maxPayload: MAX_MESSAGE_LENGTH }) as unknown as SyncSocket;
