// The daemon's live view, through a fake socket that plays the daemon's
// side: pairing by code, a snapshot, view events, questions, and a drop.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectDaemon,
  heldLiveSession,
  LIVE_CONNECT_TIMEOUT_MS,
  LIVE_RECONNECT_MS,
  LIVE_RECONNECTS,
  LiveError,
  type LiveSocket,
  parseLiveLine,
} from "./live";
import { EMPTY_SESSION, reduceSession, type SessionState, type SessionUpdate } from "./session";

// The held session is per tab, so each test starts with none.
afterEach(() => {
  heldLiveSession()?.close?.();
});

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
  // The source keeps the view, so a screen that starts late sees all of it.
  let state: SessionState = source.snapshot?.() ?? EMPTY_SESSION;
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
    // The answer given here stays; it is neither primary nor the default.
    expect(view.state().items.at(-1)).toMatchObject({
      kind: "permission",
      answer: "share",
      request: { neutral: true, share: true },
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

  it("says why for a busy terminal, a message it didn't understand, and no answer at all", async () => {
    const busy = fakes();
    const one = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: busy.factory });
    busy.sockets[0]?.open();
    busy.sockets[0]?.drop(4429);
    await expect(one).rejects.toMatchObject({ reason: "busy" });

    const bad = fakes();
    const two = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: bad.factory });
    bad.sockets[0]?.open();
    bad.sockets[0]?.drop(4400);
    await expect(two).rejects.toMatchObject({ reason: "bad" });

    vi.useFakeTimers();
    try {
      const silent = fakes();
      const three = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: silent.factory });
      silent.sockets[0]?.open();
      const outcome = expect(three).rejects.toMatchObject({ reason: "timeout" });
      await vi.advanceTimersByTimeAsync(LIVE_CONNECT_TIMEOUT_MS);
      await outcome;
      expect(silent.sockets[0]?.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up after its reconnects, and ends the session; after Disconnect it doesn't", async () => {
    vi.useFakeTimers();
    try {
      const { sockets, factory } = fakes();
      const connecting = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: factory });
      sockets[0]?.open();
      sockets[0]?.daemon({ type: "welcome", token: "t" });
      sockets[0]?.daemon({ type: "state", state: { agent: "claude", project: "p1", log: [] } });
      const source = await connecting;
      expect(heldLiveSession()).toBe(source);
      const view = watch(source);
      sockets[0]?.drop(1006);
      for (let attempt = 0; attempt < LIVE_RECONNECTS; attempt++) {
        await vi.advanceTimersByTimeAsync(LIVE_RECONNECT_MS * 2 ** attempt);
        sockets.at(-1)?.drop(1006);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(view.state().session).toEqual({ agent: "claude", project: "p1", ended: true });
      expect(view.state().stop).toMatchObject({ reason: "error" });
      expect(heldLiveSession()).toBeNull();

      const again = fakes();
      const second = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: again.factory });
      again.sockets[0]?.open();
      again.sockets[0]?.daemon({ type: "welcome", token: "u" });
      const closed = await second;
      const updates = watch(closed).updates;
      closed.close?.();
      again.sockets[0]?.drop(1000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(again.sockets).toHaveLength(1);
      expect(updates).toEqual([]);
      expect(heldLiveSession()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the view, from the terminal's events", () => {
  async function paired() {
    const { sockets, factory } = fakes();
    const connecting = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: factory });
    const socket = sockets[0] as FakeSocket;
    socket.open();
    socket.daemon({ type: "welcome", token: "t" });
    const source = await connecting;
    return { socket, view: watch(source) };
  }
  const view = (event: unknown) => ({ type: "view", event });

  it("replays the ordered log with the session's agent and project, and starts each turn with its prompt", async () => {
    const { socket, view: watched } = await paired();
    socket.daemon({
      type: "state",
      state: {
        agent: "claude",
        project: "p1",
        log: [
          { type: "prompt", text: "Pick a vendor" },
          { type: "notice", text: "Kept on this device. Run `commons share` later." },
          { type: "memory", id: "e1", kind: "DecisionMade", text: "Recorded a decision" },
          { type: "stop", reason: "end_turn" },
          { type: "prompt", text: "Now the tests" },
        ],
      },
    });
    const items = watched.state().items;
    expect(watched.state().session).toEqual({ agent: "claude", project: "p1", ended: false });
    expect(items.map((item) => item.kind)).toEqual(["turn", "notice", "memory", "turn"]);
    expect(items[0]).toMatchObject({ kind: "turn", text: "Pick a vendor" });
    // Code marks written for the terminal are left out on the page.
    expect(items[1]).toMatchObject({
      kind: "notice",
      text: "Kept on this device. Run commons share later.",
    });
    // The second prompt started a new turn: no stop yet.
    expect(watched.state().stop).toBeNull();
  });

  it("marks a tool row failed when its card is rejected, and keeps plan entries it can show", async () => {
    const { socket, view: watched } = await paired();
    const row = {
      id: "t1",
      title: "Edit .env",
      kind: "edit",
      status: "pending",
      memory: false,
      locations: [{ path: "/repo/.env", line: null }],
      diffs: [],
      output: "",
    };
    socket.daemon(view({ type: "tool", row, isNew: true }));
    socket.daemon(
      view({
        type: "permission",
        card: {
          id: "t1",
          title: "Edit .env",
          options: [{ id: "no", name: "Reject once", kind: "reject_once" }],
          answer: { optionId: "no", by: "rule" },
        },
      }),
    );
    expect(watched.state().items[0]).toMatchObject({ kind: "tool", call: { status: "failed" } });
    socket.daemon(
      view({
        type: "plan",
        entries: [
          { content: "Read the handler", priority: "high", status: "completed" },
          { content: { not: "text" }, priority: "high", status: "pending" },
          { content: "Odd fields", priority: "urgent", status: "done" },
        ],
      }),
    );
    expect(watched.state().plan).toEqual([
      { content: "Read the handler", priority: "high", status: "completed" },
      { content: "Odd fields", priority: "medium", status: "pending" },
    ]);
  });

  it("updates the stop's digest when the digest comes after it, and shows handoffs", async () => {
    const { socket, view: watched } = await paired();
    socket.daemon(view({ type: "stop", reason: "end_turn" }));
    socket.daemon(
      view({ type: "handoff_draft", task: "t", done: "A", remaining: "B", recorded: true }),
    );
    socket.daemon(
      view({
        type: "digest",
        facts: 2,
        decisions: 1,
        tasksFinished: 1,
        text: "I learned 2 things",
      }),
    );
    expect(watched.state().stop?.digest).toEqual({ learned: 2, decided: 1, finished: 1 });
    expect(watched.state().items.at(-1)).toMatchObject({
      kind: "memory",
      action: { effect: "handedOff", text: "Recorded a handoff. Done: A. Remaining: B." },
    });
  });

  it("shows the choice that won, from the terminal or another tab, and from the log", async () => {
    const { socket, view: watched } = await paired();
    const share = {
      id: "share-1",
      text: "I made 1 decision. Share it with the project?",
      choices: [
        { id: "share", label: "Share all" },
        { id: "keep", label: "Keep on this device" },
      ],
    };
    socket.daemon({ type: "question", question: share });
    socket.daemon({ type: "question_closed", id: "share-1", choice: "keep" });
    expect(watched.state().items.at(-1)).toMatchObject({ kind: "permission", answer: "keep" });
    // After a reconnect, the log says how it ended.
    socket.daemon({
      type: "state",
      state: {
        agent: "claude",
        project: "p1",
        log: [{ type: "question", question: { ...share, id: "share-2" }, choice: "share" }],
      },
    });
    expect(watched.state().items.at(-1)).toMatchObject({
      kind: "permission",
      answer: "share",
      request: { id: "share-2", neutral: true, share: true },
    });
  });

  it("says a rule refused a tool call, and keeps saying so whatever its row says later", async () => {
    const { socket, view: watched } = await paired();
    const row = {
      id: "t1",
      title: "Edit .env",
      kind: "edit",
      status: "pending",
      memory: false,
      locations: [],
      diffs: [],
      output: "",
    };
    socket.daemon(view({ type: "tool", row, isNew: true }));
    socket.daemon(
      view({
        type: "permission",
        card: {
          id: "t1",
          title: "Edit .env",
          options: [{ id: "no", name: "Reject once", kind: "reject_once" }],
          answer: { optionId: "no", by: "rule", rule: "credential-files" },
        },
      }),
    );
    socket.daemon(
      view({ type: "tool", row: { ...row, title: "Edit .env (again)" }, isNew: false }),
    );
    socket.daemon(
      view({
        type: "notice",
        text: "The `credential-files` rule rejected: Edit .env.",
        about: "t1",
      }),
    );
    socket.daemon(view({ type: "notice", text: "Claimed a task." }));
    // One refusal is one row: the card goes, and the rule's words go on the tool's row.
    const items = watched.state().items;
    expect(items.map((item) => item.kind)).toEqual(["tool", "notice"]);
    expect(items[0]).toMatchObject({
      kind: "tool",
      call: {
        status: "failed",
        refused: "rule",
        note: "The credential-files rule rejected: Edit .env.",
      },
    });
    expect(items[1]).toMatchObject({ kind: "notice", text: "Claimed a task." });
  });
});

