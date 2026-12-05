import { describe, expect, it } from "vitest";
import type { Reply, Request, WorkerMessage } from "../shared/protocol";
import { PROTOCOL_VERSION } from "../shared/protocol";
import { connect, OWNER_LOCK, VERSION_MISMATCH_MESSAGE } from "./client";

// A fake worker that answers every request with its method name.
function fakeWorker(): Worker {
  const worker = {
    onmessage: null as ((event: MessageEvent<WorkerMessage>) => void) | null,
    postMessage(request: Request) {
      const reply: Reply = { id: request.id, ok: true, result: request.method };
      queueMicrotask(() => worker.onmessage?.({ data: { type: "reply", reply } } as MessageEvent));
    },
  };
  return worker as unknown as Worker;
}

// Two BroadcastChannels in one process deliver to each other, as across tabs.
function channels(): [BroadcastChannel, BroadcastChannel] {
  const name = `test-${Math.random()}`;
  return [new BroadcastChannel(name), new BroadcastChannel(name)];
}

// A lock manager shared by several "tabs". The first request holds the
// lock; `release()` hands it to the next waiting tab, as closing a tab does.
function sharedLocks(): LockManager & { release(): void } {
  let held = false;
  const waiting: (() => void)[] = [];
  return {
    request: (_name: string, callback: () => Promise<unknown>) => {
      const run = () => {
        held = true;
        return callback();
      };
      if (!held) {
        return run();
      }
      return new Promise((resolve) => waiting.push(() => resolve(run())));
    },
    query: async () => ({}),
    release: () => {
      held = false;
      waiting.shift()?.();
    },
  } as unknown as LockManager & { release(): void };
}

// A worker that never answers, like one in a tab that is closing.
function silentWorker(): Worker {
  return { onmessage: null, postMessage() {} } as unknown as Worker;
}

const settled = <T>(promise: Promise<T>) =>
  Promise.race([
    promise.then(
      (value) => ({ state: "resolved", value }),
      (error: Error) => ({ state: "rejected", value: error.message }),
    ),
    new Promise((resolve) => setTimeout(() => resolve({ state: "pending" }), 200)),
  ]);

describe("the tab client", () => {
  it("lets the first tab own the worker and forwards the second tab's requests to it", async () => {
    const locks = sharedLocks();
    const [a, b] = channels();
    let workers = 0;
    const owner = connect({
      createWorker: () => {
        workers++;
        return fakeWorker();
      },
      locks,
      channel: a,
    });
    const follower = connect({
      createWorker: () => {
        workers++;
        return fakeWorker();
      },
      locks,
      channel: b,
    });
    expect(await owner.call("hello", {})).toBe("hello");
    expect(await follower.call("overview", { now: 0 })).toBe("overview");
    expect(workers).toBe(1);
    a.close();
    b.close();
  });

  it("fails a follower's pending write and resends its read when the owner changes", async () => {
    const locks = sharedLocks();
    const name = `test-${Math.random()}`;
    const [a, b, c] = [1, 2, 3].map(() => new BroadcastChannel(name)) as [
      BroadcastChannel,
      BroadcastChannel,
      BroadcastChannel,
    ];
    connect({ createWorker: silentWorker, locks, channel: a });
    connect({ createWorker: fakeWorker, locks, channel: b });
    const tabC = connect({ createWorker: fakeWorker, locks, channel: c });
    // Let tab A finish becoming the owner.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const write = tabC.call("remember", {
      project: "p",
      text: "t",
      source: { kind: "other", ref: "r" },
      about: [],
      task: null,
      estimate: false,
    });
    const read = tabC.call("overview", { now: 0 });
    // Tab A closes without answering, and tab B takes the lock.
    a.close();
    locks.release();
    // Both handlers attach at once, so the write's rejection is never unhandled.
    const [readResult, writeResult] = await Promise.all([settled(read), settled(write)]);
    expect(readResult).toEqual({ state: "resolved", value: "overview" });
    expect(writeResult).toEqual({
      state: "rejected",
      value: "The window that held your projects closed. Try again.",
    });
    // Let the new owner finish replying before its channel closes.
    await new Promise((resolve) => setTimeout(resolve, 50));
    b.close();
    c.close();
  });

  it("holds other tabs' requests while the new owner's worker starts", async () => {
    const locks = sharedLocks();
    const [a, b] = channels();
    let finishBoot = () => {};
    connect({
      createWorker: fakeWorker,
      locks,
      channel: a,
      onOwner: () => new Promise<void>((resolve) => (finishBoot = resolve)),
    });
    const follower = connect({ createWorker: fakeWorker, locks, channel: b });
    const write = follower.call("createProject", { name: "n", goal: "", template: "" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    finishBoot();
    expect(await settled(write)).toEqual({ state: "resolved", value: "createProject" });
    a.close();
    b.close();
  });

  it("refuses a request from a tab of another version, with a message the screen shows", async () => {
    const [a, b] = channels();
    connect({ createWorker: fakeWorker, locks: undefined, channel: a });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reply = new Promise((resolve) => {
      b.onmessage = (event) => resolve(event.data);
    });
    b.postMessage({
      v: PROTOCOL_VERSION - 1,
      type: "request",
      from: "old-tab",
      request: { id: 1, method: "hello", params: {} },
    });
    expect(await reply).toMatchObject({
      type: "reply",
      to: "old-tab",
      reply: { ok: false, error: { code: "version-mismatch", message: VERSION_MISMATCH_MESSAGE } },
    });
    a.close();
    b.close();
  });

  it("answers a request with no version, as a tab from before versions sends", async () => {
    const [a, b] = channels();
    connect({ createWorker: fakeWorker, locks: undefined, channel: a });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reply = new Promise((resolve) => {
      b.onmessage = (event) => resolve(event.data);
    });
    b.postMessage({
      type: "request",
      from: "old-tab",
      request: { id: 1, method: "hello", params: {} },
    });
    expect(await reply).toMatchObject({
      reply: { ok: false, error: { code: "version-mismatch" } },
    });
    a.close();
    b.close();
  });

  it("never uses a result, or an owner, from another version", async () => {
    const [mine, theirs] = channels();
    // An old owner already holds the lock, so this tab follows it.
    const locks = sharedLocks();
    void locks.request(OWNER_LOCK, () => new Promise(() => undefined));
    theirs.onmessage = (event) => {
      const message = event.data as { type: string; from: string; request: { id: number } };
      if (message.type === "request") {
        // An owner from before versions: no `v`, and an ok result.
        theirs.postMessage({
          type: "reply",
          to: message.from,
          reply: { id: message.request.id, ok: true, result: "old" },
        });
      }
    };
    const client = connect({ createWorker: fakeWorker, locks, channel: mine });
    await expect(client.call("overview", { now: 0 })).rejects.toMatchObject({
      code: "version-mismatch",
    });
    // An owner-ready from another version fails what is still waiting.
    theirs.onmessage = null;
    const waiting = client.call("timeline", { project: "p" });
    theirs.postMessage({ type: "owner-ready", adopted: [] });
    await expect(waiting).rejects.toMatchObject({ code: "version-mismatch" });
    mine.close();
    theirs.close();
  });

  it("starts its own worker when the browser has no Web Locks", async () => {
    const [a, b] = channels();
    const client = connect({ createWorker: fakeWorker, locks: undefined, channel: a });
    expect(await client.call("timeline", { project: "p" })).toBe("timeline");
    a.close();
    b.close();
  });
});
