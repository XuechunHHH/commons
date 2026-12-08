// A terminal agent's session, from the live view of `commons run` (LLD-03):
// it opens a WebSocket on 127.0.0.1 at a random port and prints the port and
// a one-time pairing code. The page connects only after the person pastes
// that line in, sends the code, and keeps the session token it gets back in
// memory, to reconnect after a drop. It answers permission cards and
// questions only on a connection paired by code. The view events
// (apps/daemon/src/acp/view.ts) become the same session updates the screen
// shows for every source.
//
// The session outlives the screen: leaving the Agent tab keeps the
// connection and the view, and coming back shows them again. Only
// Disconnect, or the terminal ending, closes it.

import {
  LIVE_AUTH_TIMEOUT_MS,
  LIVE_CLOSE_CODES,
  LIVE_HOST,
  MAX_PAIRING_ATTEMPTS,
  PAIRING_ALPHABET,
  PAIRING_LENGTH,
} from "@commons/core";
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
import {
  EMPTY_SESSION,
  NOT_ANSWERED,
  reduceSession,
  type SessionSource,
  type SessionState,
} from "./session";

/** The port and code a person copies from the terminal. */
export type LiveTarget = { port: number; code: string };

const PAIRING_CODE = new RegExp(`\\b([${PAIRING_ALPHABET}]{${PAIRING_LENGTH}})\\b`);

/**
 * Reads the terminal's line, "Live view: ws://127.0.0.1:53124, pairing code
 * ABCD2345", or just "53124 ABCD2345". Returns null for anything else.
 */
export function parseLiveLine(text: string): LiveTarget | null {
  const upper = text.trim().toUpperCase();
  const port =
    /WS:\/\/127\.0\.0\.1:(\d{1,5})\b/.exec(upper)?.[1] ??
    /(?:^|\s)(\d{1,5})(?:\s|,|$)/.exec(upper)?.[1];
  const withoutUrl = upper.replace(/WS:\/\/\S+/, " ");
  const code = PAIRING_CODE.exec(withoutUrl)?.[1];
  const number = Number(port);
  if (code === undefined || !Number.isInteger(number) || number < 1 || number > 65_535) {
    return null;
  }
  return { port: number, code };
}

/** Why a connection didn't work. The message is for the person. */
export class LiveError extends Error {
  override readonly name = "LiveError";
  constructor(
    readonly reason: "blocked" | "code" | "busy" | "bad" | "timeout",
    message: string,
  ) {
    super(message);
  }
}

/** How many times a dropped, paired connection tries to reconnect. */
export const LIVE_RECONNECTS = 3;

/** The wait before each reconnect, doubling each time. */
export const LIVE_RECONNECT_MS = 500;

/** How long the page waits for `commons run` to accept the code: its own limit, and a margin. */
export const LIVE_CONNECT_TIMEOUT_MS = LIVE_AUTH_TIMEOUT_MS + 2_000;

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

const MESSAGES = {
  blocked:
    "The page couldn't reach your computer. Check that commons run is still running in your terminal and that the port is right. If the browser asks to let this site reach devices on your local network, allow it. If it still refuses, try another browser.",
  code: `That pairing code didn't work. Copy the newest Live view line from the terminal: each code works once. After ${MAX_PAIRING_ATTEMPTS} wrong codes, pairing pauses and the terminal says for how long; wait until then and try again.`,
  busy: "commons run has too many connections waiting. Try again in a moment.",
  bad: "commons run didn't understand the page. Reload the page and try again.",
  timeout:
    "Nothing answered on that port in time. Check the port in the Live view line, and that commons run is still running.",
  ended: "The connection to your terminal closed. The session may have ended.",
} as const;

/** The live session this tab is connected to, kept while the person moves between screens. */
let held: SessionSource | null = null;

/** The terminal session this tab holds, if any. */
export function heldLiveSession(): SessionSource | null {
  return held;
}