describe("how a question ended, and in what order its choices come", () => {
  it("says a question nobody answered wasn't, and puts keeping first", async () => {
    const { sockets, factory } = fakes();
    const connecting = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: factory });
    const socket = sockets[0] as FakeSocket;
    socket.open();
    socket.daemon({ type: "welcome", token: "t" });
    const watched = watch(await connecting);
    const share = {
      id: "share-1",
      text: "Share it with the project?",
      choices: [
        { id: "share", label: "Share all" },
        { id: "keep", label: "Keep on this device" },
      ],
    };
    socket.daemon({ type: "question", question: share });
    const card = watched.state().items.at(-1);
    expect(
      card?.kind === "permission" ? card.request.options.map((option) => option.id) : [],
    ).toEqual(["keep", "share"]);
    socket.daemon({ type: "question_closed", id: "share-1", choice: null });
    expect(watched.state().items.at(-1)).toMatchObject({ answer: "not-answered" });
    // An older terminal sends no choice: answered somewhere else.
    socket.daemon({ type: "question", question: { ...share, id: "share-2" } });
    socket.daemon({ type: "question_closed", id: "share-2" });
    expect(watched.state().items.at(-1)).toMatchObject({ answer: "answered-elsewhere" });
  });
});

describe("a rule's refusal, in either order", () => {
  it("is one row when the card and the note come before the tool's row", async () => {
    const { sockets, factory } = fakes();
    const connecting = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: factory });
    const socket = sockets[0] as FakeSocket;
    socket.open();
    socket.daemon({ type: "welcome", token: "t" });
    const watched = watch(await connecting);
    const view = (event: unknown) => ({ type: "view", event });
    socket.daemon(
      view({
        type: "permission",
        card: {
          id: "t1",
          title: "Edit .env",
          options: [{ id: "no", name: "Reject once", kind: "reject_once" }],
          answer: { optionId: "no", by: "rule" },
        },
      }),
    );
    socket.daemon(view({ type: "notice", text: "The rule rejected: Edit .env.", about: "t1" }));
    socket.daemon(
      view({
        type: "tool",
        row: {
          id: "t1",
          title: "Edit .env",
          kind: "edit",
          status: "pending",
          memory: false,
          locations: [],
          diffs: [],
          output: "",
        },
        isNew: true,
      }),
    );
    const items = watched.state().items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "tool",
      call: { refused: "rule", note: "The rule rejected: Edit .env." },
    });
  });
});

describe("a welcome after the connect timeout", () => {
  it("is ignored, and opens nothing more", async () => {
    vi.useFakeTimers();
    try {
      const { sockets, factory } = fakes();
      const connecting = connectDaemon({ port: 4000, code: "ABCD2345" }, { socket: factory });
      const outcome = expect(connecting).rejects.toMatchObject({ reason: "timeout" });
      sockets[0]?.open();
      await vi.advanceTimersByTimeAsync(LIVE_CONNECT_TIMEOUT_MS);
      await outcome;
      sockets[0]?.daemon({ type: "welcome", token: "late" });
      sockets[0]?.drop(1000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sockets).toHaveLength(1);
      expect(heldLiveSession()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
