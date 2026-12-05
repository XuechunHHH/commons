// What the assistant's turn loop needs from a model provider. Each client
// keeps the conversation in its provider's own format, streams one model
// response per step, and reports the tool calls it asks for.

import { readServerEvents, type ServerEvent, StreamFormatError } from "./sse";

/** A tool, as both providers describe one: a name, what it does, and a JSON Schema for its input. */
export type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };

/** A tool call the model asked for. `input` is undefined when its JSON did not parse. */
export type ToolCallRequest = { id: string; name: string; input: unknown };

/** A tool's answer, sent back to the model. */
export type ToolResult = { id: string; output: string; isError: boolean };

/** What streams out of one model response. */
export type StreamEvent = { type: "thought"; text: string } | { type: "text"; text: string };

/** Why one model response ended. A response that ends without saying why is an error instead. */
export type StepStop = "tool_use" | "end_turn" | "max_tokens" | "refusal";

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

/** The most output tokens one model response may use. */
export const MAX_OUTPUT_TOKENS = 16_000;

/** Shown when a stream stops before the provider's last event. */
export const ENDED_EARLY = "The provider's response ended early. Nothing after that point ran.";

/**
 * A request the provider refused or could not answer, or a stream it broke.
 * The message never holds the key. `network` is true when the provider
 * could not be reached at all.
 */
export class ProviderError extends Error {
  override readonly name = "ProviderError";
  readonly status: number | null;
  readonly network: boolean;

  constructor(status: number | null, message: string, network = false) {
    super(message);
    this.status = status;
    this.network = network;
  }
}

/** `text` with every copy of `key` replaced. */
export function redact(text: string, key: string): string {
  return key === "" ? text : text.split(key).join("[key]");
}

/** A provider error from its own message, cut short and with the key removed. */
export function providerMessage(message: string, key: string, status: number | null = null) {
  return new ProviderError(status, redact(message, key).slice(0, MAX_ERROR_TEXT));
}

/**
 * Sends one request to the provider and returns the response body. A
 * failed response becomes a ProviderError with the provider's own message
 * when it sent one (both answer errors with `{ error: { message } }`), and a
 * request that never reached the provider becomes one marked `network`.
 */
export async function post(
  options: ConversationOptions,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  let response: Response;
  try {
    response = await options.fetch(options.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    throw new ProviderError(null, "The provider couldn't be reached.", true);
  }
  if (!response.ok || response.body === null) {
    let message = `The provider answered ${response.status}.`;
    try {
      const parsed = (await response.json()) as { error?: { message?: unknown } };
      if (typeof parsed.error?.message === "string" && parsed.error.message.trim() !== "") {
        message = `The provider answered ${response.status}: ${parsed.error.message}`;
      }
    } catch {
      // Not JSON: keep the status line.
    }
    throw providerMessage(message, options.key, response.status);
  }
  return response.body;
}

/**
 * Reads a provider's stream as parsed JSON events. A broken stream, or an
 * event that is not JSON, is the provider's error, not the browser's.
 */
export async function* readJsonEvents<T>(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: ServerEvent; data: T | "[DONE]" }> {
  try {
    for await (const event of readServerEvents(body)) {
      if (event.data === "[DONE]") {
        yield { event, data: "[DONE]" };
        continue;
      }
      let data: T;
      try {
        data = JSON.parse(event.data) as T;
      } catch {
        throw new ProviderError(null, "The provider sent an event that is not JSON.");
      }
      yield { event, data };
    }
  } catch (error) {
    if (error instanceof StreamFormatError) {
      throw new ProviderError(null, `The provider's stream broke: ${error.message}`);
    }
    throw error;
  }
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
