// The relay probes: a relay that takes the TCP connection but never answers
// the WebSocket handshake ends a probe with "no answer", never a crash.

import { createServer, type Server, type Socket } from "node:net";
import { generateDeviceKeys, type RelayManifest } from "@commons/core";
import { afterEach, describe, expect, it } from "vitest";
import { relayHoldsManifest, relayManifestVersion, wsSocketFactory } from "./socket.js";

const PROJECT = "a".repeat(43);

let server: Server | undefined;
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.destroy();
  }
  await new Promise((resolve) => server?.close(resolve));
  server = undefined;
});

// A port that accepts connections and then says nothing.
async function silentRelay(): Promise<string> {
  server = createServer((socket) => {
    sockets.push(socket);
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("no port");
  }
  return `ws://127.0.0.1:${address.port}`;
}

describe("relay probes against a relay that never answers", () => {
  it("give no answer instead of throwing", async () => {
    const relay = await silentRelay();
    expect(await relayManifestVersion(relay, PROJECT, wsSocketFactory)).toBeUndefined();
    const keys = await generateDeviceKeys();
    expect(
      await relayHoldsManifest(
        relay,
        PROJECT,
        wsSocketFactory,
        keys.sign,
        { version: 2 },
        {} as RelayManifest,
      ),
    ).toBeUndefined();
  }, 20_000);
});
