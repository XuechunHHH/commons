// A terminal agent's session, from the Commons daemon's live view (LLD-03):
// `commons run claude` opens a WebSocket on 127.0.0.1 at a random port and
// prints the port and a one-time pairing code. The page connects only after
// the person types that line in, sends the code, and keeps the session token
// the daemon returns in memory, to reconnect after a drop. It answers
// permission cards and the daemon's questions only on a connection paired by
// code. The daemon's view events (apps/daemon/src/acp/view.ts) become the
// same session updates the screen shows for every source.

import type {
  MemoryAction,
  PermissionOption,
  PlanEntry,
  SessionUpdate,
  ShareDigest,
  StopReason,
  ToolCall,
  ToolContent,
  ToolKind,
} from "../../shared/session";
import type { SessionSource } from "./session";

/** The only address the daemon's live view binds (apps/daemon/src/live.ts LIVE_HOST). */
export const LIVE_HOST = "127.0.0.1";

/** The port and code a person copies from the terminal. */
export type LiveTarget = { port: number; code: string };

// The daemon's pairing alphabet: no 0, O, 1, I, or L.
const PAIRING_CODE = /\b([A-HJKMNP-Z2-9]{8})\b/;

/**
 * Reads the terminal's line, "Live view: ws://127.0.0.1:53124, pairing code
 * ABCD2345", or just "53124 ABCD2345". Returns null for anything else.
 */
export function parseLiveLine(text: string): LiveTarget | null {
  const upper = text.trim().toUpperCase();
  const port =
    /WS:\/\/127\.0\.0\.1:(\d{1,5})\b/.exec(upper)?.[1] ??
    /(?:^|\s)(\d{2,5})(?:\s|,|$)/.exec(upper)?.[1];
  const withoutUrl = upper.replace(/WS:\/\/\S+/, " ");
  const code = PAIRING_CODE.exec(withoutUrl)?.[1];
  const number = Number(port);
  if (code === undefined || !Number.isInteger(number) || number < 1 || number > 65_535) {
    return null;
  }
  return { port: number, code };
}

/** Why a connection to the daemon didn't work. The message is for the person. */
export class LiveError extends Error {
  override readonly name = "LiveError";
  constructor(
    readonly reason: "blocked" | "code" | "busy" | "closed",
    message: string,
  ) {
    super(message);
  }
}

/** The daemon's close codes (apps/daemon/src/live.ts CLOSE_CODES). */
const CLOSE = { unauthorized: 4401, tooMany: 4429 } as const;

/** How many times a dropped, paired connection tries to reconnect. */
export const LIVE_RECONNECTS = 3;

/** The wait before each reconnect, doubling each time. */
export const LIVE_RECONNECT_MS = 500;

