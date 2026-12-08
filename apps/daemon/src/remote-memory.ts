// The project memory of another `commons run` on the same project. Relate
// opens a project's file in one process only, so a second agent session
// reaches the memory through the process that holds it: one control
// connection on the local socket (behind its token) gets the session a name
// of its own, carries the few memory calls the session makes, and brings
// back every write, so the session sees its agent's writes as the first one
// does. The agent's own MCP server is `commons mcp`, which already goes
// through that process.

import type { Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import type { CommonsHome } from "./home.js";
import {
  type ControlReply,
  connectToHost,
  type RemoteMemoryMethod,
  type SessionWrite,
} from "./host.js";
import type { ProjectMemory, WriteListener } from "./memory.js";
import type { ProjectSettings } from "./project.js";

/** What an agent session needs of the project memory, here or in the process that holds it. */
export type SessionMemory = Pick<
  ProjectMemory,
  "settings" | "currentDecisions" | "work" | "tasks" | "claim" | "handoff" | "onWrite"
>;

/** Thrown when the process that holds the project goes away or refuses a call. */
export class RemoteMemoryError extends Error {
  override readonly name = "RemoteMemoryError";
}

/** How long one memory call waits for the host before the session gives up on it. */
const CALL_TIMEOUT_MS = 60_000;

/** The longest line the host may send: a write or a reply, with room for long text. */
const MAX_LINE_CHARS = 16 * 1024 * 1024;

/** What the host says to a request it does not know, which a Commons from before sessions says to `session`. */
const UNKNOWN_REQUEST = "Not a control request.";

type Pending = { resolve: (reply: ControlReply) => void };

// A reply line: an object with a boolean `ok`, and an error message when it is false.
function isReply(message: unknown): message is ControlReply {
  if (typeof message !== "object" || message === null || !("ok" in message)) {
    return false;
  }
  return (
    message.ok === true ||
    (message.ok === false && "error" in message && typeof message.error === "string")
  );
}

// A write line: the event as memory listeners get it, and its description.
function isSessionWrite(message: unknown): message is SessionWrite {
  if (typeof message !== "object" || message === null || !("write" in message)) {
    return false;
  }
  const { write, description, origin } = message as Record<string, unknown>;
  return (
    typeof write === "object" &&
    write !== null &&
    typeof (write as { event?: unknown }).event === "object" &&
    (write as { event?: unknown }).event !== null &&
    typeof description === "string" &&
    (origin === undefined || typeof origin === "string")
  );
}

/** The memory of the process that holds the project, through its local socket. */
export class RemoteMemory implements SessionMemory {
  readonly settings: ProjectSettings;
  /** This session's name: the agent's, or with "-2" and up while others with it run. */
  readonly session: string;
  readonly #socket: Socket;
  readonly #origin: string | undefined;
  readonly #listeners = new Set<WriteListener>();
  readonly #pending: Pending[] = [];
  #closed = false;
  #lost!: () => void;
  /** Resolves when the holding process goes away, not when this session closes itself. */
  readonly lost: Promise<void> = new Promise((resolve) => {
    this.#lost = resolve;
  });

  private constructor(
    settings: ProjectSettings,
    session: string,
    socket: Socket,
    origin: string | undefined,
  ) {
    this.settings = settings;
    this.session = session;
    this.#socket = socket;
    this.#origin = origin;
  }

  /**
   * Opens a session on the process that holds the project, or resolves
   * undefined when none runs. The host binds `agent` (as the name it gives)
   * and `origin` to this connection, and tags the session's writes with them.
   */
  static async connect(options: {
    home: CommonsHome;
    settings: ProjectSettings;
    agent: string;
    origin?: string;
  }): Promise<RemoteMemory | undefined> {
    const connection = await connectToHost(options.home, options.settings.id, { control: true });
    if (connection === undefined) {
      return undefined;
    }
    const { socket } = connection;
    let memory: RemoteMemory | undefined;
    const first = new Promise<ControlReply>((resolve) => {
      // One decoder for the whole stream, so a character split across chunks stays whole.
      const decoder = new StringDecoder("utf8");
      let buffered = decoder.write(connection.rest);
      const timer = setTimeout(() => {
        resolve({
          ok: false,
          error: "The Commons process that holds this project did not answer in time.",
        });
        socket.destroy();
      }, CALL_TIMEOUT_MS);
      const fail = () => {
        clearTimeout(timer);
        if (memory !== undefined) {
          memory.#fail();
        }
        resolve({
          ok: false,
          error: "The Commons process that holds this project closed the connection.",
        });
      };
      socket.on("data", (chunk: Buffer) => {
        buffered += decoder.write(chunk);
        if (buffered.length > MAX_LINE_CHARS && !buffered.includes("\n")) {
          socket.destroy();
          return;
        }
        let end = buffered.indexOf("\n");
        while (end !== -1) {
          const line = buffered.slice(0, end);
          buffered = buffered.slice(end + 1);
          end = buffered.indexOf("\n");
          let message: unknown;
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (isSessionWrite(message)) {
            if (memory !== undefined) {
              memory.#emit(message);
            }
          } else if (!isReply(message)) {
            // Neither a write nor a reply: not from a Commons host, so ignore it.
          } else if (memory === undefined) {
            clearTimeout(timer);
            if (message.ok && "session" in message && typeof message.session === "string") {
              memory = new RemoteMemory(options.settings, message.session, socket, options.origin);
            }
            resolve(message);
          } else {
            memory.#pending.shift()?.resolve(message);
          }
        }
      });
      socket.once("close", fail);
      socket.on("error", () => socket.destroy());
      socket.resume();
      socket.write(
        `${JSON.stringify({ op: "session", agent: options.agent, ...(options.origin === undefined ? {} : { origin: options.origin }) })}\n`,
      );
    });
    const reply = await first;
    if (!reply.ok || memory === undefined) {
      socket.destroy();
      throw new RemoteMemoryError(
        reply.ok
          ? "The Commons process that holds this project did not open a session."
          : reply.error === UNKNOWN_REQUEST
            ? "The Commons process that holds this project is an older version, which runs one agent session. Stop it, or update it and start it again, then try again."
            : reply.error,
      );
    }
    return memory;
  }

  onWrite(listener: WriteListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  currentDecisions(...args: Parameters<ProjectMemory["currentDecisions"]>) {
    return this.#call("currentDecisions", args) as ReturnType<ProjectMemory["currentDecisions"]>;
  }

  work(...args: Parameters<ProjectMemory["work"]>) {
    return this.#call("work", args) as ReturnType<ProjectMemory["work"]>;
  }

  tasks(...args: Parameters<ProjectMemory["tasks"]>) {
    return this.#call("tasks", args) as ReturnType<ProjectMemory["tasks"]>;
  }

  /** The host writes the claim under this session's name, whatever `agent` says. */
  claim(...args: Parameters<ProjectMemory["claim"]>) {
    return this.#call("claim", args) as ReturnType<ProjectMemory["claim"]>;
  }

  /** The host writes the handoff under this session's name, whatever `agent` says. */
  handoff(...args: Parameters<ProjectMemory["handoff"]>) {
    return this.#call("handoff", args) as ReturnType<ProjectMemory["handoff"]>;
  }

  /** Ends the session: its name is free again for the next one. */
  close(): void {
    this.#closed = true;
    this.#socket.destroy();
  }

  // One call on the connection; the host answers in order. A host that does
  // not answer in time ends the connection, since later replies would no
  // longer line up with their calls.
  async #call(method: RemoteMemoryMethod, args: unknown[]): Promise<unknown> {
    if (this.#closed) {
      throw new RemoteMemoryError("The Commons process that holds this project is gone.");
    }
    const reply = await new Promise<ControlReply>((resolve) => {
      const timer = setTimeout(() => {
        resolve({
          ok: false,
          error: "The Commons process that holds this project did not answer in time.",
        });
        this.#socket.destroy();
      }, CALL_TIMEOUT_MS);
      this.#pending.push({
        resolve: (answer) => {
          clearTimeout(timer);
          resolve(answer);
        },
      });
      // The origin again, for a holder from before the host bound it at connect.
      this.#socket.write(
        `${JSON.stringify({ op: "memory", method, args, ...(this.#origin === undefined ? {} : { origin: this.#origin }) })}\n`,
      );
    });
    if (!reply.ok) {
      throw new RemoteMemoryError(reply.error);
    }
    return "result" in reply ? reply.result : undefined;
  }

  #emit(message: SessionWrite): void {
    for (const listener of this.#listeners) {
      listener(message.write, message.description, message.origin);
    }
  }

  // The host went away: every call waiting gets an error, and later ones fail at once.
  #fail(): void {
    if (!this.#closed) {
      this.#lost();
    }
    this.#closed = true;
    for (const pending of this.#pending.splice(0)) {
      pending.resolve({
        ok: false,
        error: "The Commons process that holds this project closed the connection.",
      });
    }
  }
}
