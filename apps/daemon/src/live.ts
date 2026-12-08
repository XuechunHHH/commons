// The live view link to the web app: a WebSocket on 127.0.0.1 with a random
// port. Nothing else can bind it; there is no option for another address.
//
// Who may connect:
// - Every request's Host must be 127.0.0.1:<port>, so a DNS rebinding page
//   cannot reach it under another name.
// - A browser's Origin must be the Commons site or http://127.0.0.1. A client
//   that sends no Origin is not a browser, and still needs a token.
// - The first message must authenticate within 5 seconds: either the token
//   from ~/.commons/live.json (mode 0600), for local tools, or the one-time
//   pairing code shown in the terminal, for the web app. A good pairing code
//   returns a session token the web app can reconnect with. Five wrong codes
//   replace the code.
// - Preflights get `Access-Control-Allow-Private-Network: true` for the
//   allowed origins only (Private Network Access).

import { randomInt } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  LIVE_AUTH_TIMEOUT_MS,
  LIVE_CLOSE_CODES,
  LIVE_HOST,
  MAX_PAIRING_ATTEMPTS,
  PAIRING_ALPHABET,
  PAIRING_LENGTH,
} from "@commons/core";
import { type WebSocket, WebSocketServer } from "ws";
import { type CommonsHome, readJsonFile, writePrivateJson } from "./home.js";
import { isRunning } from "./processes.js";
import { randomToken, sameSecret } from "./tokens.js";

export { LIVE_HOST } from "@commons/core";

/** The environment variable that names the Commons site's origins, comma-separated. */
export const WEB_ORIGIN_ENV = "COMMONS_WEB_ORIGIN";

/** How long a new connection has to authenticate. */
export const AUTH_TIMEOUT_MS = LIVE_AUTH_TIMEOUT_MS;

export { MAX_PAIRING_ATTEMPTS } from "@commons/core";

/** How long pairing pauses the first time; each later pause is twice as long. */
export const PAIRING_LOCKOUT_MS = 30_000;

/** The longest pairing pause. */
export const MAX_PAIRING_LOCKOUT_MS = 60 * 60 * 1000;

/** Connections allowed at once that have not authenticated yet. */
export const MAX_PENDING_CONNECTIONS = 8;

/** WebSocket close codes the server uses. */
export const CLOSE_CODES = LIVE_CLOSE_CODES;

/** The longest message a client may send. */
const MAX_CLIENT_MESSAGE_BYTES = 16 * 1024;

/** A message from the web app. */
export type LiveClientMessage =
  | { type: "hello"; token: string }
  | { type: "pair"; code: string }
  | { type: "answer"; question: string; choice: string }
  | { type: "cancel" };

export type LiveServerOptions = {
  home: CommonsHome;
  /** Allowed browser origins besides http://127.0.0.1 on any port. */
  webOrigins?: readonly string[];
  /** Called with each new pairing code and the port, to show them in the terminal. */
  onPairingCode: (code: string, port: number) => void;
  /** Called when a pairing code is used, with the page's Origin (undefined for a local tool). */
  onPaired?: (origin: string | undefined) => void;
  /** Called once when wrong pairing codes pause pairing, with the pause in milliseconds. */
  onPairingPaused?: (ms: number) => void;
  /** The clock, for tests. */
  now?: () => number;
  /** Messages a paired client sends after authenticating. */
  onMessage?: (message: LiveClientMessage) => void;
  /** The first messages a newly authenticated client gets, such as the view so far. */
  snapshot?: () => unknown[];
};

/** The origins allowed by default and by COMMONS_WEB_ORIGIN. */
export function webOriginsFromEnvironment(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env[WEB_ORIGIN_ENV] ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin !== "");
}

export class LiveServer {
  readonly port: number;
  readonly #token: string;
  readonly #sessionTokens = new Set<string>();
  readonly #http: Server;
  readonly #wss: WebSocketServer;
  readonly #clients = new Set<WebSocket>();
  readonly #options: LiveServerOptions;
  #pairingCode = "";
  #pairingAttempts = 0;
  #pairingPausedUntil = 0;
  #lockouts = 0;
  #pending = 0;

