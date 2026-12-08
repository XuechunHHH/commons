// The rendering model of one agent session: what the terminal and the web
// app's live view show (HLD section 7, "Watching an agent work"). ACP session
// updates go in; view events come out, and the state keeps the whole view so
// a web app that connects later gets a snapshot.

import type {
  PlanEntry,
  SessionUpdate,
  ToolCall,
  ToolCallContent,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import { MCP_SERVER_NAME } from "../mcp.js";

/** The prefix Claude Code and Codex give the tools of the Commons MCP server. */
export const COMMONS_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;

/** The longest command output kept for one tool row. */
export const MAX_TOOL_OUTPUT_CHARS = 4_000;

/** One tool call row. */
export type ToolRow = {
  id: string;
  title: string;
  kind: string;
  status: string;
  /** Whether this is a call to Commons' own tools. */
  memory: boolean;
  locations: { path: string; line: number | null }[];
  diffs: { path: string; added: number; removed: number }[];
  output: string;
  /** The tool's raw input, as the agent last sent it. */
  input?: unknown;
};

/** A permission card, and how it was answered. */
export type PermissionCard = {
  id: string;
  title: string;
  /** The command the agent wants to run, from its raw input, not its title. */
  command?: string;
  paths?: string[];
  options: { id: string; name: string; kind: string }[];
  answer?: { optionId: string | null; by: "rule" | "person" | "cancelled"; rule?: string };
  /** Set when the command or paths were cut for a page, so it never asks to allow what it can't show. */
  truncated?: true;
  /** How many paths were left out for a page. */
  pathsOmitted?: number;
};

/** What the view shows, sent to the terminal and the live view. */
export type ViewEvent =
  | { type: "prompt"; text: string }
  | { type: "message_chunk"; text: string }
  | { type: "thought_chunk"; text: string }
  | { type: "tool"; row: ToolRow; isNew: boolean }
  | { type: "plan"; entries: PlanEntry[] }
  | { type: "memory"; id: string; kind: string; text: string }
  | { type: "permission"; card: PermissionCard }
  /** `about`: the tool call a notice explains, such as a rule's refusal. */
  | { type: "notice"; text: string; about?: string }
  | { type: "stop"; reason: string }
  | {
      type: "handoff_draft";
      task: string | null;
      done: string;
      remaining: string;
      recorded: boolean;
    }
  | { type: "digest"; facts: number; decisions: number; tasksFinished: number; text: string }
  /** A question that was asked and how it ended, for the log: null if nobody answered. */
  | {
      type: "question";
      question: { id: string; text: string; choices: { id: string; label: string }[] };
      choice: string | null;
    };

/** The whole view of one session. */
export type ViewState = {
  agent: string;
  project: string;
  plan: PlanEntry[];
  /** The agent's messages, in order; a new one starts after each tool call or prompt. */
  messages: string[];
  /** The thinking of the current turn, shown collapsed. */
  thinking: string;
  tools: ToolRow[];
  memory: { id: string; kind: string; text: string }[];
  permissions: PermissionCard[];
  stopReason: string | null;
  /**
   * The view events so far, in order, for a web app that connects later:
   * chunks of one message or thought are joined, and a tool row or card
   * keeps its first place with its latest state. At most MAX_VIEW_LOG.
   */
  log: ViewEvent[];
};

/** The most view events the log keeps; the oldest go first. */
export const MAX_VIEW_LOG = 2_000;

export class SessionView {
  readonly state: ViewState;
  readonly #listeners = new Set<(event: ViewEvent) => void>();
  #messageOpen = false;

  constructor(agent: string, project: string) {
    this.state = {
      agent,
      project,
      plan: [],
      messages: [],
      thinking: "",
      tools: [],
      memory: [],
      permissions: [],
      stopReason: null,
      log: [],
    };
  }

  /** Registers a listener for every view event. Returns a function that removes it. */
  subscribe(listener: (event: ViewEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Applies one ACP session update. Unknown update types are ignored. */
  apply(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = contentText(update.content);
        if (text === "") {
          return;
        }
        if (!this.#messageOpen) {
          this.state.messages.push("");
          this.#messageOpen = true;
        }
        const last = this.state.messages.length - 1;
        this.state.messages[last] = `${this.state.messages[last] ?? ""}${text}`;
        this.#emit({ type: "message_chunk", text });
        return;
      }
      case "agent_thought_chunk": {
        const text = contentText(update.content);
        this.state.thinking += text;
        this.#emit({ type: "thought_chunk", text });
        return;
      }
      case "tool_call":
        this.#messageOpen = false;
        this.#upsertTool(update, true);
        return;
      case "tool_call_update":
        this.#upsertTool(update, false);
        return;
      case "plan":
        // The agent sends the whole plan on every change, and the view replaces it.
        this.state.plan = update.entries.map((entry) => ({
          content: entry.content,
          priority: entry.priority,
          status: entry.status,
        }));
        this.#emit({ type: "plan", entries: this.state.plan });
        return;
      default:
        return;
    }
  }

  /** Starts a turn with the person's prompt. */
  prompt(text: string): void {
    this.state.thinking = "";
    this.state.stopReason = null;
    this.#messageOpen = false;
    this.#emit({ type: "prompt", text });
  }

  /** Records a write to the project's memory. */
  memoryAction(id: string, kind: string, text: string): void {
    const row = { id, kind, text };
    this.state.memory.push(row);
    this.#emit({ type: "memory", ...row });
  }

  /** Shows a permission card, or its answer. */
  permission(card: PermissionCard): void {
    const index = this.state.permissions.findIndex((existing) => existing.id === card.id);
    if (index === -1) {
      this.state.permissions.push(card);
    } else {
      this.state.permissions[index] = card;
    }
    this.#emit({ type: "permission", card });
  }

  notice(text: string, about?: string): void {
    this.#emit({ type: "notice", text, ...(about === undefined ? {} : { about }) });
  }

  stop(reason: string): void {
    this.state.stopReason = reason;
    this.#messageOpen = false;
    this.#emit({ type: "stop", reason });
  }

  emit(event: ViewEvent): void {
    this.#emit(event);
  }

  /**
   * What a page that connects later gets: the log, and the session's agent,
   * project, and stop. The older fields stay out, so nothing goes twice.
   */
  snapshot(): Pick<ViewState, "agent" | "project" | "stopReason" | "log"> {
    return {
      agent: this.state.agent,
      project: this.state.project,
      stopReason: this.state.stopReason,
      log: this.state.log,
    };
  }

  #record(event: ViewEvent): void {
    const log = this.state.log;
    if (event.type === "prompt") {
      // Thinking is kept for the current turn only.
      for (let index = log.length - 1; index >= 0; index -= 1) {
        if (log[index]?.type === "thought_chunk") {
          log.splice(index, 1);
        }
      }
    }
    if (event.type === "plan") {
      // The agent sends the whole plan each time: the turn keeps its latest.
      const turnStart = lastIndex(log, (earlier) => earlier.type === "prompt");
      const previous = lastIndex(log, (earlier) => earlier.type === "plan");
      if (previous > turnStart) {
        log[previous] = event;
        return;
      }
    }
    const last = log[log.length - 1];
    if (
      last !== undefined &&
      (event.type === "message_chunk" || event.type === "thought_chunk") &&
      last.type === event.type
    ) {
      log[log.length - 1] = { type: event.type, text: last.text + event.text };
      return;
    }
    const kept = event.type === "tool" ? { ...event, isNew: true } : event;
    const index = log.findIndex((earlier) => sameItem(earlier, event));
    if (index !== -1) {
      log[index] = kept;
      return;
    }
    log.push(kept);
    if (log.length > MAX_VIEW_LOG) {
      log.splice(0, log.length - MAX_VIEW_LOG);
    }
  }

  /** The tool row with this id, if any. */
  tool(id: string): ToolRow | undefined {
    return this.state.tools.find((row) => row.id === id);
  }

  #upsertTool(update: ToolCall | ToolCallUpdate, created: boolean): void {
    let row = this.tool(update.toolCallId);
    const isNew = row === undefined;
    if (row === undefined) {
      row = {
        id: update.toolCallId,
        title: "",
        kind: "other",
        status: "pending",
        memory: false,
        locations: [],
        diffs: [],
        output: "",
      };
      this.state.tools.push(row);
    }
    if (update.title !== undefined && update.title !== null) {
      row.title = update.title;
    }
    if (update.kind !== undefined && update.kind !== null) {
      row.kind = update.kind;
    }
    if (update.status !== undefined && update.status !== null) {
      row.status = update.status;
    } else if (created) {
      row.status = "pending";
    }
    const name = update.name ?? undefined;
    if (name?.startsWith(COMMONS_TOOL_PREFIX) || row.title.startsWith(COMMONS_TOOL_PREFIX)) {
      row.memory = true;
    }
    if (update.rawInput !== undefined) {
      row.input = update.rawInput;
    }
    if (update.locations !== undefined && update.locations !== null) {
      row.locations = update.locations.map((location) => ({
        path: location.path,
        line: location.line ?? null,
      }));
    }
    if (update.content !== undefined && update.content !== null) {
      row.diffs = diffsOf(update.content);
      const output = outputOf(update.content);
      if (output !== "") {
        row.output = output.slice(-MAX_TOOL_OUTPUT_CHARS);
      }
    }
    this.#emit({ type: "tool", row: { ...row }, isNew });
  }

  // What leaves the session view, to the terminal, every paired page, and
  // the log, is trimmed once here: a tool row carries only its capped
  // command, and a card its capped command and paths, never raw input.
  #emit(event: ViewEvent): void {
    const sent = outgoing(event);
    this.#record(sent);
    for (const listener of this.#listeners) {
      listener(sent);
    }
  }
}

