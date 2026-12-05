// The relay as a Node.js server: HTTP with a WebSocket upgrade on
// `/v1/projects/<project>`, one `RelayProject` per project in memory while it
// has connections, and storage in a local folder or in memory.
//
// It binds 127.0.0.1 unless the caller passes another host. It never lists
// projects, never logs envelope contents, and expires projects idle for 30
// days.

import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { MAX_MESSAGE_LENGTH, projectFromPath } from "@commons/core/sync";
import {
  CLOSE_CODES,
  DEFAULT_LIMITS,
  MemoryProjectStorage,
  type ProjectStorage,
  type RelayLimits,
  RelayProject,
  type Session,
} from "@commons/relay-core";
import { type WebSocket, WebSocketServer } from "ws";
import { FolderProjectStorage, storedProjects } from "./folder-storage.js";

/** The default listen address. Anything else needs an explicit `host`. */
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8787;
/** Hosts that only this machine can reach. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "localhost"]);
/** How often the relay looks for idle projects to delete, in ms. */
export const EXPIRY_SWEEP_MS = 60 * 60 * 1000;
/** How often each connection is pinged, in ms. One that misses a pong is closed. */
export const PING_EVERY_MS = 30_000;
/** Projects one relay holds, so first manifests cannot fill its disk without bound. */
export const DEFAULT_MAX_PROJECTS = 10_000;
/** Messages a connection may send before its session exists. */
export const MAX_EARLY_MESSAGES = 8;
/** Open connections across all projects. */
export const DEFAULT_MAX_CONNECTIONS = 2_048;

export interface RelayServerOptions {
  /** 127.0.0.1 by default. */
  readonly host?: string;
  /** 8787 by default; 0 picks a free port. */
  readonly port?: number;
  /** The folder to store projects in. In memory when omitted. */
  readonly dataDir?: string;
  readonly limits?: Partial<RelayLimits>;
  readonly maxProjects?: number;
  readonly maxConnections?: number;
  readonly now?: () => number;
}

export interface RunningRelay {
  readonly host: string;
  readonly port: number;
  /** `ws://host:port`, the base URL a sync client takes. */
  readonly url: string;
  readonly server: Server;
  /** The loaded project, for tests. Undefined when it has no connections. */
  project(id: string): Promise<RelayProject | undefined>;
  /** Deletes the projects idle for longer than the expiry. Returns how many. */
  sweep(): Promise<number>;
  close(): Promise<void>;
}