  private constructor(
    port: number,
    token: string,
    http: Server,
    wss: WebSocketServer,
    options: LiveServerOptions,
  ) {
    this.port = port;
    this.#token = token;
    this.#http = http;
    this.#wss = wss;
    this.#options = options;
  }

  /** Starts the server on 127.0.0.1 and a random port, and writes live.json. */
  static async start(options: LiveServerOptions): Promise<LiveServer> {
    const token = randomToken();
    const http = createServer();
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_MESSAGE_BYTES });
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(0, LIVE_HOST, () => {
        http.off("error", reject);
        resolve();
      });
    });
    const port = (http.address() as AddressInfo).port;
    const server = new LiveServer(port, token, http, wss, options);
    http.on("request", (request, response) => server.#onRequest(request, response));
    http.on("upgrade", (request, socket, head) => {
      if (!server.#allowed(request)) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) =>
        server.#onConnection(ws, request.headers.origin),
      );
    });
    server.#newPairingCode();
    await server.#writeLiveFile();
    return server;
  }

  /** The token in live.json. */
  get token(): string {
    return this.#token;
  }

  /** How many authenticated clients are connected. */
  get clientCount(): number {
    return this.#clients.size;
  }

  /** Sends a message to every authenticated client. */
  broadcast(message: unknown): void {
    const text = JSON.stringify(message);
    for (const client of this.#clients) {
      client.send(text);
    }
  }

  /** Stops the server and removes this process from live.json. */
  async close(): Promise<void> {
    for (const client of this.#clients) {
      client.close();
    }
    this.#wss.close();
    const closed = new Promise<void>((resolve) => this.#http.close(() => resolve()));
    this.#http.closeAllConnections();
    await closed;
    await updateLiveFile(this.#options.home, (sessions) =>
      sessions.filter((session) => session.pid !== process.pid),
    );
  }

  #originAllowed(origin: string | undefined): boolean {
    if (origin === undefined) {
      return true;
    }
    if (/^http:\/\/127\.0\.0\.1(?::\d{1,5})?$/.test(origin)) {
      return true;
    }
    return (this.#options.webOrigins ?? []).includes(origin);
  }

  #allowed(request: IncomingMessage): boolean {
    return (
      request.headers.host === `${LIVE_HOST}:${this.port}` &&
      this.#originAllowed(request.headers.origin)
    );
  }

  // Answers the Private Network Access preflight for allowed origins; refuses everything else.
  #onRequest(request: IncomingMessage, response: ServerResponse): void {
    const origin = request.headers.origin;
    if (request.method === "OPTIONS" && origin !== undefined && this.#allowed(request)) {
      response.writeHead(204, {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET",
        "Access-Control-Allow-Private-Network": "true",
        Vary: "Origin",
      });
      response.end();
      return;
    }
    response.writeHead(request.method === "OPTIONS" ? 403 : 426, { Connection: "close" });
    response.end();
  }

  #onConnection(ws: WebSocket, origin: string | undefined): void {
    // Unauthenticated connections are capped, so a flood cannot crowd out the web app.
    if (this.#pending >= MAX_PENDING_CONNECTIONS) {
      ws.close(CLOSE_CODES.tooMany, "too many connections");
      return;
    }
    this.#pending += 1;
    let authenticated = false;
    let counted = true;
    const uncount = () => {
      if (counted) {
        counted = false;
        this.#pending -= 1;
      }
    };
    const timer = setTimeout(
      () => ws.close(CLOSE_CODES.unauthorized, "unauthorized"),
      AUTH_TIMEOUT_MS,
    );
    ws.on("close", () => {
      clearTimeout(timer);
      uncount();
      this.#clients.delete(ws);
    });
    ws.on("error", () => ws.terminate());
    ws.on("message", (data) => {
      const message = parseClientMessage(data.toString());
      if (message === undefined) {
        ws.close(CLOSE_CODES.badMessage, "bad message");
        return;
      }
      if (authenticated) {
        if (message.type === "answer" || message.type === "cancel") {
          this.#options.onMessage?.(message);
        }
        return;
      }
      let sessionToken: string | undefined;
      if (message.type === "hello") {
        authenticated =
          sameSecret(message.token, this.#token) ||
          [...this.#sessionTokens].some((known) => sameSecret(message.token, known));
      } else if (message.type === "pair") {
        authenticated = this.#tryPairingCode(message.code);
        if (authenticated) {
          sessionToken = randomToken();
          this.#sessionTokens.add(sessionToken);
          this.#options.onPaired?.(origin);
        }
      }
      if (!authenticated) {
        ws.close(CLOSE_CODES.unauthorized, "unauthorized");
        return;
      }
      clearTimeout(timer);
      uncount();
      this.#clients.add(ws);
      ws.send(
        JSON.stringify({
          type: "welcome",
          ...(sessionToken === undefined ? {} : { token: sessionToken }),
        }),
      );
      for (const item of this.#options.snapshot?.() ?? []) {
        ws.send(JSON.stringify(item));
      }
    });
  }

  // After MAX_PAIRING_ATTEMPTS wrong codes, pairing pauses, for twice as long
  // each time. The code stays the same, so wrong guesses never print a new one.
  #tryPairingCode(code: string): boolean {
    const now = (this.#options.now ?? Date.now)();
    if (now < this.#pairingPausedUntil) {
      return false;
    }
    if (sameSecret(code.toUpperCase(), this.#pairingCode)) {
      this.#lockouts = 0;
      this.#newPairingCode();
      return true;
    }
    this.#pairingAttempts += 1;
    if (this.#pairingAttempts >= MAX_PAIRING_ATTEMPTS) {
      const pause = Math.min(PAIRING_LOCKOUT_MS * 2 ** this.#lockouts, MAX_PAIRING_LOCKOUT_MS);
      this.#lockouts += 1;
      this.#pairingAttempts = 0;
      this.#pairingPausedUntil = now + pause;
      this.#options.onPairingPaused?.(pause);
    }
    return false;
  }

  #newPairingCode(): void {
    let code = "";
    for (let index = 0; index < PAIRING_LENGTH; index += 1) {
      code += PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)];
    }
    this.#pairingCode = code;
    this.#pairingAttempts = 0;
    this.#options.onPairingCode(code, this.port);
  }

  async #writeLiveFile(): Promise<void> {
    const entry = { pid: process.pid, host: LIVE_HOST, port: this.port, token: this.#token };
    await updateLiveFile(this.#options.home, (sessions) => [
      ...sessions.filter((session) => session.pid !== process.pid && isRunning(session.pid)),
      entry,
    ]);
  }
}

type LiveFileEntry = { pid: number; host: string; port: number; token: string };

// live.json lists the live view of each running `commons run`, one per process.
async function updateLiveFile(
  home: CommonsHome,
  change: (sessions: LiveFileEntry[]) => LiveFileEntry[],
): Promise<void> {
  await home.ensure();
  const value = (await readJsonFile(home.liveFile)) as { sessions?: LiveFileEntry[] } | undefined;
  const sessions = Array.isArray(value?.sessions) ? value.sessions : [];
  await writePrivateJson(home.liveFile, { sessions: change(sessions) });
}

function parseClientMessage(text: string): LiveClientMessage | undefined {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== "object") {
    return undefined;
  }
  switch (value.type) {
    case "hello":
      return typeof value.token === "string" ? { type: "hello", token: value.token } : undefined;
    case "pair":
      return typeof value.code === "string" ? { type: "pair", code: value.code } : undefined;
    case "answer":
      return typeof value.question === "string" && typeof value.choice === "string"
        ? { type: "answer", question: value.question, choice: value.choice }
        : undefined;
    case "cancel":
      return { type: "cancel" };
    default:
      return undefined;
  }
}