/** The smallest part of a WebSocket the source uses, so tests can pass a fake. */
export type LiveSocket = {
  send(text: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: ((event: { code: number }) => void) | null;
};

const browserSocket = (url: string): LiveSocket => new WebSocket(url) as unknown as LiveSocket;

const BLOCKED =
  "The page couldn't reach your computer. Check that `commons run` is still running and that the port is right. If the browser asks to let this site reach devices on your local network, allow it. Some browsers refuse a hosted page's connection to your computer; then try another browser.";

/**
 * Pairs with the daemon and resolves with the live session, or rejects with
 * a LiveError. Updates that arrive before the screen starts listening wait.
 */
export function connectDaemon(
  target: LiveTarget,
  options: {
    socket?: (url: string) => LiveSocket;
    /** Called when the connection drops for good after it was paired. */
    onEnded?: (message: string) => void;
  } = {},
): Promise<SessionSource> {
  const open = options.socket ?? browserSocket;
  const url = `ws://${LIVE_HOST}:${target.port}`;
  let translator = new ViewTranslator();
  const buffered: SessionUpdate[] = [];
  let emit: ((update: SessionUpdate) => void) | null = null;
  let ws: LiveSocket | null = null;
  let token: string | null = null;
  let closedByUs = false;
  const deliver = (updates: SessionUpdate[]) => {
    for (const update of updates) {
      if (emit === null) {
        buffered.push(update);
      } else {
        emit(update);
      }
    }
  };
  // Whether the current socket is paired and open. An answer is sent only then.
  let paired = false;
  const send = (message: unknown): boolean => {
    if (!paired || ws === null) {
      return false;
    }
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  };
  const source: SessionSource = {
    label: "Live: an agent running in your terminal, through the Commons daemon.",
    live: true,
    daemon: true,
    shareNote:
      "The agent asks you whether to share what it wrote. Answer that card here, or in the terminal.",
    start(onUpdate) {
      emit = onUpdate;
      for (const update of buffered.splice(0)) {
        onUpdate(update);
      }
      return () => {
        emit = null;
        closedByUs = true;
        ws?.close();
      };
    },
    respond(request, option) {
      return send({ type: "answer", question: translator.questionFor(request), choice: option });
    },
    cancel() {
      send({ type: "cancel" });
    },
  };

  // One connection: authenticates with the code first, then with the session token.
  const attach = (first: boolean): Promise<void> =>
    new Promise((resolve, reject) => {
      const socket = open(url);
      ws = socket;
      let welcomed = false;
      socket.onopen = () => {
        socket.send(
          JSON.stringify(
            token === null ? { type: "pair", code: target.code } : { type: "hello", token },
          ),
        );
      };
      socket.onerror = () => undefined;
      socket.onmessage = (event) => {
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (!isObject(message)) {
            return;
          }
        } catch {
          return;
        }
        if (message.type === "welcome") {
          welcomed = true;
          paired = true;
          if (typeof message.token === "string") {
            token = message.token;
          }
          // A reconnect gets the whole view again, so the screen starts over.
          if (!first) {
            // The daemon resends its whole view, so a new translator reads it
            // from nothing, as the screen does.
            translator = new ViewTranslator();
            deliver([{ kind: "reset" }]);
          }
          resolve();
          return;
        }
        try {
          deliver(translator.translate(message));
        } catch {
          // A malformed frame from the daemon shows nothing, and the view goes on.
        }
      };
      socket.onclose = (event) => {
        paired = false;
        if (!welcomed) {
          reject(
            event.code === CLOSE.unauthorized
              ? new LiveError(
                  "code",
                  "That pairing code didn't work. Each code works once, and pairing pauses after five wrong tries, so copy the current line from the terminal.",
                )
              : event.code === CLOSE.tooMany
                ? new LiveError(
                    "busy",
                    "The daemon has too many connections waiting. Try again in a moment.",
                  )
                : new LiveError("blocked", BLOCKED),
          );
          return;
        }
        if (!closedByUs) {
          void reconnect();
        }
      };
    });

  const reconnect = async () => {
    for (let attempt = 0; attempt < LIVE_RECONNECTS; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, LIVE_RECONNECT_MS * 2 ** attempt));
      if (closedByUs) {
        return;
      }
      try {
        await attach(false);
        return;
      } catch {
        // Try again, then give up.
      }
    }
    const message = "The connection to your terminal closed. The session may have ended.";
    deliver([
      {
        kind: "stop",
        reason: "error",
        error: message,
        digest: { learned: 0, decided: 0, finished: 0 },
      },
    ]);
    options.onEnded?.(message);
  };

  return attach(true).then(() => source);
}

const TOOL_KINDS: readonly ToolKind[] = [
  "read",
  "edit",
  "search",
  "execute",
  "fetch",
  "think",
  "other",
];
const TOOL_STATUSES: readonly ToolCall["status"][] = [
  "pending",
  "in_progress",
  "completed",
  "failed",
];
const STOP_REASONS: readonly StopReason[] = [
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
];
const OPTION_KINDS: readonly PermissionOption["kind"][] = [
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
];

/** What each kind of event an agent writes does, for the share digest. */
const EFFECTS: Record<string, MemoryAction["effect"]> = {
  FactAdded: "learned",
  DecisionMade: "decided",
  Claimed: "claimed",
  Released: "released",
  HandedOff: "handedOff",
};

const PERMISSION_QUESTION = "permission-";

type Row = {
  id: string;
  title: string;
  kind: string;
  status: string;
  memory: boolean;
  locations: { path: string; line: number | null }[];
  diffs: { path: string; added: number; removed: number }[];
  output: string;
  input?: unknown;
};

type Card = {
  id: string;
  title: string;
  command?: string;
  paths?: string[];
  options: { id: string; name: string; kind: string }[];
  answer?: { optionId: string | null; by: string };
};

type Question = { id: string; text: string; choices: { id: string; label: string }[] };

