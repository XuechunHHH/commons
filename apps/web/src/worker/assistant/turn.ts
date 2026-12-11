// One assistant turn: send the request, stream the model's response, run the
// tools it asks for, and send their results back, until the model stops or a
// limit is reached. Everything the person sees comes out as session updates
// in the agent view's shape (plan, thought and message chunks, tool calls
// with status, memory actions, permission cards). The turn returns why it
// stopped, as an ACP stop reason; the caller sends the stop.

import type {
  SessionUpdate,
  ShareDigest,
  StopReason,
  ToolCall,
  ToolKind,
} from "../../shared/session";
import type { ProviderConversation, StepResult, ToolResult } from "./provider";
import { PLAN_TOOL, READ_TOOLS, runTool, type ToolContext, ToolError } from "./tools";

/** The most model responses one turn may use. A turn that needs more stops and says so. */
export const ASSISTANT_STEP_LIMIT = 12;

/** The most tool calls one model response may make. Calls past it are refused. */
export const MAX_TOOL_CALLS_PER_RESPONSE = 10;

/** The longest tool result sent back to the model. */
export const MAX_TOOL_RESULT_LENGTH = 20_000;

const TOOL_KINDS: Record<string, ToolKind> = {
  brief: "read",
  check: "read",
  recall: "search",
  work: "read",
  tasks: "read",
  timeline: "search",
  why: "read",
};

const TOOL_TITLES: Record<string, string> = {
  brief: "Read what changed in the project",
  check: "Check what still holds",
  recall: "Search the project's facts and decisions",
  work: "List work items",
  tasks: "List tasks",
  timeline: "Read the project's timeline",
  why: "Trace why a decision was made",
};

/** The row title of a write that failed. */
const FAILED_TITLES: Record<string, string> = {
  remember: "Couldn't record the fact",
  decide: "Couldn't record the decision",
  claim: "Couldn't claim the task",
  release: "Couldn't release the claim",
  handoff: "Couldn't hand off the task",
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

/** The share digest of the memory rows a turn sent, counted as the daemon counts them. */
export function digestOf(effects: readonly string[]): ShareDigest {
  return {
    learned: effects.filter((effect) => effect === "learned").length,
    decided: effects.filter((effect) => effect === "decided").length,
    finished: effects.filter((effect) => effect === "finished").length,
  };
}

const STOP_REASONS: Record<StepResult["stop"], StopReason | null> = {
  tool_use: null,
  end_turn: "end_turn",
  max_tokens: "max_tokens",
  refusal: "refusal",
};

/**
 * Runs one turn and returns why it stopped. Throws TurnCancelled when the
 * signal aborts, and lets provider errors through, after emitting whatever
 * the turn had done.
 */
export async function runTurn(options: TurnOptions): Promise<StopReason> {
  const { conversation, emit, signal } = options;
  const limit = options.stepLimit ?? ASSISTANT_STEP_LIMIT;
  let rows = 0;
  let wroteText = false;
  for (let step = 1; ; step++) {
    if (signal.aborted) {
      throw new TurnCancelled();
    }
    // Text from a later response starts a new paragraph.
    let separate = wroteText;
    let result: StepResult;
    try {
      result = await conversation.step((event) => {
        if (event.type === "thought") {
          emit({ kind: "thought", text: event.text });
          return;
        }
        emit({ kind: "message", text: separate ? `\n\n${event.text}` : event.text });
        separate = false;
        wroteText = true;
      }, signal);
    } catch (error) {
      if (signal.aborted) {
        throw new TurnCancelled();
      }
      throw error;
    }
    const stop = STOP_REASONS[result.stop];
    if (stop !== null || result.toolCalls.length === 0) {
      return stop ?? "end_turn";
    }
    const results: ToolResult[] = [];
    for (const [index, call] of result.toolCalls.entries()) {
      if (signal.aborted) {
        throw new TurnCancelled();
      }
      const row = `tool-${++rows}`;
      if (index >= MAX_TOOL_CALLS_PER_RESPONSE) {
        if (index === MAX_TOOL_CALLS_PER_RESPONSE) {
          emit({
            kind: "tool_call",
            call: {
              id: row,
              title: `Refused ${result.toolCalls.length - MAX_TOOL_CALLS_PER_RESPONSE} more tool calls in one response`,
              kind: "other",
              status: "failed",
              locations: [],
              content: [],
            },
          });
        }
        results.push({
          id: call.id,
          output: `Not run: one response may make at most ${MAX_TOOL_CALLS_PER_RESPONSE} tool calls. Call fewer at a time.`,
          isError: true,
        });
        continue;
      }
      results.push(await runCall(options, row, call));
    }
    conversation.addToolResults(results);
    if (step >= limit) {
      emit({
        kind: "message",
        text: `\n\nStopped after ${limit} steps, the most one request may use. What it recorded stays in the project. Ask again with a narrower request: the assistant starts fresh and reads the project again.`,
      });
      return "max_turn_requests";
    }
  }
}

async function runCall(
  options: TurnOptions,
  row: string,
  call: { id: string; name: string; input: unknown },
): Promise<ToolResult> {
  const { emit } = options;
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
          effect: effect.effect,
        },
      });
    }
    if (read) {
      const check = call.name === "check" ? checkSummary(outcome.value) : undefined;
      emit({
        kind: "tool_call_update",
        id: row,
        patch: check === undefined ? { status: "completed" } : { status: "completed", check },
      });
    }
    return { id: call.id, output: toolText(outcome.value), isError: false };
  } catch (error) {
    if (options.signal.aborted) {
      throw new TurnCancelled();
    }
    // Only ToolError text reaches the model: other errors could hold project data.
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
          title: FAILED_TITLES[call.name] ?? "Couldn't run an unknown tool",
          kind: "edit",
          locations: [],
          ...failed,
        },
      });
    }
    return { id: call.id, output: message, isError: true };
  }
}

/**
 * What the live view's quiet card says about a `check` call: core's
 * CheckResult, `{ flags: [{ decision: { id } }], decisions }`, counted by
 * decision. Undefined for any other shape.
 */
export function checkSummary(value: unknown): ToolCall["check"] {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const { flags, decisions } = value as { flags?: unknown; decisions?: unknown };
  if (!Array.isArray(flags) || typeof decisions !== "number") {
    return undefined;
  }
  const ids = flags.flatMap((flag: unknown) => {
    const id = (flag as { decision?: { id?: unknown } } | null)?.decision?.id;
    return typeof id === "string" ? [id] : [];
  });
  return { decisions, flagged: new Set(ids).size, decision: ids[0] ?? null };
}

function toolText(value: unknown): string {
  const text = JSON.stringify(value);
  return text.length <= MAX_TOOL_RESULT_LENGTH
    ? text
    : `${text.slice(0, MAX_TOOL_RESULT_LENGTH)}… (cut short: ask for fewer rows with "limit")`;
}
