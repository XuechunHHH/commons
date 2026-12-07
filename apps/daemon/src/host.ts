// The process that holds a project's store open, and the local channel other
// Commons processes use to reach it.
//
// Relate 1.5.0 lets only one process open a .rl file. So the first Commons
// process for a project (`commons run`, or a `commons mcp` an agent started)
// opens the store and becomes its host. Every later `commons mcp` for that
// project connects to the host and passes its MCP messages through.
//
// The channel is a Unix domain socket (a named pipe on Windows) in
// ~/.commons/run, so nothing listens on the network. The folder is 0700 and
// the socket 0600. A client must also send the token from the host's 0600
// token file first, because named pipes on Windows do not get Unix modes.

import { chmod, rm } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { Readable, Writable } from "node:stream";
import { AGENT_ID_PATTERN } from "@commons/core";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { type CommonsHome, PRIVATE_FILE_MODE, readJsonFile, writePrivateJson } from "./home.js";
import type { DeviceIdentity } from "./identity.js";
import { createMcpServer } from "./mcp.js";
import type { ProjectMemory } from "./memory.js";
import { type OpenProject, openProject } from "./open-project.js";
import type { ProjectSettings } from "./project.js";
import { type ProjectSync, SyncError, type SyncStatusFile } from "./sync/service.js";
import { randomToken, sameSecret } from "./tokens.js";

/** The longest handshake line the host reads. */
const MAX_HANDSHAKE_BYTES = 1_024;

/** How long either side waits for the other's handshake line. */
const HANDSHAKE_TIMEOUT_MS = 5_000;

/**
 * What a client sends first: the token, and optionally its agent name and
 * origin tag, or `control: true` for the control requests.
 */
type Handshake = { token: string; agent?: string; origin?: string; control?: true };

/** A request on a control connection: one JSON line, answered by one line. */
export type ControlRequest =
  | { op: "invite"; site: string }
  | { op: "status" }
  | { op: "share" }
  | { op: "rotate" }
  | { op: "remove"; member: string };

/** The answer to a control request. */
export type ControlReply =
  | { ok: true; link: string; expiresAt: number }
  | { ok: true; status: SyncStatusFile | null }
  | { ok: true; shared: number }
  | { ok: true; rotated: Awaited<ReturnType<ProjectSync["rotate"]>> }
  | { ok: true; removed: Awaited<ReturnType<ProjectSync["remove"]>> }
  | { ok: false; error: string };

/**
 * How long a control request waits for its answer. Invites and rotations
 * wait on the relay, so this is long; a host that never answers still ends.
 */
const CONTROL_REPLY_TIMEOUT_MS = 60_000;

/** The longest control request line the host reads. */
const MAX_CONTROL_BYTES = 1_024;

// Answers control requests, one JSON line each, until the client closes.
function serveControl(socket: Socket, project: OpenProject): void {
  let buffered = "";
  let answering: Promise<void> = Promise.resolve();
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffered += chunk;
    if (buffered.length > MAX_CONTROL_BYTES && !buffered.includes("\n")) {
      socket.destroy();
      return;
    }
    let end = buffered.indexOf("\n");
    while (end !== -1) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      // One request at a time per connection, answered in order.
      answering = answering
        .then(() => answerControl(line, project))
        .then((reply) => {
          if (!socket.destroyed) {
            socket.write(`${JSON.stringify(reply)}\n`);
          }
        });
      end = buffered.indexOf("\n");
    }
  });
}

async function answerControl(line: string, project: OpenProject): Promise<ControlReply> {
  let request: Partial<ControlRequest> | null;
  try {
    request = JSON.parse(line) as Partial<ControlRequest> | null;
  } catch {
    return { ok: false, error: "Not a control request." };
  }
  const sync = project.sync;
  if (request?.op === "status") {
    return { ok: true, status: sync?.status() ?? null };
  }
  if (sync === undefined) {
    return { ok: false, error: "This project was made without sync." };
  }
  try {
    switch (request?.op) {
      case "share":
        return { ok: true, shared: await sync.share() };
      case "invite":
        if (typeof request.site === "string") {
          return { ok: true, ...(await sync.invite(request.site)) };
        }
        break;
      case "rotate":
        return { ok: true, rotated: await sync.rotate() };
      case "remove":
        if (typeof request.member === "string") {
          return { ok: true, removed: await sync.remove(request.member) };
        }
        break;
    }
  } catch (error) {
    // A SyncError's message is meant for the person; anything else is not said over the socket.
    return {
      ok: false,
      error:
        error instanceof SyncError
          ? error.message
          : `Commons could not finish the ${request?.op} request.`,
    };
  }
  return { ok: false, error: "Not a control request." };
}

