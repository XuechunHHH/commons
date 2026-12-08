// The live WebSocket binds 127.0.0.1 only, rejects a missing or wrong token,
// rejects other origins and hosts, and pairs the web app with a one-time code.

import { stat } from "node:fs/promises";
import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { CommonsHome } from "./home.js";
import { readJsonFile } from "./home.js";
import {
  CLOSE_CODES,
  LIVE_HOST,
  LiveServer,
  MAX_PAIRING_ATTEMPTS,
  MAX_PENDING_CONNECTIONS,
  PAIRING_LOCKOUT_MS,
} from "./live.js";
import { temporaryHome } from "./test-support.js";

const SITE = "https://commons.example";

let home: CommonsHome;
let cleanup: () => Promise<void>;
let server: LiveServer;
let codes: string[];
let pauses: number[];
let received: unknown[];
let clock: number;
let pairedFrom: (string | undefined)[];

beforeEach(async () => {
  ({ home, cleanup } = await temporaryHome());
  codes = [];
  pauses = [];
  received = [];
  pairedFrom = [];
  clock = 1_000_000;
  server = await LiveServer.start({
    home,
    webOrigins: [SITE],
    onPairingCode: (code) => codes.push(code),
    onPairingPaused: (ms) => pauses.push(ms),
    onPaired: (origin) => pairedFrom.push(origin),
    now: () => clock,
    onMessage: (message) => received.push(message),
    snapshot: () => [{ type: "snapshot" }],
  });
});

afterEach(async () => {
  await server.close();
  await cleanup();
});

type Outcome = { messages: unknown[]; closeCode?: number; status?: number };

// Opens a socket, sends `first`, and collects what happens within a short time.
function session(
  first: unknown,
  headers: Record<string, string> = {},
  host = LIVE_HOST,
): Promise<Outcome> {
  return new Promise((resolve) => {
    const outcome: Outcome = { messages: [] };
    const ws = new WebSocket(`ws://${host}:${server.port}`, { headers });
    ws.on("open", () => {
      if (first !== undefined) {
        ws.send(JSON.stringify(first));
      }
    });
    ws.on("message", (data) => outcome.messages.push(JSON.parse(data.toString())));
    ws.on("unexpected-response", (_request, response) => {
      outcome.status = response.statusCode ?? 0;
      resolve(outcome);
    });
    ws.on("error", () => resolve(outcome));
    ws.on("close", (code) => {
      outcome.closeCode = code;
      resolve(outcome);
    });
    setTimeout(() => {
      ws.close();
    }, 300);
  });
}

