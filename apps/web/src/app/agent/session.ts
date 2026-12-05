// The live agent view's data: session updates shaped like the Agent Client
// Protocol's (plan, thought and message chunks, tool calls and their
// updates, permission requests, and the stop reason), plus Commons' own
// memory actions. One reducer turns the stream into what the screen shows.
//
// STUB for LLD-03: the daemon will stream a real agent's updates to the
// page. Until it exists, `SessionSource` has one implementation, a recorded
// example that the screen labels as an example, which writes nothing.

/** A plan step, as ACP's plan entries. */
export type PlanEntry = {
  content: string;
  priority: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed";
};

/** A tool call's kind, as ACP's tool kinds. */
export type ToolKind = "read" | "edit" | "search" | "execute" | "fetch" | "think" | "other";

/** What a tool call shows inline. */
export type ToolContent =
  | { type: "diff"; path: string; oldText: string; newText: string }
  | { type: "terminal"; command: string; output: string }
  | { type: "text"; text: string };

/** A tool call. */
export type ToolCall = {
  id: string;
  title: string;
  kind: ToolKind;
  status: "pending" | "in_progress" | "completed" | "failed";
  locations: { path: string; line?: number }[];
  content: ToolContent[];
};

/** A call to one of Commons' own tools, linked into the project. */
export type MemoryAction = {
  id: string;
  text: string;
  link: { kind: "decision" | "task" | "fact"; title: string } | null;
  /** What the action did, so the share digest can be checked against the rows. */
  effect: "claimed" | "released" | "handedOff" | "learned" | "decided" | "finished";
};

/** An ACP permission option. */
export type PermissionOption = {
  id: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
};

/** A question the agent asks before acting. */
export type PermissionRequest = {
  id: string;
  title: string;
  detail: string;
  options: PermissionOption[];
};

/** What the agent offers to share when its turn ends. */
export type ShareDigest = { learned: number; decided: number; finished: number };

/** One update in the stream. */
export type SessionUpdate =
  | { kind: "plan"; entries: PlanEntry[] }
  | { kind: "thought"; text: string }
  | { kind: "message"; text: string }
  | { kind: "tool_call"; call: ToolCall }
  | { kind: "tool_call_update"; id: string; patch: Partial<Omit<ToolCall, "id">> }
  | { kind: "memory"; action: MemoryAction }
  | { kind: "permission"; request: PermissionRequest }
  | { kind: "stop"; reason: "end_turn" | "cancelled"; digest: ShareDigest };

/** One row of the timeline: a tool call, a memory action, or a permission card. */
export type SessionItem =
  | { kind: "tool"; call: ToolCall }
  | { kind: "memory"; action: MemoryAction }
  | { kind: "permission"; request: PermissionRequest; answer: string | null };

/** What the screen shows. */
export type SessionState = {
  plan: PlanEntry[];
  thought: string;
  message: string;
  items: SessionItem[];
  stop: { reason: "end_turn" | "cancelled"; digest: ShareDigest } | null;
};

/** A session with nothing in it yet. */
export const EMPTY_SESSION: SessionState = {
  plan: [],
  thought: "",
  message: "",
  items: [],
  stop: null,
};

/** Applies one update. The plan is replaced whole, as ACP sends it. */
export function reduceSession(state: SessionState, update: SessionUpdate): SessionState {
  switch (update.kind) {
    case "plan":
      return { ...state, plan: update.entries };
    case "thought":
      return { ...state, thought: state.thought + update.text };
    case "message":
      return { ...state, message: state.message + update.text };
    case "tool_call":
      return { ...state, items: [...state.items, { kind: "tool", call: update.call }] };
    case "tool_call_update":
      return {
        ...state,
        items: state.items.map((item) =>
          item.kind === "tool" && item.call.id === update.id
            ? { kind: "tool", call: { ...item.call, ...update.patch } }
            : item,
        ),
      };
    case "memory":
      return { ...state, items: [...state.items, { kind: "memory", action: update.action }] };
    case "permission":
      return {
        ...state,
        items: [...state.items, { kind: "permission", request: update.request, answer: null }],
      };
    case "stop":
      return { ...state, stop: { reason: update.reason, digest: update.digest } };
  }
}

