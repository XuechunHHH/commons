// The store host: one process holds a project's .rl file, and `commons mcp`
// in other processes reaches it through a private local socket with a token.

import { stat } from "node:fs/promises";
import { connect } from "node:net";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommonsHome } from "./home.js";
import { connectToHost, StoreHost } from "./host.js";
import { runMcpCommand } from "./mcp-command.js";
import { StoreBusyError } from "./open-project.js";
import { TEST_IDENTITY, TEST_SETTINGS, temporaryHome } from "./test-support.js";

// An MCP client transport over a pair of streams, the client side of stdio.
function streamTransport(input: Readable, output: Writable): Transport {
  const buffer = new ReadBuffer();
  const transport: Transport = {
    async start() {
      input.on("data", (chunk: Buffer) => {
        buffer.append(chunk);
        for (let message = buffer.readMessage(); message !== null; message = buffer.readMessage()) {
          transport.onmessage?.(message);
        }
      });
    },
    async send(message: JSONRPCMessage) {
      output.write(serializeMessage(message));
    },
    async close() {
      output.end();
      transport.onclose?.();
    },
  };
  return transport;
}

let home: CommonsHome;
let cleanup: () => Promise<void>;
let host: StoreHost | undefined;

beforeEach(async () => {
  ({ home, cleanup } = await temporaryHome());
});

afterEach(async () => {
  await host?.close();
  host = undefined;
  await cleanup();
});

async function startHost(): Promise<StoreHost> {
  host = await StoreHost.start({ home, settings: TEST_SETTINGS, identity: TEST_IDENTITY });
  await host.memory.addMember(TEST_IDENTITY.name);
  return host;
}

describe("StoreHost", () => {
  it("makes the socket and token file private to the user", async () => {
    await startHost();
    if (process.platform !== "win32") {
      expect((await stat(home.socketPath(TEST_SETTINGS.id))).mode & 0o777).toBe(0o600);
      expect((await stat(home.runDir)).mode & 0o777).toBe(0o700);
    }
    expect((await stat(home.socketTokenFile(TEST_SETTINGS.id))).mode & 0o777).toBe(0o600);
  });

  it("a second open of the same store is refused", async () => {
    await startHost();
    await expect(
      StoreHost.start({ home, settings: TEST_SETTINGS, identity: TEST_IDENTITY }),
    ).rejects.toBeInstanceOf(StoreBusyError);
  });

  it("commons mcp passes an agent's calls through to the host, with its agent name", async () => {
    const running = await startHost();
    const toServer = new PassThrough();
    const fromServer = new PassThrough();
    const served = await runMcpCommand({
      home,
      settings: TEST_SETTINGS,
      identity: TEST_IDENTITY,
      agent: "codex",
      input: toServer,
      output: fromServer,
    });
    expect(served.mode).toBe("proxy");
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(streamTransport(fromServer, toServer));
    const result = (await client.callTool({
      name: "decide",
      arguments: { choice: "Use Stripe", reason: "fast" },
    })) as { content: { text: string }[] };
    expect(JSON.parse(result.content[0]?.text ?? "").recorded).toBe(
      "Recorded a decision: Use Stripe",
    );
    const timeline = await running.memory.timeline({ entity: "stripe" });
    expect(timeline.rows[0]).toMatchObject({ agent: "codex", by: "Ana" });
    await client.close();
  });

  it("rejects a connection with a wrong or missing token", async () => {
    await startHost();
    for (const line of ['{"token":"wrong"}\n', '{"agent":"claude"}\n', "not json\n"]) {
      const reply = await new Promise<string>((resolve) => {
        const socket = connect(home.socketPath(TEST_SETTINGS.id));
        let text = "";
        socket.on("data", (chunk) => {
          text += chunk.toString();
        });
        socket.on("close", () => resolve(text));
        socket.write(line);
      });
      expect(reply).toBe('{"error":"wrong token"}\n');
    }
  });

  it("connectToHost finds no host when none is running", async () => {
    expect(await connectToHost(home, TEST_SETTINGS.id, "claude")).toBeUndefined();
  });
});
