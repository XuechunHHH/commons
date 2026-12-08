// The project memory of another `commons run` on the same project. Relate
// opens a project's file in one process only, so a second agent session
// reaches the memory through the process that holds it: one control
// connection on the local socket (behind its token) gets the session a name
// of its own, carries the few memory calls the session makes, and brings
// back every write, so the session sees its agent's writes as the first one
// does. The agent's own MCP server is `commons mcp`, which already goes
// through that process.

import type { Socket } from "node:net";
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

type Pending = { resolve: (reply: ControlReply) => void };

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
   * undefined when none runs. `origin` tags this session's writes.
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
      let buffered = connection.rest.toString("utf8");
      const fail = () => {
        if (memory !== undefined) {
          memory.#fail();
        }
        resolve({
          ok: false,
          error: "The Commons process that holds this project closed the connection.",
        });
      };
      socket.on("data", (chunk: Buffer) => {
        buffered += chunk.toString("utf8");
        let end = buffered.indexOf("\n");
        while (end !== -1) {
          const line = buffered.slice(0, end);
          buffered = buffered.slice(end + 1);
          end = buffered.indexOf("\n");
          let message: ControlReply | SessionWrite;
          try {
            message = JSON.parse(line) as ControlReply | SessionWrite;
          } catch {
            continue;
          }
          if ("write" in message) {
            if (memory !== undefined) {
              memory.#emit(message);
            }
          } else if (memory === undefined) {
            if (message.ok && "session" in message) {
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
      socket.write(`${JSON.stringify({ op: "session", agent: options.agent })}\n`);
    });
    const reply = await first;
    if (!reply.ok || memory === undefined) {
      socket.destroy();
      throw new RemoteMemoryError(
        reply.ok
          ? "The Commons process that holds this project did not open a session."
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

  claim(...args: Parameters<ProjectMemory["claim"]>) {
    return this.#call("claim", args) as ReturnType<ProjectMemory["claim"]>;
  }

  handoff(...args: Parameters<ProjectMemory["handoff"]>) {
    return this.#call("handoff", args) as ReturnType<ProjectMemory["handoff"]>;
  }

  /** Ends the session: its name is free again for the next one. */
  close(): void {
    this.#closed = true;
    this.#socket.destroy();
  }

  // One call on the connection; the host answers in order.
  async #call(method: RemoteMemoryMethod, args: unknown[]): Promise<unknown> {
    if (this.#closed) {
      throw new RemoteMemoryError("The Commons process that holds this project is gone.");
    }
    const reply = await new Promise<ControlReply>((resolve) => {
      this.#pending.push({ resolve });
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