/** Pairs with `commons run` and resolves with the live session, or rejects with a LiveError. */
export function connectDaemon(
  target: LiveTarget,
  options: { socket?: (url: string) => LiveSocket } = {},
): Promise<SessionSource> {
  const open = options.socket ?? browserSocket;
  const url = `ws://${LIVE_HOST}:${target.port}`;
  let translator = new ViewTranslator();
  // The source keeps the view itself, so a screen that comes back shows it again.
  let state: SessionState = EMPTY_SESSION;
  const listeners = new Set<(update: SessionUpdate) => void>();
  let ws: LiveSocket | null = null;
  let token: string | null = null;
  let closedByUs = false;
  const deliver = (updates: SessionUpdate[]) => {
    for (const update of updates) {
      state = reduceSession(state, update);
      for (const listener of listeners) {
        listener(update);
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
    label: "Live: an agent in your terminal.",
    live: true,
    daemon: true,
    shareNote: "",
    start(onUpdate) {
      listeners.add(onUpdate);
      return () => {
        listeners.delete(onUpdate);
      };
    },
    snapshot: () => state,
    respond(request, option) {
      const sent = send({
        type: "answer",
        question: translator.questionFor(request),
        choice: option,
      });
      if (sent) {
        deliver([{ kind: "answered", request, option }]);
      }
      return sent;
    },
    cancel() {
      send({ type: "cancel" });
    },
    close() {
      closedByUs = true;
      paired = false;
      ws?.close();
      if (held === source) {
        held = null;
      }
    },
  };

  // One connection: authenticates with the code first, then with the session token.
  const attach = (first: boolean): Promise<void> =>
    new Promise((resolve, reject) => {
      const socket = open(url);
      ws = socket;
      let welcomed = false;
      let settled = false;
      const fail = (error: LiveError) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      };
      const timer = setTimeout(() => {
        fail(new LiveError("timeout", MESSAGES.timeout));
        socket.close();
      }, LIVE_CONNECT_TIMEOUT_MS);
      socket.onopen = () => {
        socket.send(
          JSON.stringify(
            token === null ? { type: "pair", code: target.code } : { type: "hello", token },
          ),
        );
      };
      socket.onerror = () => undefined;
      socket.onmessage = (event) => {
        let message: unknown;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (!isObject(message)) {
          return;
        }
        if (message.type === "welcome") {
          // A welcome after the timeout gave up is too late: this attempt is over.
          if (settled) {
            return;
          }
          welcomed = true;
          settled = true;
          clearTimeout(timer);
          paired = true;
          if (typeof message.token === "string") {
            token = message.token;
          }
          if (!first) {
            // The whole view comes again, so a new translator reads it from
            // nothing, as the view starts over.
            translator = new ViewTranslator();
            deliver([{ kind: "reset" }]);
          }
          resolve();
          return;
        }
        try {
          deliver(translator.translate(message));
        } catch {
          // A malformed frame shows nothing, and the view goes on.
        }
      };
      socket.onclose = (event) => {
        paired = false;
        if (!welcomed) {
          fail(
            event.code === LIVE_CLOSE_CODES.unauthorized
              ? new LiveError("code", MESSAGES.code)
              : event.code === LIVE_CLOSE_CODES.tooMany
                ? new LiveError("busy", MESSAGES.busy)
                : event.code === LIVE_CLOSE_CODES.badMessage
                  ? new LiveError("bad", MESSAGES.bad)
                  : new LiveError("blocked", MESSAGES.blocked),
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
    if (closedByUs) {
      return;
    }
    deliver([
      {
        kind: "stop",
        reason: "error",
        error: MESSAGES.ended,
        digest: { learned: 0, decided: 0, finished: 0 },
      },
      ...(state.session === undefined
        ? []
        : [{ kind: "session" as const, ...state.session, ended: true as const }]),
    ]);
    if (held === source) {
      held = null;
    }
  };

  return attach(true).then(() => {
    // One terminal session per tab: a new one replaces the one before.
    if (held !== null && held !== source) {
      held.close?.();
    }
    held = source;
    return source;
  });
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

/** The share question's id prefix (apps/daemon/src/acp/session.ts `nextId("share")`). */
const SHARE_QUESTION = "share-";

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
  truncated?: unknown;
  pathsOmitted?: unknown;
};

type Question = { id: string; text: string; choices: { id: string; label: string }[] };

const text = (value: unknown) => (typeof value === "string" ? value : "");
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

// The id of a rule's note shown on its own, until its tool's row arrives.
const ruleNoteId = (tool: string) => `rule-note-${tool}`;

// Ends a fragment with a period, so "Done: A. Remaining: B." reads as two sentences.
const sentence = (fragment: string): string =>
  fragment === "" || /[.!?]$/.test(fragment) ? fragment : `${fragment}.`;

// The choice that keeps things on this device comes first (tenet 2, private by default).
function keepFirst(options: PermissionOption[]): PermissionOption[] {
  return [...options].sort((a, b) => Number(b.id === "keep") - Number(a.id === "keep"));
}

const PRIORITIES: readonly PlanEntry["priority"][] = ["high", "medium", "low"];
const PLAN_STATUSES: readonly PlanEntry["status"][] = ["pending", "in_progress", "completed"];

// Plan entries as the screen can show them: text, and a priority and status it knows.
function planEntries(value: unknown): PlanEntry[] {
  return list(value).flatMap((entry) => {
    if (!isObject(entry) || text(entry.content) === "") {
      return [];
    }
    return [
      {
        content: text(entry.content),
        priority: PRIORITIES.includes(entry.priority as PlanEntry["priority"])
          ? (entry.priority as PlanEntry["priority"])
          : "medium",
        status: PLAN_STATUSES.includes(entry.status as PlanEntry["status"])
          ? (entry.status as PlanEntry["status"])
          : "pending",
      },
    ];
  });
}

function toolCall(row: Row): ToolCall {
  const command = isObject(row.input) ? text(row.input.command) : "";
  const output = text(row.output);
  const content: ToolContent[] = [];
  if (output !== "" || command !== "") {
    content.push(
      command !== "" ? { type: "terminal", command, output } : { type: "text", text: output },
    );
  }
  for (const diff of list(row.diffs) as Row["diffs"]) {
    if (!isObject(diff)) {
      continue;
    }
    content.push({
      type: "text",
      text: `${diff.path}: ${diff.added} added, ${diff.removed} removed`,
    });
  }
  return {
    id: row.id,
    title: text(row.title) === "" ? "Tool call" : text(row.title),
    kind: TOOL_KINDS.includes(row.kind as ToolKind) ? (row.kind as ToolKind) : "other",
    status: TOOL_STATUSES.includes(row.status as ToolCall["status"])
      ? (row.status as ToolCall["status"])
      : "pending",
    locations: (list(row.locations) as Row["locations"])
      .filter((location) => isObject(location) && text(location.path) !== "")
      .map((location) =>
        typeof location.line === "number"
          ? { path: location.path, line: location.line }
          : { path: location.path },
      ),
    content,
  };
}

function cardRequest(card: Card): SessionUpdate {
  const omitted = typeof card.pathsOmitted === "number" ? card.pathsOmitted : 0;
  const detail = [
    text(card.command),
    ...list(card.paths).map(text),
    ...(omitted > 0 ? [`and ${omitted} more ${omitted === 1 ? "file" : "files"}`] : []),
  ]
    .filter((line) => line !== "")
    .join("\n");
  return {
    kind: "permission",
    request: {
      id: card.id,
      title: text(card.title),
      detail,
      ...(card.truncated === true || omitted > 0 ? { truncated: true as const } : {}),
      options: (list(card.options) as Card["options"]).filter(isObject).map((option) => ({
        id: text(option.id),
        name: text(option.name),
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
  readonly #refused = new Map<string, NonNullable<ToolCall["refused"]>>();
  // What a rule answered, and what it said, by tool call, to fold into its row.
  readonly #ruleAnswers = new Map<string, string>();
  readonly #ruleNotes = new Map<string, string>();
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
        // Answered here, in the terminal, or in another tab, with the choice
        // that won, or not answered at all. Permission cards say how on their own.
        return typeof message.id === "string" &&
          !message.id.startsWith(PERMISSION_QUESTION) &&
          this.#cards.has(message.id)
          ? [
              {
                kind: "answered",
                request: message.id,
                // A terminal that says how it ended sends the choice, or null
                // when nobody chose; an older one sends no choice at all.
                option:
                  typeof message.choice === "string"
                    ? message.choice
                    : "choice" in message
                      ? NOT_ANSWERED
                      : null,
              },
            ]
          : [];
      default:
        return [];
    }
  }

  #snapshot(state: Record<string, unknown>): SessionUpdate[] {
    const updates: SessionUpdate[] = [];
    if (text(state.agent) !== "" && text(state.project) !== "") {
      updates.push({ kind: "session", agent: text(state.agent), project: text(state.project) });
    }
    // The ordered log of view events, when `commons run` keeps one: it
    // replays the session as it happened, notices and turns included.
    if (Array.isArray(state.log)) {
      for (const event of state.log) {
        if (isObject(event)) {
          updates.push(...this.#event(event));
        }
      }
      return updates;
    }
    updates.push({ kind: "plan", entries: planEntries(state.plan) });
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
        return [{ kind: "plan", entries: planEntries(event.entries) }];
      case "tool":
        return isObject(event.row) ? this.#tool(event.row as Row) : [];
      case "memory":
        return this.#memory({ id: text(event.id), kind: text(event.kind), text: text(event.text) });
      case "permission":
        return isObject(event.card) ? this.#card(event.card as Card) : [];
      case "notice": {
        // Notices are written for the terminal; on the page, code marks are left out.
        const note = text(event.text).replaceAll("`", "");
        const about = text(event.about);
        // A rule's explanation goes on the row of the tool call it refused.
        if (about !== "" && this.#refused.get(about) === "rule") {
          this.#ruleNotes.set(about, note);
          if (this.#tools.has(about)) {
            return [{ kind: "tool_call_update", id: about, patch: { note } }];
          }
          // No row yet: the note shows on its own until the row arrives.
          return [{ kind: "notice", id: ruleNoteId(about), text: note }];
        }
        return [this.#notice(note)];
      }
      case "handoff_draft":
        return event.recorded === true
          ? [
              this.#handoff(
                `Recorded a handoff. Done: ${sentence(text(event.done))} Remaining: ${sentence(text(event.remaining))}`,
              ),
            ]
          : [
              this.#notice(
                `Steps are still pending. Done: ${sentence(text(event.done))} Remaining: ${sentence(text(event.remaining))}`,
              ),
            ];
      case "question": {
        // A question from the log: the card, and how it ended.
        if (!isObject(event.question)) {
          return [];
        }
        const updates = this.#question(event.question as Question);
        const id = text((event.question as Question).id);
        const choice = typeof event.choice === "string" ? event.choice : NOT_ANSWERED;
        return this.#cards.has(id) && !id.startsWith(PERMISSION_QUESTION)
          ? [...updates, { kind: "answered", request: id, option: choice }]
          : updates;
      }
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
    const id = text(row.id);
    const refused = this.#refused.get(id);
    const note = this.#ruleNotes.get(id);
    // A refused call never runs, whatever later updates to its row say.
    const call: ToolCall =
      refused === undefined
        ? toolCall(row)
        : { ...toolCall(row), status: "failed", refused, ...(note === undefined ? {} : { note }) };
    if (this.#tools.has(row.id)) {
      const { id: _id, ...patch } = call;
      return [{ kind: "tool_call_update", id: row.id, patch }];
    }
    this.#tools.add(row.id);
    const updates: SessionUpdate[] = [{ kind: "tool_call", call }];
    // The card and the note came first: now that the row is here, they fold into it.
    const ruled = this.#ruleAnswers.get(id);
    if (ruled !== undefined) {
      updates.push({ kind: "answered", request: id, option: ruled, by: "rule" });
    }
    if (note !== undefined) {
      updates.push({ kind: "drop", id: ruleNoteId(id) });
    }
    return updates;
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

  #notice(note: string): SessionUpdate {
    this.#memoryCount += 1;
    return { kind: "notice", id: `notice-${this.#memoryCount}`, text: note };
  }

  #handoff(note: string): SessionUpdate {
    this.#memoryCount += 1;
    return {
      kind: "memory",
      action: { id: `handoff-${this.#memoryCount}`, text: note, link: null, effect: "handedOff" },
    };
  }

  // A permission card, new or answered. Its question goes to the daemon as
  // `permission-<tool call id>`.
  #card(card: Card): SessionUpdate[] {
    if (text(card.id) === "") {
      return [];
    }
    const known = this.#cards.has(card.id);
    this.#cards.set(card.id, `${PERMISSION_QUESTION}${card.id}`);
    const updates: SessionUpdate[] = known ? [] : [cardRequest(card)];
    if (isObject(card.answer)) {
      const optionId = typeof card.answer.optionId === "string" ? card.answer.optionId : null;
      const byRule = card.answer.by === "rule";
      if (byRule && optionId !== null) {
        this.#ruleAnswers.set(card.id, optionId);
      }
      updates.push({
        kind: "answered",
        request: card.id,
        option: card.answer.by === "cancelled" ? "closed" : optionId,
        ...(byRule ? { by: "rule" as const } : {}),
      });
      // A refused or withdrawn request never runs, so its tool row says why.
      const kind = (list(card.options) as Card["options"]).find(
        (option) => isObject(option) && option.id === optionId,
      )?.kind;
      const refused: ToolCall["refused"] =
        card.answer.by === "cancelled"
          ? "withdrawn"
          : kind === "reject_once" || kind === "reject_always"
            ? byRule
              ? "rule"
              : "person"
            : undefined;
      if (refused !== undefined) {
        this.#refused.set(card.id, refused);
        if (this.#tools.has(card.id)) {
          updates.push({
            kind: "tool_call_update",
            id: card.id,
            patch: { status: "failed", refused },
          });
        }
      }
    }
    return updates;
  }

  // The daemon's other questions, such as "Share these items with the
  // project?", become cards with one button per choice.
  // Every choice looks the same: Commons never nudges toward sharing (tenet
  // 2, private by default), or toward a yes.
  #question(question: Question): SessionUpdate[] {
    const id = text(question.id);
    if (id === "" || id.startsWith(PERMISSION_QUESTION) || this.#cards.has(id)) {
      return [];
    }
    this.#cards.set(id, id);
    const [first, ...rest] = text(question.text).split("\n");
    return [
      {
        kind: "permission",
        request: {
          id,
          title: first ?? "",
          detail: rest.map((line) => line.trim()).join("\n"),
          neutral: true,
          ...(id.startsWith(SHARE_QUESTION) ? { share: true as const } : {}),
          options: keepFirst(
            (list(question.choices) as Question["choices"])
              .filter((choice) => isObject(choice) && text(choice.id) !== "")
              .map((choice) => ({ id: choice.id, name: text(choice.label), kind: "reject_once" })),
          ),
        },
      },
    ];
  }
}