/** What the memory rows add up to: the digest a session should offer to share. */
export function digestOf(state: SessionState): ShareDigest {
  const count = (effect: MemoryAction["effect"]) =>
    state.items.filter((item) => item.kind === "memory" && item.action.effect === effect).length;
  return { learned: count("learned"), decided: count("decided"), finished: count("finished") };
}

/** Records the person's answer to a permission card. */
export function answerPermission(
  state: SessionState,
  request: string,
  option: string,
): SessionState {
  return {
    ...state,
    items: state.items.map((item) =>
      item.kind === "permission" && item.request.id === request
        ? { ...item, answer: option }
        : item,
    ),
  };
}

/** Where a session's updates come from. LLD-03's daemon provides the live one. */
export type SessionSource = {
  /** Shown above the view, so a person always knows what they are watching. */
  label: string;
  /** False for anything that isn't a real agent running now. */
  live: boolean;
  start(onUpdate: (update: SessionUpdate) => void): () => void;
  respond(request: string, option: string): void;
  cancel(): void;
};

type Scripted = { delayMs: number; update: SessionUpdate } | { waitFor: string };

const PERMISSION_ID = "run-tests";

const PERMISSION_OPTIONS: PermissionOption[] = [
  { id: "allow-once", name: "Allow once", kind: "allow_once" },
  { id: "allow-always", name: "Allow always", kind: "allow_always" },
  { id: "reject-once", name: "Reject once", kind: "reject_once" },
  { id: "reject-always", name: "Reject always", kind: "reject_always" },
];

const plan = (statuses: PlanEntry["status"][]): SessionUpdate => ({
  kind: "plan",
  entries: [
    { content: "Read the webhook handler", priority: "high", status: statuses[0] ?? "pending" },
    { content: "Find why handlers time out", priority: "high", status: statuses[1] ?? "pending" },
    {
      content: "Acknowledge first, process from a queue",
      priority: "medium",
      status: statuses[2] ?? "pending",
    },
    { content: "Record what was learned", priority: "low", status: statuses[3] ?? "pending" },
  ],
});

