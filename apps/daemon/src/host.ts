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
import {
  AGENT_ID_PATTERN,
  EVENT_ID_PATTERN,
  MAX_EXTERNAL_ID_LENGTH,
  SOURCE_SYSTEMS,
  type SourceSystem,
  UPDATE_DECISIONS,
  UPDATE_OUTCOMES,
  type UpdateDecision,
  type UpdateOutcome,
} from "@commons/core";
import type { McpServerInput, SkillFile } from "@commons/core/setup";
import type { SourceItemBody } from "@commons/core/sources";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { projectSink } from "./connected-sources.js";
import type { WrittenEvent } from "./event-writer.js";
import { type CommonsHome, PRIVATE_FILE_MODE, readJsonFile, writePrivateJson } from "./home.js";
import type { DeviceIdentity } from "./identity.js";
import { createMcpServer } from "./mcp.js";
import { type ProjectMemory, ToolError, withOrigin } from "./memory.js";
import { type OpenProject, openProject } from "./open-project.js";
import type { ProjectSettings } from "./project.js";
import { localSetupStore, SetupStoreError } from "./setup.js";
import { type ProjectSync, SyncError, type SyncStatusFile } from "./sync/service.js";
import { randomToken, sameSecret } from "./tokens.js";
import { localUpdateStore, UpdateError } from "./updates.js";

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
  | { op: "share"; ids?: string[] }
  /**
   * Opens an agent session of another `commons run` on this project: the
   * host gives it a session name of its own ("kiro", then "kiro-2") for as
   * long as the connection stays open, and sends it every write as a line
   * `{ write }`. Memory calls (`op: "memory"`) then go on the same connection.
   * The host binds the name and `origin` to the connection: every memory call
   * on it writes as them, whatever the call says.
   */
  | { op: "session"; agent: string; origin?: string }
  /** `origin` is for a host from before sessions were bound; this host ignores it. */
  | { op: "memory"; method: RemoteMemoryMethod; args: unknown[]; origin?: string }
  | { op: "rotate" }
  | { op: "remove"; member: string }
  /**
   * One call of a source import running in another process (LLD-10): the
   * importer keeps its token and its calls to the system, and reads and
   * writes the project through this host.
   */
  | ({ op: "source" } & SourceControlCall)
  /**
   * A proposed update's call from `commons updates` or a send in another
   * process (LLD-12): list the proposals, decide one, or record a send.
   * The write token and the calls to GitHub or Notion stay in that process.
   */
  | ({ op: "updates" } & UpdateControlCall)
  /**
   * A shared setup call from `commons share skill`, `commons share mcp`,
   * `commons setup`, or a `commons run` in another process (LLD-13). The
   * host checks, scrubs, and writes each share as this device's person.
   */
  | ({ op: "setup" } & SetupControlCall);

/** The calls `commons share` and `commons setup` make on the host. */
export type SetupControlCall =
  | { call: "view" }
  | { call: "share-skill"; skill: SkillFile }
  | { call: "share-mcp"; server: Omit<McpServerInput, "replaces"> };

/** The calls `commons updates` makes on the host. */
export type UpdateControlCall =
  | { call: "rows" }
  | { call: "decide"; proposal: string; decision: UpdateDecision }
  | { call: "sent"; proposal: string; outcome: UpdateOutcome; detail?: string };

/** The calls a source import makes on the host, as `ImportSink` defines them. */
export type SourceControlCall =
  | { call: "count" }
  | { call: "projected" | "skips"; system: SourceSystem; externalId: string }
  | { call: "write"; body: SourceItemBody };

/** The answer to a control request. */
export type ControlReply =
  | { ok: true; link: string; expiresAt: number }
  | { ok: true; status: SyncStatusFile | null }
  | { ok: true; shared: number }
  | { ok: true; rotated: Awaited<ReturnType<ProjectSync["rotate"]>> }
  | { ok: true; removed: Awaited<ReturnType<ProjectSync["remove"]>> }
  | { ok: true; session: string }
  | { ok: true; result: unknown }
  | { ok: false; error: string };

/** A write the host sends down a session connection, as the session's memory listener gets it. */
export type SessionWrite = { write: WrittenEvent; description: string; origin: string | undefined };

/** The memory calls a remote agent session may make, the ones `AgentSession` uses. */
export const REMOTE_MEMORY_METHODS = [
  "currentDecisions",
  "work",
  "tasks",
  "claim",
  "handoff",
] as const;

