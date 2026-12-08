// The store host: one process holds a project's .rl file, and `commons mcp`
// in other processes reaches it through a private local socket with a token.

import { stat, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CommonsHome, writePrivateJson } from "./home.js";
import { connectToHost, controlRequest, SessionNames, StoreHost } from "./host.js";
import { runMcpCommand } from "./mcp-command.js";
import { withOrigin } from "./memory.js";
import { StoreBusyError } from "./open-project.js";
import { RemoteMemory } from "./remote-memory.js";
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

  it("answers control requests on one connection in order", async () => {
    await startHost();
    const connection = await connectToHost(home, TEST_SETTINGS.id, { control: true });
    if (connection === undefined) {
      throw new Error("no host");
    }
    const replies = await new Promise<string[]>((resolve) => {
      let text = connection.rest.toString("utf8");
      connection.socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
        const lines = text.split("\n").filter((line) => line !== "");
        if (lines.length === 2) {
          connection.socket.destroy();
          resolve(lines);
        }
      });
      connection.socket.resume();
      connection.socket.write('{"op":"rotate"}\n{"op":"status"}\n');
    });
    expect(replies.map((line) => JSON.parse(line))).toEqual([
      { ok: false, error: "This project was made without sync." },
      { ok: true, status: null },
    ]);
  });

  it("gives up on a control request a host never answers", async () => {
    // A host that accepts the handshake and then says nothing.
    const silent = createServer((socket) => {
      socket.once("data", () => socket.write('{"ok":true}\n'));
    });
    await new Promise<void>((resolve) => silent.listen(home.socketPath(TEST_SETTINGS.id), resolve));
    try {
      await writePrivateJson(home.socketTokenFile(TEST_SETTINGS.id), {
        token: "t",
        pid: process.pid,
      });
      const reply = await controlRequest(home, TEST_SETTINGS.id, { op: "status" }, 200);
      expect(reply).toMatchObject({ ok: false });
      expect(reply?.ok === false && reply.error).toContain("did not answer in time");
    } finally {
      await new Promise((resolve) => silent.close(resolve));
    }
  });

  it("gives each agent session its own name, carries its memory calls, and sends it every write", async () => {
    const running = await startHost();
    expect(running.sessions.claim("kiro")).toBe("kiro");
    const second = await RemoteMemory.connect({
      home,
      settings: TEST_SETTINGS,
      agent: "kiro",
      origin: "second-origin",
    });
    if (second === undefined) {
      throw new Error("no host");
    }
    expect(second.session).toBe("kiro-2");
    const writes: (string | undefined)[] = [];
    second.onWrite((_written, description, origin) => writes.push(`${origin}: ${description}`));
    // A write in the host reaches the remote session, with its origin.
    await withOrigin("host-origin", () =>
      running.memory.decide("kiro", { choice: "Use Stripe", reason: "fast" }),
    );
    // The remote session's own write carries its origin.
    const work = await running.memory.openWorkItem("Billing");
    const task = await running.memory.createTask("Parser", work.id);
    const claimed = await second.claim("kiro-2", { task: task.id, until: "1h" });
    expect(claimed.event.kind).toBe("Claimed");
    expect((await second.tasks({ status: "open" })).rows.map((row) => row.title)).toEqual([
      "Parser",
    ]);
    // The host writes under the session's own name, whatever the call names.
    const task2 = await running.memory.createTask("Exporter", work.id);
    const forged = await second.claim("claude", { task: task2.id, until: "1h" });
    expect(forged.event.agent).toBe("kiro-2");
    await expect(second.claim("kiro-2", { task: "f".repeat(64), until: "1h" })).rejects.toThrow(
      /No task has id/,
    );
    const deadline = Date.now() + 2_000;
    while (writes.length < 4 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // Another session's write arrives without its origin, so no session learns another's.
    expect(writes[0]).toMatch(/^undefined: Recorded a decision/);
    expect(writes.at(-1)).toMatch(/^second-origin: Claimed a task/);
    // No other session can take this session's origin.
    await expect(
      RemoteMemory.connect({
        home,
        settings: TEST_SETTINGS,
        agent: "codex",
        origin: "second-origin",
      }),
    ).rejects.toThrow(/uses that origin/);
    // Its name is free again once it closes.
    second.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(running.sessions.claim("kiro")).toBe("kiro-2");
  });

  it("binds the origin of a session from #50, which names it on each call, at its first call", async () => {
    const running = await startHost();
    const origins: (string | undefined)[] = [];
    running.memory.onWrite((_written, _description, origin) => origins.push(origin));
    const work = await running.memory.openWorkItem("Billing");
    const first = await running.memory.createTask("Parser", work.id);
    const second = await running.memory.createTask("Exporter", work.id);
    origins.length = 0;
    const connection = await connectToHost(home, TEST_SETTINGS.id, { control: true });
    if (connection === undefined) {
      throw new Error("no host");
    }
    const { socket } = connection;
    let received = connection.rest.toString("utf8");
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("utf8");
    });
    socket.resume();
    const replies = () =>
      received
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    const send = async (request: object, count: number) => {
      socket.write(`${JSON.stringify(request)}\n`);
      const deadline = Date.now() + 2_000;
      while (replies().filter((reply) => "ok" in reply).length < count && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    // What a #50 commons run sends: no origin on session, the origin on each call.
    await send({ op: "session", agent: "kiro" }, 1);
    const claim = (task: string, origin: string) => ({
      op: "memory",
      method: "claim",
      args: ["kiro", { task, until: "1h" }],
      origin,
    });
    await send(claim(first.id, "old-origin"), 2);
    await send(claim(second.id, "someone-else"), 3);
    expect(origins).toEqual(["old-origin", "old-origin"]);
    // Its own writes come back with its origin.
    expect(
      replies()
        .filter((reply) => "write" in reply)
        .map((reply) => reply.origin),
    ).toEqual(["old-origin", "old-origin"]);
    socket.destroy();
  });

  it("claims nothing for a session request whose client left while an earlier request ran", async () => {
    const running = await startHost();
    // A slow request ahead of the session op, as an invite to an unreachable relay is.
    (running.project as { sync: unknown }).sync = {
      invite: () => new Promise((resolve) => setTimeout(() => resolve({}), 300)),
      stop: async () => undefined,
    };
    const connection = await connectToHost(home, TEST_SETTINGS.id, { control: true });
    if (connection === undefined) {
      throw new Error("no host");
    }
    connection.socket.write(
      `${JSON.stringify({ op: "invite", site: "https://a.example" })}\n${JSON.stringify({ op: "session", agent: "kiro", origin: "left-early" })}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    connection.socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(running.sessions.claim("kiro")).toBe("kiro");
    expect(running.sessions.claimOrigin("left-early")).toBe(true);
  });

  it("keeps a suffixed session name within 64 characters", () => {
    const names = new SessionNames();
    const long = "a".repeat(64);
    expect(names.claim(long)).toBe(long);
    expect(names.claim(long)).toBe(`${"a".repeat(62)}-2`);
  });

  it("says when the process that holds the project is too old for a second session", async () => {
    // A Commons from before sessions: it answers the session op as an unknown
    // request, after lines that are not replies, which the client ignores.
    const old = createServer((socket) => {
      let lines = 0;
      socket.on("data", (chunk) => {
        for (const _ of chunk.toString().matchAll(/\n/g)) {
          lines += 1;
          socket.write(
            lines === 1
              ? '{"ok":true}\n'
              : 'null\n"x"\n{"write":null}\n{"ok":false,"error":"Not a control request."}\n',
          );
        }
      });
    });
    await new Promise<void>((resolve) => old.listen(home.socketPath(TEST_SETTINGS.id), resolve));
    try {
      await writePrivateJson(home.socketTokenFile(TEST_SETTINGS.id), {
        token: "t",
        pid: process.pid,
      });
      await expect(
        RemoteMemory.connect({ home, settings: TEST_SETTINGS, agent: "kiro" }),
      ).rejects.toThrow(/is an older version/);
    } finally {
      await new Promise((resolve) => old.close(resolve));
    }
  });

  it("tells a remote session when the host exits, and fails its later calls", async () => {
    const running = await startHost();
    const second = await RemoteMemory.connect({ home, settings: TEST_SETTINGS, agent: "kiro" });
    if (second === undefined) {
      throw new Error("no host");
    }
    let lost = false;
    void second.lost.then(() => {
      lost = true;
    });
    await running.close();
    host = undefined;
    await second.lost;
    expect(lost).toBe(true);
    await expect(second.tasks({ status: "open" })).rejects.toThrow(/is gone/);
  });

  it("connectToHost finds no host when none is running", async () => {
    expect(await connectToHost(home, TEST_SETTINGS.id, { agent: "claude" })).toBeUndefined();
  });
});

describe("StoreHost handshakes and lifetime", () => {
  const raw = (lines: string, wait = false) =>
    new Promise<{ reply: string; ms: number }>((resolve) => {
      const started = Date.now();
      const socket = connect(home.socketPath(TEST_SETTINGS.id));
      let reply = "";
      socket.on("data", (chunk) => {
        reply += chunk.toString();
      });
      socket.on("close", () => resolve({ reply, ms: Date.now() - started }));
      socket.on("error", () => undefined);
      if (!wait) {
        socket.write(lines);
      }
    });

  it("closes a connection that sends no handshake within the timeout", async () => {
    await startHost();
    const { reply, ms } = await raw("", true);
    expect(reply).toBe("");
    expect(ms).toBeGreaterThanOrEqual(4_900);
  }, 10_000);

  it("closes a connection whose handshake is too long", async () => {
    await startHost();
    const { reply, ms } = await raw("x".repeat(2_000));
    expect(reply).toBe("");
    expect(ms).toBeLessThan(4_000);
  });

  it("ends a passing-through commons mcp when the host closes", async () => {
    const running = await startHost();
    const served = await runMcpCommand({
      home,
      settings: TEST_SETTINGS,
      identity: TEST_IDENTITY,
      agent: "codex",
      input: new PassThrough(),
      output: new PassThrough(),
    });
    expect(served.mode).toBe("proxy");
    await running.close();
    host = undefined;
    await expect(served.mode === "proxy" ? served.done : undefined).resolves.toBeUndefined();
  });

  it("commons mcp hosts the store itself when no host is running", async () => {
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
    expect(served.mode).toBe("host");
    if (served.mode === "host") {
      host = served.host;
      await served.host.memory.addMember(TEST_IDENTITY.name);
    }
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(streamTransport(fromServer, toServer));
    const tools = await client.listTools();
    expect(tools.tools.length).toBeGreaterThan(0);
    // And it serves later processes through the socket.
    expect(await connectToHost(home, TEST_SETTINGS.id, { agent: "claude" })).toBeDefined();
    await client.close();
  });

  it("names every possible cause when the store cannot be opened", async () => {
    await home.ensure();
    await writeFile(home.storeFile(TEST_SETTINGS.id), "not a relate file");
    await expect(
      StoreHost.start({ home, settings: TEST_SETTINGS, identity: TEST_IDENTITY }),
    ).rejects.toThrow(
      "Another Commons process may be opening it, or the file is damaged or unreadable.",
    );
  });

  it("names the process that holds the store", async () => {
    await startHost();
    await expect(
      StoreHost.start({ home, settings: TEST_SETTINGS, identity: TEST_IDENTITY }),
    ).rejects.toThrow(`Another Commons process (pid ${process.pid})`);
  });
});