const text = (value: unknown) => (typeof value === "string" ? value : "");
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function toolCall(row: Row): ToolCall {
  const command = isObject(row.input) ? text(row.input.command) : "";
  const content: ToolContent[] = [];
  if (row.output !== "" || command !== "") {
    content.push(
      command !== ""
        ? { type: "terminal", command, output: row.output }
        : { type: "text", text: row.output },
    );
  }
  for (const diff of row.diffs) {
    content.push({
      type: "text",
      text: `${diff.path}: ${diff.added} added, ${diff.removed} removed`,
    });
  }
  return {
    id: row.id,
    title: row.title === "" ? "Tool call" : row.title,
    kind: TOOL_KINDS.includes(row.kind as ToolKind) ? (row.kind as ToolKind) : "other",
    status: TOOL_STATUSES.includes(row.status as ToolCall["status"])
      ? (row.status as ToolCall["status"])
      : "pending",
    locations: row.locations.map((location) =>
      location.line === null
        ? { path: location.path }
        : { path: location.path, line: location.line },
    ),
    content,
  };
}

function cardRequest(card: Card): SessionUpdate {
  const detail = [card.command ?? "", ...(card.paths ?? [])]
    .filter((line) => line !== "")
    .join("\n");
  return {
    kind: "permission",
    request: {
      id: card.id,
      title: card.title,
      detail,
      options: card.options.map((option) => ({
        id: option.id,
        name: option.name,
        kind: OPTION_KINDS.includes(option.kind as PermissionOption["kind"])
          ? (option.kind as PermissionOption["kind"])
          : "reject_once",
      })),
    },
  };
}

/**
 * Turns the daemon's messages into session updates. It remembers which tool
 * rows and cards it has shown, so an update to one is a patch, and which
 * question a card answers.
 */
export class ViewTranslator {
  readonly #tools = new Set<string>();
  readonly #cards = new Map<string, string>();
  #digest: ShareDigest | null = null;
  #counted: ShareDigest = { learned: 0, decided: 0, finished: 0 };
  // The current turn's stop reason, once it stopped.
  #stopped: string | null = null;
  #memoryCount = 0;

  /** The daemon question a card's answer goes to. */
  questionFor(request: string): string {
    return this.#cards.get(request) ?? request;
  }

  translate(message: Record<string, unknown>): SessionUpdate[] {
    switch (message.type) {
      case "view":
        return isObject(message.event) ? this.#event(message.event) : [];
      case "state":
        return isObject(message.state) ? this.#snapshot(message.state) : [];
      case "question":
        return isObject(message.question) ? this.#question(message.question as Question) : [];
      case "question_closed":
        // Answered in the terminal, or no longer asked. Permission cards say how on their own.
        return typeof message.id === "string" &&
          !message.id.startsWith(PERMISSION_QUESTION) &&
          this.#cards.has(message.id)
          ? [{ kind: "answered", request: message.id, option: null }]
          : [];
      default:
        return [];
    }
  }

