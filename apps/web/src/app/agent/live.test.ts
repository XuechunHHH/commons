// The daemon's live view, through a fake socket that plays the daemon's
// side: pairing by code, a snapshot, view events, questions, and a drop.

import { describe, expect, it } from "vitest";
import { connectDaemon, LiveError, type LiveSocket, parseLiveLine } from "./live";
import { EMPTY_SESSION, reduceSession, type SessionState, type SessionUpdate } from "./session";

/** One fake connection: what the page sent, and a way to answer as the daemon. */
class FakeSocket implements LiveSocket {
  readonly sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {}
  send(text: string) {
    this.sent.push(JSON.parse(text) as Record<string, unknown>);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.();
  }
  daemon(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop(code: number) {
    this.onclose?.({ code });
  }
}

/** A socket factory that hands out FakeSockets and keeps them. */
function fakes() {
  const sockets: FakeSocket[] = [];
  return {
    sockets,
    factory: (url: string) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function watch(source: Awaited<ReturnType<typeof connectDaemon>>) {
  let state: SessionState = EMPTY_SESSION;
  const updates: SessionUpdate[] = [];
  source.start((update) => {
    updates.push(update);
    state = reduceSession(state, update);
  });
  return { updates, state: () => state, source };
}

describe("the live view line", () => {
  it("reads the terminal's line, or a bare port and code", () => {
    expect(parseLiveLine("  Live view: ws://127.0.0.1:53124, pairing code ABCD2345")).toEqual({
      port: 53124,
      code: "ABCD2345",
    });
    expect(parseLiveLine("53124 abcd2345")).toEqual({ port: 53124, code: "ABCD2345" });
    expect(parseLiveLine("ws://127.0.0.1:53124")).toBeNull();
    expect(parseLiveLine("Live view: ws://127.0.0.1:99999, pairing code ABCD2345")).toBeNull();
    // 0, O, 1, I, and L are not in the daemon's codes.
    expect(parseLiveLine("53124 ABCD2O45")).toBeNull();
  });
});

describe("a session from the daemon", () => {
  it("pairs by code, shows the snapshot and the events, and answers cards", async () => {
    const { sockets, factory } = fakes();
    const connecting = connectDaemon({ port: 53124, code: "ABCD2345" }, { socket: factory });
    const socket = sockets[0] as FakeSocket;
    expect(socket.url).toBe("ws://127.0.0.1:53124");
    socket.open();
    expect(socket.sent).toEqual([{ type: "pair", code: "ABCD2345" }]);
    socket.daemon({ type: "welcome", token: "session-token" });
    socket.daemon({
      type: "state",
      state: {
        agent: "claude",
        project: "p1",
        plan: [{ content: "Read the handler", priority: "high", status: "in_progress" }],
        messages: [],
        thinking: "Look first.",
        tools: [],
        memory: [],
        permissions: [],
        stopReason: null,
      },
    });
    const source = await connecting;
    expect(source.live).toBe(true);
    const view = watch(source);
    expect(view.state().plan).toHaveLength(1);
    expect(view.state().thought).toBe("Look first.");

    const row = {
      id: "t1",
      title: "Run the tests",
      kind: "execute",
      status: "in_progress",
      memory: false,
      locations: [],
      diffs: [],
      output: "",
      input: { command: "npm test" },
    };
    socket.daemon({ type: "view", event: { type: "tool", row, isNew: true } });
    socket.daemon({
      type: "view",
      event: {
        type: "tool",
        row: { ...row, status: "completed", output: "2 passed" },
        isNew: false,
      },
    });
    // Commons' own tool calls show as their memory action, not as a tool row.
    socket.daemon({
      type: "view",
      event: { type: "tool", row: { ...row, id: "t2", memory: true }, isNew: true },
    });
    socket.daemon({
      type: "view",
      event: { type: "memory", id: "e1", kind: "FactAdded", text: "Recorded a fact" },
    });
    socket.daemon({
      type: "view",
      event: {
        type: "permission",
        card: {
          id: "t3",
          title: "Edit handler.ts",
          paths: ["handler.ts"],
          options: [
            { id: "ok", name: "Allow once", kind: "allow_once" },
            { id: "no", name: "Reject once", kind: "reject_once" },
          ],
        },
      },
    });
    const items = view.state().items;
    expect(items.map((item) => item.kind)).toEqual(["tool", "memory", "permission"]);
    expect(items[0]).toMatchObject({
      kind: "tool",
      call: {
        status: "completed",
        content: [{ type: "terminal", command: "npm test", output: "2 passed" }],
      },
    });
    expect(items[1]).toMatchObject({ kind: "memory", action: { effect: "learned" } });

    // The card's answer goes back as the daemon's permission question.
    source.respond("t3", "ok");
    expect(socket.sent.at(-1)).toEqual({ type: "answer", question: "permission-t3", choice: "ok" });
    // The daemon's own question for the card adds nothing; its answer marks the card.
    socket.daemon({ type: "question", question: { id: "permission-t3", text: "x", choices: [] } });
    socket.daemon({
      type: "view",
      event: {
        type: "permission",
        card: {
          id: "t3",
          title: "Edit handler.ts",
          options: [{ id: "ok", name: "Allow once", kind: "allow_once" }],
          answer: { optionId: "ok", by: "person" },
        },
      },
    });
    expect(view.state().items.filter((item) => item.kind === "permission")).toEqual([
      expect.objectContaining({ answer: "ok" }),
    ]);

    // The share question at the end of a turn is a card; the terminal can answer it too.
    socket.daemon({
      type: "view",
      event: {
        type: "digest",
        facts: 1,
        decisions: 0,
        tasksFinished: 0,
        text: "I learned 1 thing",
      },
    });
    socket.daemon({ type: "view", event: { type: "stop", reason: "end_turn" } });
    socket.daemon({
      type: "question",
      question: {
        id: "share-1",
        text: "Share it with the project?",
        choices: [
          { id: "share", label: "Share all" },
          { id: "keep", label: "Keep on this device" },
        ],
      },
    });
    expect(view.state().stop).toMatchObject({ reason: "end_turn", digest: { learned: 1 } });
    source.respond("share-1", "share");
    expect(socket.sent.at(-1)).toEqual({ type: "answer", question: "share-1", choice: "share" });
    socket.daemon({ type: "question_closed", id: "share-1" });
    expect(view.state().items.at(-1)).toMatchObject({
      kind: "permission",
      answer: "answered-elsewhere",
    });

    // A new prompt starts a new turn.
    socket.daemon({ type: "view", event: { type: "prompt", text: "Next" } });
    expect(view.state().stop).toBeNull();
  });

  it("reconnects with its session token after a drop, and rebuilds the view from the snapshot", async () => {
    const { sockets, factory } = fakes();
    const connecting = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: factory });
    const snapshot = {
      type: "state",
      state: {
        plan: [],
        messages: [],
        thinking: "",
        tools: [
          {
            id: "t1",
            title: "Read handler.ts",
            kind: "read",
            status: "completed",
            memory: false,
            locations: [],
            diffs: [],
            output: "",
          },
        ],
        memory: [{ id: "e1", kind: "FactAdded", text: "Recorded a fact" }],
        permissions: [
          {
            id: "t2",
            title: "Edit handler.ts",
            options: [{ id: "ok", name: "Allow once", kind: "allow_once" }],
          },
        ],
        stopReason: "end_turn",
      },
    };
    const share = {
      type: "question",
      question: {
        id: "share-1",
        text: "Share it?",
        choices: [{ id: "share", label: "Share all" }],
      },
    };
    const first = sockets[0] as FakeSocket;
    first.open();
    first.daemon({ type: "welcome", token: "kept" });
    first.daemon(snapshot);
    first.daemon(share);
    const view = watch(await connecting);
    const before = view.state().items.map((item) => item.kind);
    expect(before).toEqual(["tool", "memory", "permission", "permission"]);
    first.drop(1006);
    // While it reconnects, an answer can't be sent, and the source says so.
    const source = view.source;
    expect(source.respond("t2", "ok")).toBe(false);
    // The first reconnect waits LIVE_RECONNECT_MS.
    await new Promise((resolve) => setTimeout(resolve, 600));
    const second = sockets[1] as FakeSocket;
    second.open();
    expect(second.sent).toEqual([{ type: "hello", token: "kept" }]);
    second.daemon({ type: "welcome" });
    expect(source.respond("t2", "ok")).toBe(true);
    second.daemon(snapshot);
    second.daemon(share);
    await tick();
    // The same view as before the drop, the open cards included, and the fact counted once.
    expect(view.state().items.map((item) => item.kind)).toEqual(before);
    expect(view.state().stop?.digest).toEqual({ learned: 1, decided: 0, finished: 0 });
  });

  it("ignores frames that aren't the daemon's shape, and goes on", async () => {
    const { sockets, factory } = fakes();
    const connecting = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: factory });
    const socket = sockets[0] as FakeSocket;
    socket.open();
    socket.daemon({ type: "welcome", token: "t" });
    const view = watch(await connecting);
    socket.onmessage?.({ data: "null" });
    socket.onmessage?.({ data: "42" });
    socket.daemon({ type: "question", question: { id: "q1" } });
    socket.daemon({ type: "view", event: { type: "permission", card: { id: "c1" } } });
    socket.daemon({ type: "view", event: { type: "message_chunk", text: "still here" } });
    expect(view.state().message).toBe("still here");
  });

  it("says why it couldn't connect: a wrong code, or a browser that blocks it", async () => {
    const wrong = fakes();
    const pairing = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: wrong.factory });
    wrong.sockets[0]?.open();
    wrong.sockets[0]?.drop(4401);
    await expect(pairing).rejects.toMatchObject({ reason: "code" });

    const blocked = fakes();
    const never = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: blocked.factory });
    // The browser refuses before the socket opens.
    blocked.sockets[0]?.drop(1006);
    await expect(never).rejects.toBeInstanceOf(LiveError);
    await expect(never).rejects.toMatchObject({ reason: "blocked" });
  });
});