export type RemoteMemoryMethod = (typeof REMOTE_MEMORY_METHODS)[number];

/**
 * The agent session names in use on this project: each `commons run` gets
 * the agent's name, or the name with "-2", "-3" after it while others with
 * that name run, so each session's writes, brief cursor, and card are its own.
 */
export class SessionNames {
  readonly #taken = new Set<string>();
  readonly #origins = new Set<string>();

  /**
   * Takes the first free name for `agent`. The name stays within the
   * 64 characters an agent id may have, so a long one is cut before "-2".
   */
  claim(agent: string): string {
    let name = agent;
    for (let n = 2; this.#taken.has(name); n += 1) {
      const suffix = `-${n}`;
      name = `${agent.slice(0, MAX_AGENT_ID_LENGTH - suffix.length)}${suffix}`;
    }
    this.#taken.add(name);
    return name;
  }

  release(name: string): void {
    this.#taken.delete(name);
  }

  /** Takes a session's write origin, or says false when another session has it. */
  claimOrigin(origin: string): boolean {
    if (this.#origins.has(origin)) {
      return false;
    }
    this.#origins.add(origin);
    return true;
  }

  releaseOrigin(origin: string): void {
    this.#origins.delete(origin);
  }
}

/** The longest agent id, as `AGENT_ID_PATTERN` allows. */
const MAX_AGENT_ID_LENGTH = 64;

/**
 * How long a control request waits for its answer. Invites and rotations
 * wait on the relay, so this is long; a host that never answers still ends.
 */
const CONTROL_REPLY_TIMEOUT_MS = 60_000;

/** The longest control request line the host reads: room for a memory call's arguments. */
const MAX_CONTROL_BYTES = 256 * 1024;

/** The most requests one connection may have waiting for answers. */
const MAX_QUEUED_REQUESTS = 64;

/**
 * The most a control connection may leave unread before the host closes it:
 * a session that stops reading must not make the host hold every write.
 */
const MAX_UNREAD_BYTES = 16 * 1024 * 1024;

// Writes a line to a control connection, or closes one that has stopped reading.
function writeLine(socket: Socket, value: unknown): void {
  if (socket.destroyed) {
    return;
  }
  if (socket.writableLength > MAX_UNREAD_BYTES) {
    socket.destroy();
    return;
  }
  socket.write(`${JSON.stringify(value)}\n`);
}

// Answers control requests, one JSON line each, until the client closes.
function serveControl(socket: Socket, project: OpenProject, sessions: SessionNames): void {
  let buffered = "";
  let answering: Promise<void> = Promise.resolve();
  let queued = 0;
  const connection: ControlConnection = { socket, sessions };
  socket.once("close", () => connection.close?.());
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
      // One request at a time per connection, answered in order, and only
      // so many waiting: a client that sends faster than it reads is closed.
      queued += 1;
      if (queued > MAX_QUEUED_REQUESTS) {
        socket.destroy();
        return;
      }
      answering = answering
        .then(() => answerControl(line, project, connection))
        .then((reply) => {
          queued -= 1;
          writeLine(socket, reply);
        });
      end = buffered.indexOf("\n");
    }
  });
}

// One control connection, and the session on it, with the name and origin
// the host bound to it, until it closes.
type ControlConnection = {
  socket: Socket;
  sessions: SessionNames;
  session?: { name: string; origin: string | undefined };
  close?: () => void;
};

