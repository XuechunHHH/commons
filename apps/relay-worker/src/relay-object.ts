// The Durable Object that runs one project's relay. It uses the WebSocket
// Hibernation API: Cloudflare keeps the connections open while the object
// sleeps, so an idle project costs no duration. On waking, the object
// rebuilds each connection's session from the small state attached to it.
//
// Rate-limit counters live in memory and start full after a wake. A
// connection that has not sent a valid hello within the limit is closed on
// its next message, on the next wake, or when a newer connection needs its
// place: silent connections have their own small limit, oldest out first.

import { CLOSE_CODES, RelayProject, type Session, type SessionState } from "@commons/relay-core";
import { WorkerBudget } from "./budget.js";
import { projectLimits, type RelayWorkerConfig, readConfig } from "./config.js";
import { askRegistry, UNKNOWN_IP } from "./registry.js";
import { CLIENT_IP_HEADER, PROJECT_HEADER, type RelayEnv } from "./routes.js";
import { releaseSodium } from "./sodium-shim.js";
import { DurableProjectStorage } from "./storage.js";
import { runWake } from "./wake.js";

/** A connection's attachment: its project, session state, its IP address, and when it opened. */
interface Attachment {
  readonly project: string;
  /** Missing on connections attached before this field existed. */
  readonly ip?: string;
  readonly state: SessionState;
  readonly openedAt: number;
}

export class RelayProjectObject implements DurableObject {
  readonly #ctx: DurableObjectState;
  readonly #storage: DurableProjectStorage;
  readonly #sessions = new WeakMap<WebSocket, Session>();
  /** Each connection's IP address, for the registry's count of connections without a hello. */
  readonly #ips = new WeakMap<Session, string>();
  readonly #env: RelayEnv;
  readonly #config: RelayWorkerConfig;
  readonly #budget: WorkerBudget;
  #relay: Promise<RelayProject> | undefined;

  constructor(ctx: DurableObjectState, env: RelayEnv) {
    this.#ctx = ctx;
    this.#env = env;
    this.#config = readConfig(env);
    this.#budget = new WorkerBudget(env.REGISTRY);
    this.#storage = new DurableProjectStorage(ctx.storage);
  }

  /** Opens the project once per wake, and restores the sessions of sockets kept while asleep. */
  #open(project: string): Promise<RelayProject> {
    releaseSodium();
    if (this.#relay !== undefined) {
      return this.#relay;
    }
    const opening = this.#ctx.blockConcurrencyWhile(async () => {
      await this.#budget.start();
      const registry = this.#env.REGISTRY;
      const relay = await RelayProject.open(project, this.#storage, {
        limits: projectLimits(this.#config),
        budget: this.#budget,
        reserveProject: async () => (await askRegistry(registry, "reserve")).ok,
        releaseProject: async () => {
          await askRegistry(registry, "release");
        },
        // Before the relay answers the hello, so the registry has freed the
        // place by the time the device knows it joined.
        onJoin: async (session) => {
          await askRegistry(registry, "joined", { ip: this.#ips.get(session) ?? UNKNOWN_IP });
        },
      });
      for (const ws of this.#ctx.getWebSockets()) {
        const attachment = ws.deserializeAttachment() as Attachment | null;
        if (attachment !== null) {
          const transport = transportFor(
            ws,
            project,
            attachment.ip ?? UNKNOWN_IP,
            attachment.openedAt,
          );
          const session = relay.restore(transport, attachment.state, attachment.openedAt);
          if (session !== undefined) {
            this.#sessions.set(ws, session);
            this.#ips.set(session, attachment.ip ?? UNKNOWN_IP);
          }
        }
      }
      return relay;
    });
    // A failed open is not kept: the next request or wake tries again.
    this.#relay = opening;
    opening.catch(() => {
      if (this.#relay === opening) {
        this.#relay = undefined;
      }
    });
    return opening;
  }

  async fetch(request: Request): Promise<Response> {
    const project = request.headers.get(PROJECT_HEADER);
    if (project === null || request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket upgrade\n", { status: 426 });
    }
    const stored = this.#storage.project;
    if (stored !== undefined && stored !== project) {
      return new Response("Not found\n", { status: 404 });
    }
    const relay = await this.#open(project);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.#ctx.acceptWebSocket(server);
    const ip = request.headers.get(CLIENT_IP_HEADER) ?? UNKNOWN_IP;
    const session = await relay.connect(transportFor(server, project, ip, Date.now()));
    if (session !== undefined) {
      this.#sessions.set(server, session);
      this.#ips.set(session, ip);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as Attachment | null;
    if (attachment === null) {
      ws.close(CLOSE_CODES.error, "relay error");
      return;
    }
    const relay = await this.#open(attachment.project);
    const session = this.#sessions.get(ws);
    if (session === undefined) {
      ws.close(CLOSE_CODES.error, "relay error");
      return;
    }
    if (!session.joined && Date.now() - attachment.openedAt > relay.limits.helloTimeoutMs) {
      relay.closeUnjoined(session);
      return;
    }
    await relay.message(session, typeof message === "string" ? message : "");
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.#forget(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.#forget(ws);
  }

  async #forget(ws: WebSocket): Promise<void> {
    const session = this.#sessions.get(ws);
    if (session !== undefined && this.#relay !== undefined) {
      (await this.#relay).disconnect(session);
    }
    this.#sessions.delete(ws);
  }

  /** The expiry alarm: deletes the project if it has been idle for 30 days. */
  async alarm(): Promise<void> {
    const project = this.#storage.project;
    if (project === undefined) {
      return;
    }
    const result = await runWake(
      () => this.#open(project),
      (at) => this.#ctx.storage.setAlarm(at),
    );
    if (result === "expired") {
      this.#relay = undefined;
    }
  }
}

function transportFor(ws: WebSocket, project: string, ip: string, openedAt: number) {
  return {
    send: (text: string) => ws.send(text),
    close: (code: number, reason: string) => ws.close(code, reason),
    save: (state: SessionState) => {
      const attachment: Attachment = { project, ip, state, openedAt };
      ws.serializeAttachment(attachment);
    },
  };
}
