// One coordinating Durable Object for the whole relay: it counts projects,
// limits new connections and connections without a hello per IP address,
// and keeps the daily budgets that
// keep one account inside the free plan. Every project's object and the
// Worker entry ask it; nothing else is stored here.
//
// Counters live in memory and are written to storage at most once a minute,
// so the budget itself costs few row writes. A restart can lose up to a
// minute of counts; the per-IP counts are memory only.

import { DEFAULT_LIMITS } from "@commons/relay-core";
import { msUntilUtcMidnight, type RelayWorkerConfig, readConfig } from "./config.js";

/** The IP address of clients without `CF-Connecting-IP`: they share one limit, never unlimited. */
export const UNKNOWN_IP = "unknown";
/** The registry's one instance name. */
export const REGISTRY_NAME = "relay";
/** How long the per-IP connection window is, in ms. */
const IP_WINDOW_MS = 60_000;
/** The registry forgets IP windows when it holds more than this many. */
const MAX_TRACKED_IPS = 10_000;
/** How often counters are written to storage, at most, in ms. */
const PERSIST_EVERY_MS = 60_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** A registry answer: go ahead, or wait this long. */
export type RegistryAnswer =
  | { readonly ok: true }
  | { readonly ok: false; readonly retryAfterMs: number };

interface Counters {
  day: number;
  connections: number;
  messages: number;
  envelopes: number;
  projects: number;
}

export class RelayRegistry implements DurableObject {
  readonly #ctx: DurableObjectState;
  readonly #config: RelayWorkerConfig;
  readonly #ips = new Map<string, { start: number; count: number }>();
  /**
   * For each IP address, when each connection it opened without a hello yet
   * stops counting: at the hello timeout, or when its project object reports
   * a hello, whichever is first. Oldest first.
   */
  readonly #unjoined = new Map<string, number[]>();
  #counters: Counters | undefined;
  #persistedAt = 0;

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    this.#ctx = ctx;
    this.#config = readConfig(env);
  }

  async #load(now: number): Promise<Counters> {
    if (this.#counters === undefined) {
      const stored = await this.#ctx.storage.get<Counters>("counters");
      this.#counters = stored ?? { day: 0, connections: 0, messages: 0, envelopes: 0, projects: 0 };
    }
    const day = Math.floor(now / DAY_MS);
    if (this.#counters.day !== day) {
      this.#counters = { ...this.#counters, day, connections: 0, messages: 0, envelopes: 0 };
    }
    return this.#counters;
  }

  async #persist(now: number, force = false): Promise<void> {
    if (force || now - this.#persistedAt >= PERSIST_EVERY_MS) {
      this.#persistedAt = now;
      await this.#ctx.storage.put("counters", this.#counters);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const now = Date.now();
    const action = new URL(request.url).pathname.slice(1);
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const counters = await this.#load(now);
    let answer: RegistryAnswer;
    switch (action) {
      case "connect":
        answer = this.#connect(counters, String(body.ip ?? UNKNOWN_IP), now);
        await this.#persist(now);
        break;
      case "joined":
        this.#joined(String(body.ip ?? UNKNOWN_IP), now);
        answer = { ok: true };
        break;
      case "reserve":
        answer =
          counters.projects < this.#config.maxProjects
            ? { ok: true }
            : { ok: false, retryAfterMs: DAY_MS };
        if (answer.ok) {
          counters.projects += 1;
          await this.#persist(now, true);
        }
        break;
      case "release":
        counters.projects = Math.max(0, counters.projects - 1);
        await this.#persist(now, true);
        answer = { ok: true };
        break;
      case "spend":
        answer = this.#spend(
          counters,
          Number(body.messages) || 0,
          Number(body.envelopes) || 0,
          now,
        );
        await this.#persist(now);
        break;
      default:
        return new Response("Not found\n", { status: 404 });
    }
    return Response.json(answer);
  }

  #connect(counters: Counters, ip: string, now: number): RegistryAnswer {
    if (counters.connections >= this.#config.dailyConnections) {
      return { ok: false, retryAfterMs: msUntilUtcMidnight(now) };
    }
    if (this.#ips.size > MAX_TRACKED_IPS) {
      for (const [key, window] of this.#ips) {
        if (now - window.start >= IP_WINDOW_MS) {
          this.#ips.delete(key);
        }
      }
    }
    if (this.#unjoined.size > MAX_TRACKED_IPS) {
      for (const [key, until] of this.#unjoined) {
        if (until.every((end) => end <= now)) {
          this.#unjoined.delete(key);
        }
      }
    }
    const unjoined = this.#liveUnjoined(ip, now);
    const [oldest] = unjoined;
    if (oldest !== undefined && unjoined.length >= this.#config.unjoinedConnectionsPerIp) {
      return { ok: false, retryAfterMs: oldest - now };
    }
    let window = this.#ips.get(ip);
    if (window === undefined || now - window.start >= IP_WINDOW_MS) {
      window = { start: now, count: 0 };
      this.#ips.set(ip, window);
    }
    if (window.count >= this.#config.connectionsPerMinutePerIp) {
      return { ok: false, retryAfterMs: IP_WINDOW_MS - (now - window.start) };
    }
    window.count += 1;
    counters.connections += 1;
    unjoined.push(now + DEFAULT_LIMITS.helloTimeoutMs);
    this.#unjoined.set(ip, unjoined);
    return { ok: true };
  }

  /** This IP address's connections without a hello that still count. */
  #liveUnjoined(ip: string, now: number): number[] {
    const live = (this.#unjoined.get(ip) ?? []).filter((end) => end > now);
    if (live.length === 0) {
      this.#unjoined.delete(ip);
    }
    return live;
  }

  /** A connection from this IP address sent its hello: one fewer counts. */
  #joined(ip: string, now: number): void {
    const live = this.#liveUnjoined(ip, now);
    live.shift();
    if (live.length > 0) {
      this.#unjoined.set(ip, live);
    } else {
      this.#unjoined.delete(ip);
    }
  }

  /** Grants a chunk of the daily message and envelope budgets, or says when they reset. */
  #spend(counters: Counters, messages: number, envelopes: number, now: number): RegistryAnswer {
    if (
      counters.messages + messages > this.#config.dailyMessages ||
      counters.envelopes + envelopes > this.#config.dailyEnvelopes
    ) {
      return { ok: false, retryAfterMs: msUntilUtcMidnight(now) };
    }
    counters.messages += messages;
    counters.envelopes += envelopes;
    return { ok: true };
  }
}

/** Asks the registry. A registry that does not answer counts as a refusal: fail closed. */
export async function askRegistry(
  namespace: DurableObjectNamespace,
  action: "connect" | "joined" | "reserve" | "release" | "spend",
  body: Record<string, unknown> = {},
): Promise<RegistryAnswer> {
  try {
    const stub = namespace.get(namespace.idFromName(REGISTRY_NAME));
    const response = await stub.fetch(`https://registry/${action}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      return { ok: false, retryAfterMs: IP_WINDOW_MS };
    }
    return (await response.json()) as RegistryAnswer;
  } catch {
    return { ok: false, retryAfterMs: IP_WINDOW_MS };
  }
}
