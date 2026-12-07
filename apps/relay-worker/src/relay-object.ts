// The Durable Object that runs one project's relay. It uses the WebSocket
// Hibernation API: Cloudflare keeps the connections open while the object
// sleeps, so an idle project costs no duration. On waking, the object
// rebuilds each connection's session from the small state attached to it.
//
// Rate-limit counters live in memory and start full after a wake. A
// connection that has not sent a valid hello within the limit is closed on
// its next message, on the next wake, or when a newer connection needs its
// place: silent connections have their own small limit, oldest out first.

import {
  CLOSE_CODES,
  DEFAULT_LIMITS,
  RelayProject,
  type Session,
  type SessionState,
} from "@commons/relay-core";
import { WorkerBudget } from "./budget.js";
import { projectLimits, type RelayWorkerConfig, readConfig } from "./config.js";
import { askRegistry } from "./registry.js";
import { PROJECT_HEADER, type RelayEnv } from "./routes.js";
import { releaseSodium } from "./sodium-shim.js";
import { DurableProjectStorage } from "./storage.js";

/** A connection's attachment: its project, session state, and when it opened. */
interface Attachment {
  readonly project: string;
  readonly state: SessionState;
  readonly openedAt: number;
}

export class RelayProjectObject implements DurableObject {
  readonly #ctx: DurableObjectState;
  readonly #storage: DurableProjectStorage;
  readonly #sessions = new WeakMap<WebSocket, Session>();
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
    this.#relay ??= this.#ctx.blockConcurrencyWhile(async () => {
      await this.#budget.start();
      const registry = this.#env.REGISTRY;
      const relay = await RelayProject.open(project, this.#storage, {
        limits: projectLimits(this.#config),
        budget: this.#budget,
        reserveProject: async () => (await askRegistry(registry, "reserve")).ok,
        releaseProject: async () => {
          await askRegistry(registry, "release");
        },
      });
      for (const ws of this.#ctx.getWebSockets()) {
        const attachment = ws.deserializeAttachment() as Attachment | null;
        if (attachment !== null) {
          const transport = transportFor(ws, project, attachment.openedAt);
          const session = relay.restore(transport, attachment.state, attachment.openedAt);
          if (session !== undefined) {
            this.#sessions.set(ws, session);
          }
        }
      }
      return relay;
    });
    return this.#relay;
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
    const session = await relay.connect(transportFor(server, project, Date.now()));
    if (session !== undefined) {
      this.#sessions.set(server, session);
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
    // If anything below throws, including opening the project, a fallback
    // wake an hour from now keeps expiry and cleanup from being lost once
    // the runtime stops retrying this alarm.
    let next = Date.now() + DEFAULT_LIMITS.touchEveryMs;
    try {
      const relay = await this.#open(project);
      if (relay.isExpired(Date.now())) {
        await relay.expire();
        this.#relay = undefined;
        return;
      }
      next = relay.nextWakeAt(Date.now());
      // An invite expired, or the project went idle: delete closed bundles.
      await relay.cleanup();
      next = relay.nextWakeAt(Date.now());
    } finally {
      if (this.#relay !== undefined || this.#storage.project !== undefined) {
        await this.#ctx.storage.setAlarm(next);
      }
    }
  }
}

function transportFor(ws: WebSocket, project: string, openedAt: number) {
  return {
    send: (text: string) => ws.send(text),
    close: (code: number, reason: string) => ws.close(code, reason),
    save: (state: SessionState) => {
      const attachment: Attachment = { project, state, openedAt };
      ws.serializeAttachment(attachment);
    },
  };
}