describe("LiveServer", () => {
  it("binds 127.0.0.1 only and writes live.json with mode 0600", async () => {
    const live = (await readJsonFile(home.liveFile)) as {
      sessions: { host: string; port: number; token: string }[];
    };
    expect(live.sessions).toEqual([
      { pid: process.pid, host: "127.0.0.1", port: server.port, token: server.token },
    ]);
    expect((await stat(home.liveFile)).mode & 0o777).toBe(0o600);
    // The server is not reachable through another loopback address.
    const other = await session({ type: "hello", token: server.token }, {}, "127.0.0.2").catch(
      () => ({ messages: [] }),
    );
    expect(other.messages).toEqual([]);
  });

  it("accepts the token from live.json and sends the snapshot", async () => {
    const outcome = await session({ type: "hello", token: server.token });
    expect(outcome.messages).toEqual([{ type: "welcome" }, { type: "snapshot" }]);
  });

  it("rejects a missing or wrong token", async () => {
    expect((await session({ type: "hello", token: "wrong" })).closeCode).toBe(
      CLOSE_CODES.unauthorized,
    );
    expect((await session({ type: "hello" })).closeCode).toBe(CLOSE_CODES.badMessage);
    expect((await session({ type: "answer", question: "q", choice: "c" })).closeCode).toBe(
      CLOSE_CODES.unauthorized,
    );
  });

  it("closes a connection that never authenticates", async () => {
    const outcome = await new Promise<Outcome>((resolve) => {
      const ws = new WebSocket(`ws://${LIVE_HOST}:${server.port}`);
      ws.on("close", (code) => resolve({ messages: [], closeCode: code }));
    });
    expect(outcome.closeCode).toBe(CLOSE_CODES.unauthorized);
  }, 10_000);

  it("rejects other origins and other Host names", async () => {
    expect(
      (await session({ type: "hello", token: server.token }, { Origin: "https://evil.example" }))
        .status,
    ).toBe(403);
    expect(
      (await session({ type: "hello", token: server.token }, { Host: "evil.example" })).status,
    ).toBe(403);
    expect(
      (await session({ type: "hello", token: server.token }, { Origin: SITE })).messages[0],
    ).toEqual({ type: "welcome" });
    expect(
      (await session({ type: "hello", token: server.token }, { Origin: "http://127.0.0.1:5173" }))
        .messages[0],
    ).toEqual({ type: "welcome" });
  });

  it("pairs with the one-time code, which then stops working", async () => {
    const [code] = codes;
    const paired = await session({ type: "pair", code }, { Origin: SITE });
    const welcome = paired.messages[0] as { type: string; token: string };
    expect(welcome.type).toBe("welcome");
    expect(welcome.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(codes).toHaveLength(2);
    // The terminal can say which site paired.
    expect(pairedFrom).toEqual([SITE]);
    expect((await session({ type: "pair", code }, { Origin: SITE })).closeCode).toBe(
      CLOSE_CODES.unauthorized,
    );
    // The session token from pairing reconnects.
    expect(
      (await session({ type: "hello", token: welcome.token }, { Origin: SITE })).messages[0],
    ).toEqual({
      type: "welcome",
    });
  });

  it("pauses pairing after too many wrong codes, without printing new codes", async () => {
    for (let attempt = 0; attempt < MAX_PAIRING_ATTEMPTS; attempt += 1) {
      await session({ type: "pair", code: "WRONGGGG" });
    }
    expect(codes).toHaveLength(1);
    expect(pauses).toEqual([PAIRING_LOCKOUT_MS]);
    // The right code is refused while pairing is paused.
    expect((await session({ type: "pair", code: codes[0] })).closeCode).toBe(
      CLOSE_CODES.unauthorized,
    );
    // After the pause, it works.
    clock += PAIRING_LOCKOUT_MS;
    expect((await session({ type: "pair", code: codes[0] })).messages[0]).toMatchObject({
      type: "welcome",
    });
  });

  it("doubles the pause each time", async () => {
    for (let round = 0; round < 2; round += 1) {
      for (let attempt = 0; attempt < MAX_PAIRING_ATTEMPTS; attempt += 1) {
        await session({ type: "pair", code: "WRONGGGG" });
      }
      clock += PAIRING_LOCKOUT_MS * 2 ** round;
    }
    expect(pauses).toEqual([PAIRING_LOCKOUT_MS, PAIRING_LOCKOUT_MS * 2]);
  });

  it("caps connections that have not authenticated", async () => {
    const idle: WebSocket[] = [];
    for (let index = 0; index < MAX_PENDING_CONNECTIONS; index += 1) {
      const ws = new WebSocket(`ws://${LIVE_HOST}:${server.port}`);
      await new Promise((resolve) => ws.once("open", resolve));
      idle.push(ws);
    }
    const extra = await session({ type: "hello", token: server.token });
    expect(extra.closeCode).toBe(CLOSE_CODES.tooMany);
    for (const ws of idle) {
      ws.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await session({ type: "hello", token: server.token })).messages[0]).toEqual({
      type: "welcome",
    });
  });

  it("passes answers and cancels from an authenticated client only", async () => {
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://${LIVE_HOST}:${server.port}`);
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "hello", token: server.token }));
        ws.send(JSON.stringify({ type: "answer", question: "claim-1", choice: "yes" }));
        ws.send(JSON.stringify({ type: "cancel" }));
        setTimeout(() => {
          ws.close();
          resolve();
        }, 100);
      });
    });
    expect(received).toEqual([
      { type: "answer", question: "claim-1", choice: "yes" },
      { type: "cancel" },
    ]);
  });

  it("answers the Private Network Access preflight for allowed origins only", async () => {
    const preflight = (origin: string) =>
      new Promise<{ status: number; headers: Record<string, unknown> }>((resolve) => {
        const req = request(
          {
            host: LIVE_HOST,
            port: server.port,
            method: "OPTIONS",
            headers: { Origin: origin, "Access-Control-Request-Private-Network": "true" },
          },
          (response) => {
            response.resume();
            resolve({ status: response.statusCode ?? 0, headers: response.headers });
          },
        );
        req.end();
      });
    const allowed = await preflight(SITE);
    expect(allowed.status).toBe(204);
    expect(allowed.headers["access-control-allow-private-network"]).toBe("true");
    expect(allowed.headers["access-control-allow-origin"]).toBe(SITE);
    const refused = await preflight("https://evil.example");
    expect(refused.status).toBe(403);
    expect(refused.headers["access-control-allow-private-network"]).toBeUndefined();
  });
});
