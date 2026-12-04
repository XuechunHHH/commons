// Renders view events as terminal text. Thinking stays collapsed to one line
// per turn, unless the person asked to see it.

import type { ToolRow, ViewEvent } from "./view.js";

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

export class TerminalRenderer {
  readonly #write: (text: string) => void;
  readonly #showThinking: boolean;
  #inMessage = false;
  #thinkingShown = false;
  /** The last line printed for each tool call, so repeated updates print once. */
  readonly #toolLines = new Map<string, string>();

  constructor(write: (text: string) => void, options: { showThinking?: boolean } = {}) {
    this.#write = write;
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
        const by = answer.by === "rule" ? `rule "${answer.rule}"` : answer.by;
        this.#line(`  Permission for ${event.card.title}: ${option?.name ?? "cancelled"} (${by})`);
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
  const location = row.locations[0];
  const where =
    location === undefined
      ? ""
      : `  ${location.path}${location.line === null ? "" : `:${location.line}`}`;
  return `  ${mark} [${kind}] ${row.title}${where}`;
}