async function answerControl(
  line: string,
  project: OpenProject,
  connection: ControlConnection,
): Promise<ControlReply> {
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
  if (request?.op === "session") {
    // The client may have gone while a request before this one ran: its
    // close already happened, so nothing would release what this claims.
    if (connection.socket.destroyed) {
      return { ok: false, error: "The connection closed." };
    }
    const origin = request.origin;
    if (
      connection.session !== undefined ||
      typeof request.agent !== "string" ||
      !AGENT_ID_PATTERN.test(request.agent) ||
      (origin !== undefined && (typeof origin !== "string" || !AGENT_ID_PATTERN.test(origin)))
    ) {
      return { ok: false, error: "Not a control request." };
    }
    if (origin !== undefined && !connection.sessions.claimOrigin(origin)) {
      return { ok: false, error: "Another agent session on this project uses that origin." };
    }
    const name = connection.sessions.claim(request.agent);
    const session: { name: string; origin: string | undefined } = { name, origin };
    connection.session = session;
    const { socket } = connection;
    // Every write reaches the session; only its own carry their origin, so
    // one session never learns another's.
    const stop = project.memory.onWrite((written, description, writeOrigin) => {
      writeLine(socket, {
        write: written,
        description,
        origin:
          session.origin !== undefined && writeOrigin === session.origin ? writeOrigin : undefined,
      } satisfies SessionWrite);
    });
    connection.close = () => {
      stop();
      connection.sessions.release(name);
      if (session.origin !== undefined) {
        connection.sessions.releaseOrigin(session.origin);
      }
    };
    return { ok: true, session: name };
  }
  if (request?.op === "memory") {
    return answerMemory(request, project, connection);
  }
  if (request?.op === "source") {
    return answerSource(request as Partial<SourceControlCall>, project);
  }
  if (request?.op === "updates") {
    // An agent session's connection never decides or records a send.
    if (connection.session !== undefined) {
      return { ok: false, error: "Not a control request." };
    }
    return answerUpdates(request as Partial<UpdateControlCall>, project);
  }
  if (request?.op === "setup") {
    // An agent session's connection never shares setup: agents only propose.
    if (connection.session !== undefined) {
      return { ok: false, error: "Not a control request." };
    }
    return answerSetup(request as Partial<SetupControlCall>, project);
  }
  if (sync === undefined) {
    return { ok: false, error: "This project was made without sync." };
  }
  try {
    switch (request?.op) {
      case "share": {
        // No ids shares everything; ids that are not a list of strings are
        // refused, never read as "everything".
        const ids: unknown = request.ids;
        if (
          ids !== undefined &&
          !(Array.isArray(ids) && ids.every((id) => typeof id === "string"))
        ) {
          break;
        }
        return { ok: true, shared: await sync.share(ids) };
      }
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

// A source import's call, answered from this process's store. A write goes
// through this device's writer, which checks the event like any other.
async function answerSource(
  request: Partial<SourceControlCall> & { system?: unknown; externalId?: unknown; body?: unknown },
  project: OpenProject,
): Promise<ControlReply> {
  const sink = projectSink(project);
  const item =
    (SOURCE_SYSTEMS as readonly unknown[]).includes(request.system) &&
    typeof request.externalId === "string" &&
    request.externalId.length <= MAX_EXTERNAL_ID_LENGTH
      ? { system: request.system as SourceSystem, externalId: request.externalId }
      : undefined;
  try {
    switch (request.call) {
      case "count":
        return { ok: true, result: await sink.projectEvents() };
      case "projected":
        if (item !== undefined) {
          return { ok: true, result: await sink.projected(item.system, item.externalId) };
        }
        break;
      case "skips":
        if (item !== undefined) {
          return { ok: true, result: await sink.skips(item.system, item.externalId) };
        }
        break;
      case "write":
        if (typeof request.body === "object" && request.body !== null) {
          return { ok: true, result: await sink.write(request.body as SourceItemBody) };
        }
        break;
    }
  } catch {
    return { ok: false, error: "Commons could not finish the source request." };
  }
  return { ok: false, error: "Not a control request." };
}

// A proposed update's call, answered from this process's store. Decisions
// and sends are written by this device's writer, never as an agent.
async function answerUpdates(
  request: Partial<UpdateControlCall> & {
    proposal?: unknown;
    decision?: unknown;
    outcome?: unknown;
    detail?: unknown;
  },
  project: OpenProject,
): Promise<ControlReply> {
  const store = localUpdateStore(project);
  const proposal =
    typeof request.proposal === "string" && EVENT_ID_PATTERN.test(request.proposal)
      ? request.proposal
      : undefined;
  try {
    switch (request.call) {
      case "rows":
        return { ok: true, result: await store.rows() };
      case "decide":
        if (
          proposal !== undefined &&
          (UPDATE_DECISIONS as readonly unknown[]).includes(request.decision)
        ) {
          await store.decide(proposal, request.decision as UpdateDecision);
          return { ok: true, result: null };
        }
        break;
      case "sent":
        if (
          proposal !== undefined &&
          (UPDATE_OUTCOMES as readonly unknown[]).includes(request.outcome) &&
          (request.detail === undefined || typeof request.detail === "string")
        ) {
          await store.recordSent(
            proposal,
            request.outcome as UpdateOutcome,
            request.detail as string | undefined,
          );
          return { ok: true, result: null };
        }
        break;
    }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof UpdateError
          ? error.message
          : "Commons could not finish the updates request.",
    };
  }
  return { ok: false, error: "Not a control request." };
}

// A shared setup call, answered from this process's store. Shares are
// checked and scrubbed by `localSetupStore`, and written as this device's
// person.
async function answerSetup(
  request: Partial<SetupControlCall> & { skill?: unknown; server?: unknown },
  project: OpenProject,
): Promise<ControlReply> {
  const store = localSetupStore(project);
  try {
    switch (request.call) {
      case "view":
        return { ok: true, result: await store.view() };
      case "share-skill": {
        const skill = skillInput(request.skill);
        if (skill !== undefined) {
          return { ok: true, result: await store.shareSkill(skill) };
        }
        break;
      }
      case "share-mcp": {
        const server = serverInput(request.server);
        if (server !== undefined) {
          return { ok: true, result: await store.shareMcpServer(server) };
        }
        break;
      }
    }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof SetupStoreError
          ? error.message
          : "Commons could not finish the setup request.",
    };
  }
  return { ok: false, error: "Not a control request." };
}

const isString = (value: unknown): value is string => typeof value === "string";
const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isString);

