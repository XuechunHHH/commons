// What the assistant's turn loop needs from a model provider. Each client
// keeps the conversation in its provider's own format, streams one model
// response per step, and reports the tool calls it asks for.

/** A tool, as both providers describe one: a name, what it does, and a JSON Schema for its input. */
export type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };

/** A tool call the model asked for. `input` is undefined when its JSON did not parse. */
export type ToolCallRequest = { id: string; name: string; input: unknown };

/** A tool's answer, sent back to the model. */
export type ToolResult = { id: string; output: string; isError: boolean };

/** What streams out of one model response. */
export type StreamEvent = { type: "thought"; text: string } | { type: "text"; text: string };

/** Why one model response ended. */
export type StepStop = "tool_use" | "end_turn" | "max_tokens" | "refusal" | "other";

/** One model response. */
export type StepResult = { stop: StepStop; toolCalls: ToolCallRequest[] };

/** A conversation with one provider. */
export type ProviderConversation = {
  /** Sends the conversation so far and streams the model's response into the conversation. */
  step(onEvent: (event: StreamEvent) => void, signal: AbortSignal): Promise<StepResult>;
  /** Adds the answers to the tool calls of the last step. */
  addToolResults(results: ToolResult[]): void;
};

/** What a provider client needs to start a conversation. */
export type ConversationOptions = {
  /** The API key. It goes only into the request to `endpoint`. */
  key: string;
  model: string;
  system: string;
  prompt: string;
  tools: ToolSpec[];
  /** The full URL of the provider's API. Tests point it at a fake server on 127.0.0.1. */
  endpoint: string;
  fetch: typeof fetch;
};

/** The longest provider error message the assistant shows. */
export const MAX_ERROR_TEXT = 300;

/** A request the provider refused or could not answer. The message never holds the key. */
export class ProviderError extends Error {
  override readonly name = "ProviderError";
  readonly status: number | null;

  constructor(status: number | null, message: string) {
    super(message);
    this.status = status;
  }
}

/** The most output tokens one model response may use. */
export const MAX_OUTPUT_TOKENS = 16_000;

/**
 * Turns a failed response into a ProviderError with the provider's own
 * message when it sent one. Both providers answer errors with
 * `{ error: { message } }`. The text is cut short and has the key removed,
 * in case a provider ever echoes it.
 */
export async function providerError(response: Response, key: string): Promise<ProviderError> {
  let message = `The provider answered ${response.status}.`;
  try {
    const body = (await response.json()) as { error?: { message?: unknown } };
    if (typeof body.error?.message === "string" && body.error.message.trim() !== "") {
      message = `The provider answered ${response.status}: ${body.error.message}`;
    }
  } catch {
    // Not JSON: keep the status line.
  }
  return new ProviderError(response.status, redact(message, key).slice(0, MAX_ERROR_TEXT));
}

/** `text` with every copy of `key` replaced. */
export function redact(text: string, key: string): string {
  return key === "" ? text : text.split(key).join("[key]");
}

/** Parses a tool call's JSON input. Returns undefined when it is not a JSON object. */
export function parseToolInput(json: string): unknown {
  if (json.trim() === "") {
    return {};
  }
  try {
    const value: unknown = JSON.parse(json);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