function lastIndex(log: ViewEvent[], test: (event: ViewEvent) => boolean): number {
  for (let index = log.length - 1; index >= 0; index -= 1) {
    if (test(log[index] as ViewEvent)) {
      return index;
    }
  }
  return -1;
}

/** The longest command a view event carries; longer ones end with an ellipsis. */
export const MAX_LOGGED_COMMAND_CHARS = 2_000;

/** The most file paths a permission card carries. */
export const MAX_CARD_PATHS = 20;

const capped = (text: string): string =>
  text.length > MAX_LOGGED_COMMAND_CHARS ? `${text.slice(0, MAX_LOGGED_COMMAND_CHARS)}…` : text;

// A tool row as it leaves the view: the raw input can hold a whole file, and
// a page shows only the command, so only a command, capped, goes.
function outgoingRow(row: ToolRow): ToolRow {
  const { input, ...rest } = row;
  const command =
    typeof input === "object" && input !== null && "command" in input
      ? (input as { command?: unknown }).command
      : undefined;
  const titled = { ...rest, title: capped(rest.title) };
  return typeof command === "string" ? { ...titled, input: { command: capped(command) } } : titled;
}

function outgoing(event: ViewEvent): ViewEvent {
  if (event.type === "tool") {
    return { ...event, row: outgoingRow(event.row) };
  }
  if (event.type === "permission") {
    const { card } = event;
    const paths = card.paths ?? [];
    const omitted = Math.max(0, paths.length - MAX_CARD_PATHS);
    // A card cut short says so: the page then shows what was left out and
    // leaves allowing to the terminal, which shows the whole request.
    // The title counts too: the page caps it, and a padded title could hide
    // the part that matters.
    const truncated =
      omitted > 0 ||
      card.title.length > MAX_LOGGED_COMMAND_CHARS ||
      (card.command?.length ?? 0) > MAX_LOGGED_COMMAND_CHARS ||
      paths.some((path) => path.length > MAX_LOGGED_COMMAND_CHARS);
    return {
      ...event,
      card: {
        ...card,
        title: capped(card.title),
        ...(card.command === undefined ? {} : { command: capped(card.command) }),
        ...(card.paths === undefined ? {} : { paths: paths.slice(0, MAX_CARD_PATHS).map(capped) }),
        ...(truncated ? { truncated: true as const } : {}),
        ...(omitted > 0 ? { pathsOmitted: omitted } : {}),
      },
    };
  }
  if (event.type === "notice") {
    // A notice can quote a title, such as a rule's refusal.
    return { ...event, text: capped(event.text) };
  }
  return event;
}

function sameItem(a: ViewEvent, b: ViewEvent): boolean {
  return (
    (a.type === "tool" && b.type === "tool" && a.row.id === b.row.id) ||
    (a.type === "permission" && b.type === "permission" && a.card.id === b.card.id)
  );
}

function contentText(content: { type: string; text?: string }): string {
  return content.type === "text" && typeof content.text === "string" ? content.text : "";
}

function diffsOf(content: ToolCallContent[]): ToolRow["diffs"] {
  return content.flatMap((item) => {
    if (item.type !== "diff") {
      return [];
    }
    const before =
      item.oldText === undefined || item.oldText === null ? [] : item.oldText.split("\n");
    const after = item.newText.split("\n");
    const old = new Set(before);
    const next = new Set(after);
    return [
      {
        path: item.path,
        added: after.filter((line) => !old.has(line)).length,
        removed: before.filter((line) => !next.has(line)).length,
      },
    ];
  });
}

function outputOf(content: ToolCallContent[]): string {
  return content
    .map((item) => (item.type === "content" ? contentText(item.content) : ""))
    .filter((text) => text !== "")
    .join("\n");
}