/**
 * Sends one control request to the host of a project. Resolves undefined
 * when no host is running.
 */
export async function controlRequest(
  home: CommonsHome,
  project: string,
  request: ControlRequest,
  timeoutMs = CONTROL_REPLY_TIMEOUT_MS,
): Promise<ControlReply | undefined> {
  const connection = await connectToHost(home, project, { control: true });
  if (connection === undefined) {
    return undefined;
  }
  const { socket } = connection;
  return new Promise((resolve) => {
    let buffered = connection.rest.toString("utf8");
    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          error:
            "The Commons process that holds this project did not answer in time. The request may still finish there; check commons status before trying again.",
        }),
      timeoutMs,
    );
    const finish = (reply: ControlReply) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(reply);
    };
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      const end = buffered.indexOf("\n");
      if (end !== -1) {
        try {
          finish(JSON.parse(buffered.slice(0, end)) as ControlReply);
        } catch {
          finish({ ok: false, error: "The Commons process sent a bad reply." });
        }
      }
    };
    socket.on("data", onData);
    socket.once("close", () =>
      finish({ ok: false, error: "The Commons process closed the connection." }),
    );
    socket.resume();
    socket.write(`${JSON.stringify(request)}\n`);
  });
}

/** Holds a project's store open and serves MCP to local Commons processes. */
export class StoreHost {
  readonly project: OpenProject;
  readonly #server: Server;
  readonly #sockets: Set<Socket>;
  readonly #socketPath: string;
  readonly #tokenFile: string;

  private constructor(
    project: OpenProject,
    server: Server,
    sockets: Set<Socket>,
    socketPath: string,
    tokenFile: string,
  ) {
    this.project = project;
    this.#server = server;
    this.#sockets = sockets;
    this.#socketPath = socketPath;
    this.#tokenFile = tokenFile;
  }

  /** Local connections open now: agents' `commons mcp` and control requests. */
  get connections(): number {
    return this.#sockets.size;
  }

  get memory(): ProjectMemory {
    return this.project.memory;
  }

  /**
   * Opens the project's store and starts the channel. Throws StoreBusyError
   * if another process holds the store.
   */
  static async start(options: {
    home: CommonsHome;
    settings: ProjectSettings;
    identity: DeviceIdentity;
    onNotice?: (text: string) => void;
    /** A project this process already opened, such as right after creating or joining it. */
    opened?: OpenProject;
  }): Promise<StoreHost> {
    const { home, settings } = options;
    await home.ensure();
    const project = options.opened ?? (await openProject(options));
    // A project opened before, such as by a join, gets the notices from here on.
    if (options.opened !== undefined && options.onNotice !== undefined) {
      project.sync?.listen(options.onNotice);
    }
    const socketPath = home.socketPath(settings.id);
    const tokenFile = home.socketTokenFile(settings.id);
    const token = randomToken();
    // This process holds the store, so any socket file left behind is stale.
    if (process.platform !== "win32") {
      await rm(socketPath, { force: true });
    }
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      acceptConnection(socket, token, project);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (process.platform !== "win32") {
      await chmod(socketPath, PRIVATE_FILE_MODE);
    }
    await writePrivateJson(tokenFile, { token, pid: process.pid });
    // Sync connects once other local processes can reach this one.
    await project.sync?.start();
    return new StoreHost(project, server, sockets, socketPath, tokenFile);
  }

  /** Serves MCP for one agent over a pair of streams, such as this process's stdio. */
  async serveMcp(
    input: Readable,
    output: Writable,
    agent: string | undefined,
    origin?: string,
  ): Promise<void> {
    const server = createMcpServer(this.memory, {
      ...(agent === undefined ? {} : { agent }),
      ...(origin === undefined ? {} : { origin }),
    });
    await server.connect(new StdioServerTransport(input, output));
  }