function skillInput(value: unknown): SkillFile | undefined {
  const item = value as Partial<Record<keyof SkillFile, unknown>> | null;
  return typeof item === "object" &&
    item !== null &&
    isString(item.name) &&
    isString(item.description) &&
    isString(item.body)
    ? { name: item.name, description: item.description, body: item.body }
    : undefined;
}

function serverInput(value: unknown): Omit<McpServerInput, "replaces"> | undefined {
  const item = value as Record<string, unknown> | null;
  if (
    typeof item !== "object" ||
    item === null ||
    !isString(item.name) ||
    !isString(item.description) ||
    !isStrings(item.env)
  ) {
    return undefined;
  }
  const transport = item.transport as Record<string, unknown> | null;
  const base = { name: item.name, description: item.description, env: item.env };
  if (transport?.type === "stdio" && isString(transport.command) && isStrings(transport.args)) {
    return {
      ...base,
      transport: { type: "stdio", command: transport.command, args: transport.args },
    };
  }
  if (transport?.type === "http" && isString(transport.url)) {
    return { ...base, transport: { type: "http", url: transport.url } };
  }
  return undefined;
}

// A memory call from a session connection, with the session's write origin.
async function answerMemory(
  request: Partial<Extract<ControlRequest, { op: "memory" }>>,
  project: OpenProject,
  connection: ControlConnection,
): Promise<ControlReply> {
  const method = request.method;
  const session = connection.session;
  if (
    session === undefined ||
    method === undefined ||
    !REMOTE_MEMORY_METHODS.includes(method) ||
    !Array.isArray(request.args)
  ) {
    return { ok: false, error: "Not a control request." };
  }
  // A `commons run` from before the host bound origins (#50) opens its
  // session without one and names it on every call: the first call binds it,
  // and later calls cannot change it.
  const named = request.origin;
  if (
    session.origin === undefined &&
    typeof named === "string" &&
    AGENT_ID_PATTERN.test(named) &&
    connection.sessions.claimOrigin(named)
  ) {
    session.origin = named;
  }
  const memory = project.memory as unknown as Record<
    RemoteMemoryMethod,
    (...args: unknown[]) => Promise<unknown>
  >;
  const args = [...request.args];
  // claim and handoff name their agent first: always the session's own name.
  if (method === "claim" || method === "handoff") {
    args[0] = session.name;
  }
  try {
    return {
      ok: true,
      result: await withOrigin(session.origin, () => memory[method](...args)),
    };
  } catch (error) {
    // A tool error's message tells the person what to do; others stay here.
    return {
      ok: false,
      error: error instanceof ToolError ? error.message : `Commons could not finish ${method}.`,
    };
  }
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
  /** The agent session names in use, this process's and other `commons run`s'. */
  readonly sessions: SessionNames;

  private constructor(
    project: OpenProject,
    server: Server,
    sockets: Set<Socket>,
    socketPath: string,
    tokenFile: string,
    sessions: SessionNames,
  ) {
    this.sessions = sessions;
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
    const sessions = new SessionNames();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      acceptConnection(socket, token, project, sessions);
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
    return new StoreHost(project, server, sockets, socketPath, tokenFile, sessions);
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
function acceptConnection(
  socket: Socket,
  token: string,
  project: OpenProject,
  sessions: SessionNames,
): void {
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
      serveControl(socket, project, sessions);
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
