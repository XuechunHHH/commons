// Renders view events as terminal text. Thinking stays collapsed to one line
// per turn, unless the person asked to see it.

import { MCP_SERVER_NAME } from "../mcp.js";
import { COMMONS_TOOL_PREFIX, type ToolRow, type ViewEvent } from "./view.js";

const STATUS_MARKS: Record<string, string> = {
  pending: "...",
  in_progress: ">>>",
  completed: "ok ",
  failed: "ERR",
};

const PLAN_MARKS: Record<string, string> = {
  pending: "[ ]",
  in_progress: "[>]",
  completed: "[x]",
};

const ESC = 0x1b;
const BEL = 0x07;
const C1_CSI = 0x9b;

// The index after a CSI sequence's final byte (0x40 to 0x7e), from `start`.
function endOfCsi(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    index += 1;
    if (code >= 0x40 && code <= 0x7e) {
      break;
    }
  }
  return index;
}

// The index after an OSC sequence, which ends with BEL or ESC \.
function endOfOsc(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === BEL) {
      return index + 1;
    }
    if (code === ESC) {
      return text[index + 1] === "\\" ? index + 2 : index;
    }
    index += 1;
  }
  return index;
}

/**
 * Text from the agent made safe for a terminal. An agent controls tool
 * titles, commands, and messages, so escape sequences in them could hide or
 * rewrite what a permission card shows, or write to the clipboard. Escape
 * sequences are removed, and other control characters (carriage return
 * included, which could overwrite a line) are shown as `?`. Newlines and
 * tabs stay.
 */
export function terminalSafe(text: string): string {
  let result = "";
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === ESC) {
      const next = text[index + 1];
      index =
        next === "["
          ? endOfCsi(text, index + 2)
          : next === "]"
            ? endOfOsc(text, index + 2)
            : index + 2;
      continue;
    }
    if (code === C1_CSI) {
      index = endOfCsi(text, index + 1);
      continue;
    }
    const control =
      (code < 0x20 && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
    result += control ? "?" : text.charAt(index);
    index += 1;
  }
  return result;
}

export class TerminalRenderer {
  readonly #write: (text: string) => void;
  readonly #showThinking: boolean;
  #inMessage = false;
  #thinkingShown = false;
  /** The last line printed for each tool call, so repeated updates print once. */
  readonly #toolLines = new Map<string, string>();

  constructor(write: (text: string) => void, options: { showThinking?: boolean } = {}) {
    this.#write = (text) => write(terminalSafe(text));
    this.#showThinking = options.showThinking ?? false;
  }

  render(event: ViewEvent): void {
    switch (event.type) {
      case "prompt":
        this.#thinkingShown = false;
        return;
      case "message_chunk":
        this.#inMessage = true;
        this.#write(event.text);
        return;
      case "thought_chunk":
        if (this.#showThinking) {
          this.#line(`  (thinking) ${event.text}`);
        } else if (!this.#thinkingShown) {
          this.#thinkingShown = true;
          this.#line("  Thinking... (run with --show-thinking to see it)");
        }
        return;
      case "tool": {
        const line = toolLine(event.row);
        if (this.#toolLines.get(event.row.id) === line) {
          return;
        }
        this.#toolLines.set(event.row.id, line);
        this.#line(line);
        if (event.row.status === "completed" || event.row.status === "failed") {
          for (const diff of event.row.diffs) {
            this.#line(`        ${diff.path}: +${diff.added} -${diff.removed}`);
          }
        }
        return;
      }
      case "plan":
        this.#line("  Plan:");
        for (const entry of event.entries) {
          this.#line(
            `    ${PLAN_MARKS[entry.status] ?? "[?]"} ${entry.content} (${entry.priority})`,
          );
        }
        return;
      case "memory":
        this.#line(`  Memory: ${event.text}`);
        return;
      case "permission": {
        const answer = event.card.answer;
        if (answer === undefined) {
          return;
        }
        const option = event.card.options.find((candidate) => candidate.id === answer.optionId);
        if (answer.by === "cancelled") {
          this.#line(`  Permission for ${event.card.title}: cancelled`);
          return;
        }
        const by = answer.by === "rule" ? `rule "${answer.rule}"` : answer.by;
        this.#line(`  Permission for ${event.card.title}: ${option?.name ?? "no option"} (${by})`);
        return;
      }
      case "notice":
        this.#line(`  ${event.text}`);
        return;
      case "stop":
        this.#line(`  Turn ended: ${event.reason.replace(/_/g, " ")}`);
        return;
      case "handoff_draft":
        this.#line(
          event.recorded
            ? `  Handoff recorded. Done: ${event.done}. Remaining: ${event.remaining}`
            : `  Handoff draft (not recorded${event.task === null ? ": no project task matches" : ""}). Done: ${event.done}. Remaining: ${event.remaining}`,
        );
        return;
      case "digest":
        return;
      case "question":
        // The terminal asks questions itself; this event is for the view's log.
        return;
    }
  }

  #line(text: string): void {
    if (this.#inMessage) {
      this.#write("\n");
      this.#inMessage = false;
    }
    this.#write(`${text}\n`);
  }
}

/** One line for a tool call: status, kind, title, and its first location. */
export function toolLine(row: ToolRow): string {
  const mark = STATUS_MARKS[row.status] ?? "?  ";
  const kind = row.memory ? "memory" : row.kind;
  // A Commons tool shows as "commons decide", not its raw MCP name.
  const title = row.title.startsWith(COMMONS_TOOL_PREFIX)
    ? `${MCP_SERVER_NAME} ${row.title.slice(COMMONS_TOOL_PREFIX.length)}`
    : row.title;
  const location = row.locations[0];
  const where =
    location === undefined
      ? ""
      : `  ${location.path}${location.line === null ? "" : `:${location.line}`}`;
  return `  ${mark} [${kind}] ${title}${where}`;
}