  /** Stops the channel and removes its files. The store stays open until the process ends. */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    for (const socket of this.#sockets) {
      socket.destroy();
    }
    await closed;
    await rm(this.#tokenFile, { force: true });
    if (process.platform !== "win32") {
      await rm(this.#socketPath, { force: true });
    }
    await this.project.sync?.stop();
    this.project.checkpoint();
  }

  /** The project's sync, if it has one. */
  get sync(): ProjectSync | undefined {
    return this.project.sync;
  }
}

// Reads the handshake line, checks the token, then serves MCP on the socket,
// or the control requests of `commons invite` and `commons status`.
function acceptConnection(socket: Socket, token: string, project: OpenProject): void {
  let buffered = Buffer.alloc(0);
  const timer = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS);
  const onData = (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    const end = buffered.indexOf(0x0a);
    if (end === -1) {
      if (buffered.length > MAX_HANDSHAKE_BYTES) {
        socket.destroy();
      }
      return;
    }
    socket.off("data", onData);
    socket.pause();
    clearTimeout(timer);
    const handshake = parseHandshake(buffered.subarray(0, end).toString("utf8"));
    if (handshake === undefined || !sameSecret(handshake.token, token)) {
      socket.end(`${JSON.stringify({ error: "wrong token" })}\n`);
      return;
    }
    const rest = buffered.subarray(end + 1);
    if (rest.length > 0) {
      socket.unshift(rest);
    }
    socket.write(`${JSON.stringify({ ok: true })}\n`);
    if (handshake.control === true) {
      serveControl(socket, project);
      socket.resume();
      return;
    }
    const server = createMcpServer(project.memory, {
      ...(handshake.agent === undefined ? {} : { agent: handshake.agent }),
      ...(handshake.origin === undefined ? {} : { origin: handshake.origin }),
    });
    socket.once("close", () => {
      void server.close();
    });
    void server.connect(new StdioServerTransport(socket, socket)).then(() => socket.resume());
  };
  socket.on("data", onData);
  socket.on("error", () => socket.destroy());
}

function parseHandshake(line: string): Handshake | undefined {
  let value: Partial<Record<keyof Handshake, unknown>> | null;
  try {
    value = JSON.parse(line) as Partial<Record<keyof Handshake, unknown>> | null;
  } catch {
    return undefined;
  }
  if (typeof value?.token !== "string") {
    return undefined;
  }
  const optional = (field: unknown) =>
    field === undefined || (typeof field === "string" && AGENT_ID_PATTERN.test(field));
  if (!optional(value.agent) || !optional(value.origin)) {
    return undefined;
  }
  if (value.control !== undefined && value.control !== true) {
    return undefined;
  }
  return {
    token: value.token,
    ...(value.control === true ? { control: true } : {}),
    ...(typeof value.agent === "string" ? { agent: value.agent } : {}),
    ...(typeof value.origin === "string" ? { origin: value.origin } : {}),
  };
}

function isOkReply(line: string): boolean {
  try {
    return (JSON.parse(line) as { ok?: unknown } | null)?.ok === true;
  } catch {
    return false;
  }
}

/**
 * Connects to the host of a project, if one is running. Resolves with the
 * socket after a good handshake, with any bytes already read after it, or
 * with undefined when no host answers.
 */
export async function connectToHost(
  home: CommonsHome,
  project: string,
  options: { agent?: string; origin?: string; control?: boolean } = {},
): Promise<{ socket: Socket; rest: Buffer } | undefined> {
  const { agent, origin, control = false } = options;
  const tokenFile = await readJsonFile(home.socketTokenFile(project));
  const token = (tokenFile as { token?: unknown } | undefined)?.token;
  if (typeof token !== "string") {
    return undefined;
  }
  const socket = await new Promise<Socket | undefined>((resolve) => {
    const attempt = connect(home.socketPath(project));
    attempt.once("connect", () => resolve(attempt));
    attempt.once("error", () => resolve(undefined));
  });
  if (socket === undefined) {
    return undefined;
  }
  const handshake: Handshake = {
    token,
    ...(agent === undefined ? {} : { agent }),
    ...(origin === undefined ? {} : { origin }),
    ...(control ? { control: true as const } : {}),
  };
  socket.write(`${JSON.stringify(handshake)}\n`);
  return new Promise((resolve) => {
    let buffered = Buffer.alloc(0);
    // A host that accepts but never answers is treated as no host.
    const timer = setTimeout(() => {
      socket.destroy();
      finish(undefined);
    }, HANDSHAKE_TIMEOUT_MS);
    const finish = (value: { socket: Socket; rest: Buffer } | undefined) => {
      clearTimeout(timer);
      socket.off("data", onData);
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf(0x0a);
      if (end === -1) {
        return;
      }
      socket.pause();
      if (isOkReply(buffered.subarray(0, end).toString("utf8"))) {
        finish({ socket, rest: buffered.subarray(end + 1) });
      } else {
        socket.destroy();
        finish(undefined);
      }
    };
    socket.on("data", onData);
    socket.once("close", () => finish(undefined));
  });
}
