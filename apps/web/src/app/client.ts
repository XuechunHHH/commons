// How a tab reaches the one worker that owns the stores. Tabs elect an owner
// with the Web Locks API: the tab holding the lock starts the worker, and
// every other tab sends its requests over a BroadcastChannel, which the
// owner forwards to its worker. When the owner closes, its lock is released,
// and the next waiting tab starts a worker of its own.

import type {
  Method,
  Notice,
  Params,
  Reply,
  Request,
  Result,
  WorkerMessage,
} from "../shared/protocol";

/** The Web Lock whose holder owns the worker. */
export const OWNER_LOCK = "commons-store-owner";

/** The channel tabs use to reach the owner. */
export const TAB_CHANNEL = "commons-tabs";

/**
 * Requests that change a project. A follower never resends these after the
 * owner changes, because the old owner may already have written them.
 */
export const WRITE_METHODS: ReadonlySet<Method> = new Set<Method>([
  "createProject",
  "recordDecision",
  "remember",
  "openWorkItem",
  "closeWorkItem",
  "createTask",
  "setTaskStatus",
  "claim",
  "release",
  "importProject",
  "renameMe",
  "saveAssistant",
  "clearAssistant",
  "assistantStart",
  "assistantCancel",
]);

/** An error the worker sent back. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** What screens use to talk to the worker. */
export type Client = {
  call<M extends Method>(method: M, params: Params<M>): Promise<Result<M>>;
  onNotice(listener: (notice: Notice) => void): () => void;
};

type Pending = {
  method: Method;
  params: unknown;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

type TabMessage =
  | { type: "request"; from: string; request: Request }
  | { type: "reply"; to: string; reply: Reply }
  | { type: "notice"; notice: Notice }
  /** A new owner, and the requests from other tabs it took while it started. */
  | { type: "owner-ready"; adopted: { tab: string; id: number }[] };

/** What `connect` needs from the browser, so tests can pass fakes. */
export type ConnectOptions = {
  createWorker: () => Worker;
  locks?: LockManager | undefined;
  channel?: BroadcastChannel;
  /** Called once when this tab becomes the owner, before its worker starts. */
  onOwner?: () => Promise<void> | void;
};

/** Connects this tab to the worker, as owner or follower. */
export function connect(options: ConnectOptions): Client {
  const tab = crypto.randomUUID();
  const channel = options.channel ?? new BroadcastChannel(TAB_CHANNEL);
  const listeners = new Set<(notice: Notice) => void>();
  const pending = new Map<number, Pending>();
  // Requests this owner forwarded for other tabs: worker id -> their tab and id.
  const forwarded = new Map<number, { tab: string; id: number }>();
  let nextId = 1;
  let worker: Worker | undefined;
  // Requests other tabs send while this tab is becoming the owner. Its
  // worker does not exist yet, so they wait here instead of being dropped.
  let booting: { from: string; request: Request }[] | null = null;

  const forward = (from: string, request: Request) => {
    const id = nextId++;
    forwarded.set(id, { tab: from, id: request.id });
    worker?.postMessage({ ...request, id });
  };

  // A write sent to an owner that went away may or may not have run, so it
  // is never resent. It fails with a message the screen can show.
  const rejectPendingWrites = (adopted: ReadonlySet<number> = new Set()) => {
    for (const [id, entry] of pending) {
      if (WRITE_METHODS.has(entry.method) && !adopted.has(id)) {
        pending.delete(id);
        entry.reject(
          new ApiError("unavailable", "The window that held your projects closed. Try again."),
        );
      }
    }
  };

  const emit = (notice: Notice) => {
    for (const listener of listeners) {
      listener(notice);
    }
  };

  const settle = (reply: Reply) => {
    const waiting = pending.get(reply.id);
    if (waiting === undefined) {
      return;
    }
    pending.delete(reply.id);
    if (reply.ok) {
      waiting.resolve(reply.result);
    } else {
      waiting.reject(new ApiError(reply.error.code, reply.error.message));
    }
  };

  const send = (id: number, entry: Pending) => {
    const request = { id, method: entry.method, params: entry.params } as Request;
    if (worker !== undefined) {
      worker.postMessage(request);
    } else {
      channel.postMessage({ type: "request", from: tab, request } satisfies TabMessage);
    }
  };

  const becomeOwner = async () => {
    booting = [];
    await options.onOwner?.();
    worker = options.createWorker();
    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      const message = event.data;
      if (message.type === "notice") {
        emit(message.notice);
        channel.postMessage({ type: "notice", notice: message.notice } satisfies TabMessage);
        return;
      }
      const other = forwarded.get(message.reply.id);
      if (other !== undefined) {
        forwarded.delete(message.reply.id);
        channel.postMessage({
          type: "reply",
          to: other.tab,
          reply: { ...message.reply, id: other.id },
        } satisfies TabMessage);
        return;
      }
      settle(message.reply);
    };
    // Requests sent while this tab was a follower go to its own worker now.
    rejectPendingWrites();
    for (const [id, entry] of pending) {
      send(id, entry);
    }
    const adopted = booting.map(({ from, request }) => ({ tab: from, id: request.id }));
    for (const { from, request } of booting) {
      forward(from, request);
    }
    booting = null;
    channel.postMessage({ type: "owner-ready", adopted } satisfies TabMessage);
  };

  channel.onmessage = (event: MessageEvent<TabMessage>) => {
    const message = event.data;
    if (message.type === "request" && worker !== undefined) {
      forward(message.from, message.request);
    } else if (message.type === "request" && booting !== null) {
      booting.push({ from: message.from, request: message.request });
    } else if (message.type === "reply" && message.to === tab) {
      settle(message.reply);
    } else if (message.type === "notice" && worker === undefined) {
      emit(message.notice);
    } else if (message.type === "owner-ready" && worker === undefined) {
      // A new owner: resend reads that may have been lost with the old one,
      // and fail writes, which may already have run there.
      const adopted = new Set(
        message.adopted.filter((request) => request.tab === tab).map((request) => request.id),
      );
      rejectPendingWrites(adopted);
      for (const [id, entry] of pending) {
        if (!adopted.has(id)) {
          send(id, entry);
        }
      }
    }
  };

  const locks = "locks" in options ? options.locks : globalThis.navigator?.locks;
  if (locks === undefined) {
    void becomeOwner();
  } else {
    void locks.request(OWNER_LOCK, async () => {
      await becomeOwner();
      // Hold the lock for as long as this tab lives.
      await new Promise<never>(() => undefined);
    });
  }

  return {
    call(method, params) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const entry: Pending = {
          method,
          params,
          resolve: resolve as (value: unknown) => void,
          reject,
        };
        pending.set(id, entry);
        send(id, entry);
      });
    },
    onNotice(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