/** The recorded example: an agent fixing webhook retries in the sample project. */
export const EXAMPLE_SCRIPT: Scripted[] = [
  { delayMs: 300, update: plan(["in_progress"]) },
  {
    delayMs: 400,
    update: {
      kind: "thought",
      text: "The brief says webhook retries are open and nobody has claimed them. ",
    },
  },
  {
    delayMs: 300,
    update: {
      kind: "memory",
      action: {
        id: "m1",
        text: "Claimed Webhook retries, until 3 PM",
        link: { kind: "task", title: "Webhook retries" },
        effect: "claimed",
      },
    },
  },
  {
    delayMs: 300,
    update: {
      kind: "tool_call",
      call: {
        id: "t1",
        title: "Read billing/webhooks/handler.ts",
        kind: "read",
        status: "in_progress",
        locations: [{ path: "billing/webhooks/handler.ts", line: 42 }],
        content: [],
      },
    },
  },
  { delayMs: 500, update: { kind: "tool_call_update", id: "t1", patch: { status: "completed" } } },
  { delayMs: 200, update: plan(["completed", "in_progress"]) },
  {
    delayMs: 300,
    update: {
      kind: "thought",
      text: "The handler sends the receipt email before it answers Stripe, so a slow email makes Stripe retry.",
    },
  },
  {
    delayMs: 300,
    update: {
      kind: "tool_call",
      call: {
        id: "t2",
        title: "Count timeouts in yesterday's webhook log",
        kind: "execute",
        status: "in_progress",
        locations: [],
        content: [
          {
            type: "terminal",
            command: "grep -c timeout logs/webhooks-2026-12-03.log",
            output: "212",
          },
        ],
      },
    },
  },
  { delayMs: 500, update: { kind: "tool_call_update", id: "t2", patch: { status: "completed" } } },
  {
    delayMs: 300,
    update: {
      kind: "memory",
      action: {
        id: "m2",
        text: "Recorded a fact: our handler timed out on 2% of invoice.paid events",
        link: { kind: "fact", title: "Webhook timeouts" },
        effect: "learned",
      },
    },
  },
  {
    delayMs: 250,
    update: {
      kind: "memory",
      action: {
        id: "m2b",
        text: "Recorded a fact: Stripe retries a failed webhook for up to 3 days",
        link: { kind: "fact", title: "Stripe retries" },
        effect: "learned",
      },
    },
  },
  {
    delayMs: 250,
    update: {
      kind: "memory",
      action: {
        id: "m2c",
        text: "Recorded a fact: every webhook event has an id that marks a duplicate",
        link: { kind: "fact", title: "Webhook event ids" },
        effect: "learned",
      },
    },
  },
  { delayMs: 200, update: plan(["completed", "completed", "in_progress"]) },
  {
    delayMs: 300,
    update: {
      kind: "tool_call",
      call: {
        id: "t3",
        title: "Edit billing/webhooks/handler.ts",
        kind: "edit",
        status: "in_progress",
        locations: [{ path: "billing/webhooks/handler.ts", line: 44 }],
        content: [
          {
            type: "diff",
            path: "billing/webhooks/handler.ts",
            oldText: "await sendReceipt(invoice);\nreturn ok();",
            newText: "await queue.push({ eventId: event.id, invoice });\nreturn ok();",
          },
        ],
      },
    },
  },
  { delayMs: 500, update: { kind: "tool_call_update", id: "t3", patch: { status: "completed" } } },
  {
    delayMs: 300,
    update: {
      kind: "permission",
      request: {
        id: PERMISSION_ID,
        title: "Run the webhook tests?",
        detail: "npm test -w billing/webhooks",
        options: PERMISSION_OPTIONS,
      },
    },
  },
  { waitFor: PERMISSION_ID },
  {
    delayMs: 300,
    update: {
      kind: "tool_call",
      call: {
        id: "t4",
        title: "Run the webhook tests",
        kind: "execute",
        status: "in_progress",
        locations: [],
        content: [
          {
            type: "terminal",
            command: "npm test -w billing/webhooks",
            output: "✓ acknowledges before processing\n✓ ignores a duplicate event id\n2 passed",
          },
        ],
      },
    },
  },
  { delayMs: 600, update: { kind: "tool_call_update", id: "t4", patch: { status: "completed" } } },
  {
    delayMs: 300,
    update: {
      kind: "memory",
      action: {
        id: "m3",
        text: "Recorded a decision: acknowledge webhooks at once, then process them from a queue",
        link: { kind: "decision", title: "Acknowledge webhooks at once" },
        effect: "decided",
      },
    },
  },
  {
    delayMs: 250,
    update: {
      kind: "memory",
      action: {
        id: "m4",
        text: "Finished Webhook retries, with a handoff: alert when one event fails 6 times",
        link: { kind: "task", title: "Webhook retries" },
        effect: "finished",
      },
    },
  },
  { delayMs: 200, update: plan(["completed", "completed", "completed", "completed"]) },
  {
    delayMs: 300,
    update: {
      kind: "message",
      text: "Webhooks are now acknowledged at once and processed from a queue, and duplicate events are ignored by id.",
    },
  },
  {
    delayMs: 300,
    update: { kind: "stop", reason: "end_turn", digest: { learned: 3, decided: 1, finished: 1 } },
  },
];

/** The recorded example as a source. It replays the script, pausing at the permission card. */
export function exampleSession(script: Scripted[] = EXAMPLE_SCRIPT): SessionSource {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let index = 0;
  let waiting: string | null = null;
  let emit: ((update: SessionUpdate) => void) | null = null;
  const step = () => {
    const next = script[index];
    if (next === undefined || emit === null) {
      return;
    }
    if ("waitFor" in next) {
      waiting = next.waitFor;
      return;
    }
    timer = setTimeout(() => {
      index++;
      emit?.(next.update);
      step();
    }, next.delayMs);
  };
  return {
    label: "Recorded example. Not a live agent, and nothing is written to the project.",
    live: false,
    start(onUpdate) {
      emit = onUpdate;
      index = 0;
      step();
      return () => {
        emit = null;
        clearTimeout(timer);
      };
    },
    respond(request) {
      if (waiting === request) {
        waiting = null;
        index++;
        step();
      }
    },
    cancel() {
      clearTimeout(timer);
      // Nothing is shared after a stop, so the digest offers nothing.
      const digest = { learned: 0, decided: 0, finished: 0 };
      emit?.({ kind: "stop", reason: "cancelled", digest });
      emit = null;
    },
  };
}
