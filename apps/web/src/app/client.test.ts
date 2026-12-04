import { describe, expect, it } from "vitest";
import type { Reply, Request, WorkerMessage } from "../shared/protocol";
import { connect } from "./client";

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

// A lock manager shared by two "tabs": the first request holds it forever.
function sharedLocks(): LockManager {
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
  } as unknown as LockManager;
}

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

  it("starts its own worker when the browser has no Web Locks", async () => {
    const [a, b] = channels();
    const client = connect({ createWorker: fakeWorker, locks: undefined, channel: a });
    expect(await client.call("timeline", { project: "p" })).toBe("timeline");
    a.close();
    b.close();
  });
});