/** Whether `host` is reachable from this machine only. */
export function isLoopback(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

interface LoadedProject {
  readonly relay: Promise<RelayProject>;
  refs: number;
}

export async function startRelay(options: RelayServerOptions = {}): Promise<RunningRelay> {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const maxProjects = options.maxProjects ?? DEFAULT_MAX_PROJECTS;
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const now = options.now ?? Date.now;
  const memory = new Map<string, MemoryProjectStorage>();
  const loaded = new Map<string, LoadedProject>();
  let projectCount =
    options.dataDir === undefined ? 0 : (await storedProjects(options.dataDir)).length;

  const storageFor = (project: string): ProjectStorage => {
    if (options.dataDir !== undefined) {
      return new FolderProjectStorage(options.dataDir, project);
    }
    let storage = memory.get(project);
    if (storage === undefined) {
      storage = new MemoryProjectStorage();
      memory.set(project, storage);
    }
    return storage;
  };

  /** Takes a reference on a project, opening it if needed. */
  const acquire = (project: string): LoadedProject => {
    let entry = loaded.get(project);
    if (entry === undefined) {
      const relay = RelayProject.open(project, storageFor(project), {
        ...(options.limits === undefined ? {} : { limits: options.limits }),
        now,
        reserveProject: () => {
          if (projectCount >= maxProjects) {
            return false;
          }
          projectCount += 1;
          return true;
        },
        releaseProject: () => {
          projectCount = Math.max(0, projectCount - 1);
        },
      });
      entry = { relay, refs: 0 };
      loaded.set(project, entry);
      relay.catch(() => loaded.delete(project));
    }
    entry.refs += 1;
    return entry;
  };

  const release = (project: string, entry: LoadedProject): void => {
    entry.refs -= 1;
    if (entry.refs <= 0 && loaded.get(project) === entry) {
      loaded.delete(project);
      if (options.dataDir === undefined) {
        // An in-memory project nobody created is dropped with its last connection.
        void entry.relay.then((relay) => {
          if (relay.manifestVersion === 0 && !loaded.has(project)) {
            memory.delete(project);
          }
        });
      }
    }
  };

  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_LENGTH,
    perMessageDeflate: false,
  });
  const alive = new WeakMap<WebSocket, boolean>();

  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end("Commons relay\n");
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found\n");
  });

  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(request.url ?? "/", "http://relay.invalid").pathname;
    const project = projectFromPath(path);
    if (project === undefined || sockets.clients.size >= maxConnections) {
      socket.end(
        project === undefined
          ? "HTTP/1.1 404 Not Found\r\n\r\n"
          : "HTTP/1.1 503 Service Unavailable\r\n\r\n",
      );
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      void accept(ws, project);
    });
  });

  const accept = async (ws: WebSocket, project: string): Promise<void> => {
    const entry = acquire(project);
    let released = false;
    const done = () => {
      if (!released) {
        released = true;
        release(project, entry);
      }
    };
    let relay: RelayProject;
    try {
      relay = await entry.relay;
    } catch {
      ws.close(CLOSE_CODES.error, "relay error");
      done();
      return;
    }
    // Messages that arrive before the session exists wait for it, up to a
    // few: a client that sends more before the challenge is closed.
    const early: string[] = [];
    let earlyLength = 0;
    let session: Session | undefined;
    let helloTimer: ReturnType<typeof setTimeout> | undefined;
    ws.on("message", (data, isBinary) => {
      const text = isBinary ? "" : data.toString();
      if (session === undefined) {
        earlyLength += text.length;
        if (early.length >= MAX_EARLY_MESSAGES || earlyLength > MAX_MESSAGE_LENGTH) {
          early.length = 0;
          ws.close(CLOSE_CODES.policy, "too many messages before the challenge");
          return;
        }
        early.push(text);
      } else {
        void relay.message(session, text);
      }
    });
    ws.on("pong", () => alive.set(ws, true));
    ws.on("close", () => {
      if (session !== undefined) {
        relay.disconnect(session);
      }
      clearTimeout(helloTimer);
      done();
    });
    ws.on("error", () => ws.terminate());
    alive.set(ws, true);
    session = await relay.connect({
      send: (text) => ws.send(text),
      close: (code, reason) => ws.close(code, reason),
    });
    helloTimer = setTimeout(() => {
      if (session !== undefined) {
        relay.closeUnjoined(session);
      }
    }, relay.limits.helloTimeoutMs);
    if (session === undefined) {
      early.length = 0;
      return;
    }
    for (const text of early.splice(0)) {
      void relay.message(session, text);
    }
  };

  const pinger = setInterval(() => {
    for (const ws of sockets.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, PING_EVERY_MS);
  pinger.unref();

  const sweep = async (): Promise<number> => {
    const ids =
      options.dataDir === undefined ? [...memory.keys()] : await storedProjects(options.dataDir);
    let expired = 0;
    const idleExpiryMs = options.limits?.idleExpiryMs ?? DEFAULT_LIMITS.idleExpiryMs;
    for (const id of ids) {
      // A project still active by its activity file is skipped without being opened.
      if (options.dataDir !== undefined && !loaded.has(id)) {
        const at = await FolderProjectStorage.lastActive(options.dataDir, id);
        if (at !== undefined && now() - at < idleExpiryMs) {
          continue;
        }
      }
      const entry = acquire(id);
      try {
        const relay = await entry.relay;
        if (relay.isExpired(now())) {
          await relay.expire();
          memory.delete(id);
          expired += 1;
        }
      } catch {
        // A project whose storage does not verify is left for the operator.
      } finally {
        release(id, entry);
      }
    }
    return expired;
  };
  const sweeper = setInterval(() => void sweep(), EXPIRY_SWEEP_MS);
  sweeper.unref();

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  void sweep();
  const address = server.address() as AddressInfo;
  const urlHost = address.family === "IPv6" ? `[${address.address}]` : address.address;

  return {
    host: address.address,
    port: address.port,
    url: `ws://${urlHost}:${address.port}`,
    server,
    async project(id) {
      const entry = loaded.get(id);
      return entry === undefined ? undefined : entry.relay;
    },
    sweep,
    close: async () => {
      clearInterval(pinger);
      clearInterval(sweeper);
      for (const ws of sockets.clients) {
        ws.terminate();
      }
      sockets.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