  #snapshot(state: Record<string, unknown>): SessionUpdate[] {
    const updates: SessionUpdate[] = [];
    if (Array.isArray(state.plan)) {
      updates.push({ kind: "plan", entries: state.plan as PlanEntry[] });
    }
    if (text(state.thinking) !== "") {
      updates.push({ kind: "thought", text: text(state.thinking) });
    }
    for (const row of Array.isArray(state.tools) ? (state.tools as Row[]) : []) {
      updates.push(...this.#tool(row));
    }
    for (const row of Array.isArray(state.memory) ? state.memory : []) {
      updates.push(...this.#memory(row as { id: string; kind: string; text: string }));
    }
    for (const card of Array.isArray(state.permissions) ? (state.permissions as Card[]) : []) {
      updates.push(...this.#card(card));
    }
    const messages = Array.isArray(state.messages) ? state.messages.map(text) : [];
    if (messages.length > 0) {
      updates.push({ kind: "message", text: messages.join("\n\n") });
    }
    if (typeof state.stopReason === "string") {
      updates.push(this.#stop(state.stopReason));
    }
    return updates;
  }

  #event(event: Record<string, unknown>): SessionUpdate[] {
    switch (event.type) {
      case "prompt":
        this.#digest = null;
        this.#counted = { learned: 0, decided: 0, finished: 0 };
        this.#stopped = null;
        return [{ kind: "prompt", text: text(event.text) }];
      case "message_chunk":
        return [{ kind: "message", text: text(event.text) }];
      case "thought_chunk":
        return [{ kind: "thought", text: text(event.text) }];
      case "plan":
        return Array.isArray(event.entries)
          ? [{ kind: "plan", entries: event.entries as PlanEntry[] }]
          : [];
      case "tool":
        return isObject(event.row) ? this.#tool(event.row as Row) : [];
      case "memory":
        return this.#memory(event as { id: string; kind: string; text: string });
      case "permission":
        return isObject(event.card) ? this.#card(event.card as Card) : [];
      case "notice":
        return [this.#note(text(event.text))];
      case "handoff_draft":
        return [
          this.#note(
            event.recorded === true
              ? `Recorded a handoff. Done: ${text(event.done)} Remaining: ${text(event.remaining)}`
              : `Steps are still pending. Done: ${text(event.done)} Remaining: ${text(event.remaining)}`,
            event.recorded === true ? "handedOff" : "other",
          ),
        ];
      case "digest":
        this.#digest = {
          learned: Number(event.facts) || 0,
          decided: Number(event.decisions) || 0,
          finished: Number(event.tasksFinished) || 0,
        };
        // The digest comes after the stop, so the stop is shown again with it.
        return this.#stopped === null ? [] : [this.#stop(this.#stopped)];
      case "stop":
        return [this.#stop(text(event.reason))];
      default:
        return [];
    }
  }

  #stop(reason: string): SessionUpdate {
    this.#stopped = reason;
    return {
      kind: "stop",
      reason: STOP_REASONS.includes(reason as StopReason) ? (reason as StopReason) : "end_turn",
      // The daemon's digest once it came; before that, or in a snapshot,
      // what this turn's memory rows add up to.
      digest: this.#digest ?? this.#counted,
    };
  }

  #tool(row: Row): SessionUpdate[] {
    // A call to Commons' own tools shows as its memory action instead.
    if (row.memory) {
      return [];
    }
    const call = toolCall(row);
    if (this.#tools.has(row.id)) {
      const { id: _id, ...patch } = call;
      return [{ kind: "tool_call_update", id: row.id, patch }];
    }
    this.#tools.add(row.id);
    return [{ kind: "tool_call", call }];
  }

  #memory(row: { id: string; kind: string; text: string }): SessionUpdate[] {
    const effect = EFFECTS[text(row.kind)] ?? "other";
    if (effect === "learned" || effect === "decided") {
      this.#counted = { ...this.#counted, [effect]: this.#counted[effect] + 1 };
    }
    return [
      {
        kind: "memory",
        action: {
          id: `memory-${text(row.id)}`,
          text: text(row.text),
          link: null,
          effect,
        },
      },
    ];
  }

  #note(note: string, effect: MemoryAction["effect"] = "other"): SessionUpdate {
    this.#memoryCount += 1;
    return {
      kind: "memory",
      action: { id: `note-${this.#memoryCount}`, text: note, link: null, effect },
    };
  }

  // A permission card, new or answered. Its question goes to the daemon as
  // `permission-<tool call id>`.
  #card(card: Card): SessionUpdate[] {
    const known = this.#cards.has(card.id);
    this.#cards.set(card.id, `${PERMISSION_QUESTION}${card.id}`);
    const updates: SessionUpdate[] = known ? [] : [cardRequest(card)];
    if (card.answer !== undefined) {
      updates.push({
        kind: "answered",
        request: card.id,
        option: card.answer.by === "cancelled" ? "closed" : card.answer.optionId,
      });
    }
    return updates;
  }

  // The daemon's other questions, such as "Share these items with the
  // project?", become cards with one button per choice.
  #question(question: Question): SessionUpdate[] {
    if (question.id.startsWith(PERMISSION_QUESTION) || this.#cards.has(question.id)) {
      return [];
    }
    this.#cards.set(question.id, question.id);
    const [first, ...rest] = question.text.split("\n");
    return [
      {
        kind: "permission",
        request: {
          id: question.id,
          title: first ?? "",
          detail: rest.map((line) => line.trim()).join("\n"),
          options: question.choices.map((choice, index) => ({
            id: choice.id,
            name: choice.label,
            kind: index === 0 ? "allow_once" : "reject_once",
          })),
        },
      },
    ];
  }
}
