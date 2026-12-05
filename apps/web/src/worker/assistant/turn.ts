// One assistant turn: send the request, stream the model's response, run the
// tools it asks for, and send their results back, until the model stops or
// the step limit is reached. Everything the person sees comes out as session
// updates in the agent view's shape (plan, thought and message chunks, tool
// calls with status, memory actions, and the stop with its share digest).

import type { EventKind } from "@commons/core";
import type { MemoryAction, SessionUpdate, ShareDigest, ToolKind } from "../../app/agent/session";
import type { ProviderConversation, ToolResult } from "./provider";
import { PLAN_TOOL, READ_TOOLS, runTool, type ToolContext, ToolError } from "./tools";

/** The most model responses one turn may use. A turn that needs more stops and says so. */
export const ASSISTANT_STEP_LIMIT = 12;

/** The longest tool result sent back to the model. */
export const MAX_TOOL_RESULT_LENGTH = 20_000;

const TOOL_KINDS: Record<string, ToolKind> = {
  brief: "read",
  recall: "search",
  work: "read",
  tasks: "read",
  timeline: "search",
};

const TOOL_TITLES: Record<string, string> = {
  brief: "Read what changed in the project",
  recall: "Search the project's facts and decisions",
  work: "List work items",
  tasks: "List tasks",
  timeline: "Read the project's timeline",
};

/** What each write the tools make counts as, in the share digest. */
const EFFECTS: Partial<Record<EventKind, MemoryAction["effect"]>> = {
  FactAdded: "learned",
  DecisionMade: "decided",
  Claimed: "claimed",
  Released: "released",
  HandedOff: "handedOff",
};

/** What a turn needs. */
export type TurnOptions = {
  conversation: ProviderConversation;
  tools: ToolContext;
  emit(update: SessionUpdate): void;
  signal: AbortSignal;
  stepLimit?: number;
};

/** Thrown out of a turn when it was cancelled. */
export class TurnCancelled extends Error {
  override readonly name = "TurnCancelled";
}

/** The share digest of the events a turn wrote, counted as the daemon counts them. */
export function digestOf(written: readonly EventKind[]): ShareDigest {
  return {
    learned: written.filter((kind) => kind === "FactAdded").length,
    decided: written.filter((kind) => kind === "DecisionMade").length,
    // No assistant tool sets a task's status, so it finishes none, as for an MCP agent.
    finished: 0,
  };
}

/**
 * Runs one turn. Throws TurnCancelled when the signal aborts, and lets
 * provider errors through, after emitting whatever the turn had done.
 */
export async function runTurn(options: TurnOptions): Promise<void> {
  const { conversation, emit, signal } = options;
  const limit = options.stepLimit ?? ASSISTANT_STEP_LIMIT;
  let rows = 0;
  for (let step = 1; ; step++) {
    if (signal.aborted) {
      throw new TurnCancelled();
    }
    let result: Awaited<ReturnType<ProviderConversation["step"]>>;
    try {
      result = await conversation.step((event) => {
        emit(
          event.type === "thought"
            ? { kind: "thought", text: event.text }
            : {
                kind: "message",
                text: event.text,
              },
        );
      }, signal);
    } catch (error) {
      if (signal.aborted) {
        throw new TurnCancelled();
      }
      throw error;
    }
    if (result.stop === "refusal") {
      emit({ kind: "message", text: "\n\nThe provider declined this request." });
      return;
    }
    if (result.stop === "max_tokens") {
      emit({ kind: "message", text: "\n\nThe response hit the provider's length limit." });
      return;
    }
    if (result.toolCalls.length === 0) {
      return;
    }
    const results: ToolResult[] = [];
    for (const call of result.toolCalls) {
      if (signal.aborted) {
        throw new TurnCancelled();
      }
      const row = `tool-${++rows}`;
      const read = READ_TOOLS.has(call.name);
      if (read) {
        emit({
          kind: "tool_call",
          call: {
            id: row,
            title: TOOL_TITLES[call.name] ?? call.name,
            kind: TOOL_KINDS[call.name] ?? "other",
            status: "in_progress",
            locations: [],
            content: [],
          },
        });
      }
      try {
        const outcome = await runTool(options.tools, call.name, call.input);
        if (outcome.plan !== undefined) {
          emit({ kind: "plan", entries: outcome.plan });
        }
        for (const [index, effect] of outcome.effects.entries()) {
          emit({
            kind: "memory",
            action: {
              id: `${row}-${index}`,
              text: effect.text,
              link: effect.link,
              effect: EFFECTS[effect.kind] ?? "learned",
            },
          });
        }
        if (read) {
          emit({ kind: "tool_call_update", id: row, patch: { status: "completed" } });
        }
        results.push({ id: call.id, output: toolText(outcome.value), isError: false });
      } catch (error) {
        const message =
          error instanceof ToolError
            ? error.message
            : `Commons failed to run this tool (${error instanceof Error ? error.name : "Error"}). Try again; if it keeps failing, report it.`;
        const failed = {
          status: "failed" as const,
          content: [{ type: "text" as const, text: message }],
        };
        if (read) {
          emit({ kind: "tool_call_update", id: row, patch: failed });
        } else if (call.name !== PLAN_TOOL) {
          emit({
            kind: "tool_call",
            call: {
              id: row,
              title: `Couldn't ${call.name}`,
              kind: "edit",
              locations: [],
              ...failed,
            },
          });
        }
        results.push({ id: call.id, output: message, isError: true });
      }
    }
    conversation.addToolResults(results);
    if (step >= limit) {
      emit({
        kind: "message",
        text: `\n\nStopped after ${limit} steps, the most one request may use. Ask again to continue.`,
      });
      return;
    }
  }
}

function toolText(value: unknown): string {
  const text = JSON.stringify(value);
  return text.length <= MAX_TOOL_RESULT_LENGTH
    ? text
    : `${text.slice(0, MAX_TOOL_RESULT_LENGTH)}… (cut short: ask for fewer rows with "limit")`;
}
