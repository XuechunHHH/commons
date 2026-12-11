// What the assistant's turn loop needs from a model provider. Each client
// keeps the conversation in its provider's own format, streams one model
// response per step, and reports the tool calls it asks for.

import { MAX_EVENT_LENGTH, readServerEvents, type ServerEvent, StreamFormatError } from "./sse";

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
 * The most one model response may stream, in UTF-8 bytes: its text,
 * thinking, tool names, ids, and arguments together, and Anthropic's
 * thinking signatures. The stream reader caps each event at MAX_EVENT_LENGTH;
 * this caps their sum, so a server can't fill memory with many small events.
 * It is the same size because OpenAI's last event repeats the whole response.
 * A real response is far smaller: 64,000 tokens are a few hundred kilobytes.
 */
export const MAX_RESPONSE_BYTES = MAX_EVENT_LENGTH;

/** Shown when a response passes MAX_RESPONSE_BYTES. */
export const RESPONSE_TOO_LARGE = `The provider's response passed ${MAX_RESPONSE_BYTES / (1024 * 1024)} MB, the most one response may send. None of its tool calls ran.`;

/** The most of a failed response's body that is read for its error message. */
export const MAX_ERROR_BODY_BYTES = 64 * 1024;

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

/** The length of `text` in UTF-8, without encoding it. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // Each half of a surrogate pair counts 2, so the pair counts 4.
    bytes += code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code < 0xe000) ? 2 : 3;
  }
  return bytes;
}

/**
 * The byte budget of one model response. Each client passes every piece of
 * text it keeps or shows to the function this returns, which throws a
 * ProviderError once the pieces pass MAX_RESPONSE_BYTES. The error ends the
 * step before it returns any tool call, so none of them run.
 */
export function responseBudget(): (text: string) => void {
  let left = MAX_RESPONSE_BYTES;
  return (text) => {
    left -= utf8Length(text);
    if (left < 0) {
      throw new ProviderError(null, RESPONSE_TOO_LARGE);
    }
  };
}

/**
 * Reads a body as text, up to `limit` bytes. Returns null, and cancels the
 * rest of the download, when the body is longer.
 */
export async function readLimited(
  body: ReadableStream<Uint8Array>,
  limit: number,
): Promise<string | null> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Sends one request to the provider and returns the response body. A
 * failed response becomes a ProviderError with the provider's own message
 * when it sent one (both answer errors with `{ error: { message } }`) in at
 * most MAX_ERROR_BODY_BYTES, and a request that never reached the provider
 * becomes one marked `network`.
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
    const text = await providerErrorText(response);
    // A provider that sent no message of its own keeps the status line.
    const message =
      text === null
        ? `The provider answered ${response.status}.`
        : `The provider answered ${response.status}: ${text}`;
    throw providerMessage(message, options.key, response.status);
  }
  return response.body;
}

/**
 * The provider's own message in a failed response, or null when it sent
 * none. Every provider here answers an error with `{ error: { message } }`,
 * and at most MAX_ERROR_BODY_BYTES of the body is read. The message may hold
 * the key: the caller masks it with `redact`.
 */
export async function providerErrorText(response: Response): Promise<string | null> {
  try {
    const text =
      response.body === null ? null : await readLimited(response.body, MAX_ERROR_BODY_BYTES);
    const parsed = (text === null ? {} : JSON.parse(text)) as { error?: { message?: unknown } };
    const message = parsed.error?.message;
    return typeof message === "string" && message.trim() !== "" ? message : null;
  } catch {
    // Not JSON, or the body broke.
    return null;
  }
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
