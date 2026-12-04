// The Worker's front door: it routes `/v1/projects/<project>` WebSocket
// upgrades to that project's Durable Object, and answers nothing else. It
// never lists projects.

import { encodeMessage, projectFromPath } from "@commons/core/sync";
import { askRegistry } from "./registry.js";

/** The header the Worker uses to tell a Durable Object which project it serves. */
export const PROJECT_HEADER = "x-commons-project";

/** The header Cloudflare sets to the client's IP address. */
export const CLIENT_IP_HEADER = "CF-Connecting-IP";
/** Clients without the header share one limit: fail closed, never unlimited. */
const UNKNOWN_IP = "unknown";
/** WebSocket close code 1013, "try again later". */
const CLOSE_TRY_AGAIN = 1013;

/**
 * Refusals this Worker instance remembers, by IP address, with the time to
 * wait. A client that keeps retrying is refused here without asking the
 * registry, so a flood costs no Durable Object requests. "*" holds a refusal
 * for everyone, when a daily budget is spent.
 */
const refusedUntil = new Map<string, number>();
const EVERYONE = "*";
/** Refusals remembered per Worker instance, at most. */
const MAX_REMEMBERED = 10_000;
/** A refusal longer than this is a daily budget, which holds for everyone. */
const GLOBAL_REFUSAL_MS = 5 * 60_000;

export interface RelayEnv {
  readonly RELAY: DurableObjectNamespace;
  readonly REGISTRY: DurableObjectNamespace;
  readonly [variable: string]: unknown;
}

/**
 * Accepts the upgrade only to say why the relay refuses, with when to try
 * again, so the app can show it: a browser cannot read the HTTP status of a
 * refused WebSocket upgrade.
 */
function refuse(retryAfterMs: number): Response {
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  server.accept();
  server.send(
    encodeMessage({
      type: "reject",
      eventId: null,
      reason: "relay busy",
      retryAfterMs: Math.max(0, Math.ceil(retryAfterMs)),
    }),
  );
  server.close(CLOSE_TRY_AGAIN, "relay busy");
  return new Response(null, { status: 101, webSocket: client });
}

export async function handleRequest(request: Request, env: RelayEnv): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/" && request.headers.get("Upgrade") === null) {
    return new Response("Commons relay\n", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  const project = projectFromPath(url.pathname);
  if (project === undefined) {
    return new Response("Not found\n", { status: 404 });
  }
  if (request.headers.get("Upgrade") !== "websocket") {
    return new Response("Expected a WebSocket upgrade\n", { status: 426 });
  }
  // Each new connection counts against its IP address's per-minute limit
  // and the relay's daily budget, before any project object is woken.
  const ip = request.headers.get(CLIENT_IP_HEADER) ?? UNKNOWN_IP;
  const now = Date.now();
  const waitUntil = Math.max(refusedUntil.get(ip) ?? 0, refusedUntil.get(EVERYONE) ?? 0);
  if (waitUntil > now) {
    return refuse(waitUntil - now);
  }
  const admitted = await askRegistry(env.REGISTRY, "connect", { ip });
  if (!admitted.ok) {
    if (refusedUntil.size >= MAX_REMEMBERED) {
      refusedUntil.clear();
    }
    const key = admitted.retryAfterMs > GLOBAL_REFUSAL_MS ? EVERYONE : ip;
    refusedUntil.set(key, now + admitted.retryAfterMs);
    return refuse(admitted.retryAfterMs);
  }
  const headers = new Headers(request.headers);
  headers.set(PROJECT_HEADER, project);
  const stub = env.RELAY.get(env.RELAY.idFromName(project));
  return stub.fetch(new Request(request.url, { headers }));
}
