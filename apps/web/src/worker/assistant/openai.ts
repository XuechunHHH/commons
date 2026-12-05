// The OpenAI client: the Responses API with streaming, called from the
// browser with plain fetch. Requests set `store: false`, so OpenAI keeps no
// conversation state; every output item (encrypted reasoning included) goes
// back in the next request's input, in order. Reasoning summaries stream as
// thought chunks.

import {
  type ConversationOptions,
  MAX_ERROR_TEXT,
  MAX_OUTPUT_TOKENS,
  type ProviderConversation,
  ProviderError,
  parseToolInput,
  providerError,
  redact,
  type StepResult,
  type StreamEvent,
  type ToolCallRequest,
  type ToolResult,
} from "./provider";
import { readServerEvents } from "./sse";

/** The Responses API path, under the provider's origin. */
export const OPENAI_RESPONSES_PATH = "/v1/responses";

/**
 * Models that take reasoning settings. Others reject the `reasoning` field,
 * so they run without it and the view shows no thought chunks.
 */
const REASONING_MODEL = /^(?:gpt-[5-9]|o[1-9])/;

type Item = Record<string, unknown> & { type?: string };

type ResponseEvent = {
  type?: string;
  delta?: string;
  item?: Item;
  response?: {
    status?: string;
    output?: Item[];
    error?: { message?: string } | null;
    incomplete_details?: { reason?: string } | null;
  };
  message?: string;
};

/** Starts a conversation with OpenAI's Responses API. */
export function openaiConversation(options: ConversationOptions): ProviderConversation {
  const input: Item[] = [{ role: "user", content: options.prompt }];
  const tools = options.tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    strict: false,
  }));
  const reasoning = REASONING_MODEL.test(options.model)
    ? { reasoning: { summary: "auto" }, include: ["reasoning.encrypted_content"] }
    : {};
  return {
    async step(onEvent, signal) {
      const response = await options.fetch(options.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${options.key}`,
        },
        body: JSON.stringify({
          model: options.model,
          instructions: options.system,
          input,
          tools,
          stream: true,
          store: false,
          max_output_tokens: MAX_OUTPUT_TOKENS,
          ...reasoning,
        }),
        signal,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      if (!response.ok || response.body === null) {
        throw await providerError(response, options.key);
      }
      const { output, result } = await readResponse(response.body, onEvent, options.key);
      input.push(...output);
      return result;
    },
    addToolResults(results: ToolResult[]) {
      for (const result of results) {
        input.push({ type: "function_call_output", call_id: result.id, output: result.output });
      }
    },
  };
}

async function readResponse(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: StreamEvent) => void,
  key: string,
): Promise<{ output: Item[]; result: StepResult }> {
  const done: Item[] = [];
  let final: ResponseEvent["response"] | undefined;
  const fail = (message: string | undefined) =>
    new ProviderError(
      null,
      redact(message ?? "The provider stopped the response.", key).slice(0, MAX_ERROR_TEXT),
    );
  for await (const { data } of readServerEvents(body)) {
    if (data === "[DONE]") {
      break;
    }
    let event: ResponseEvent;
    try {
      event = JSON.parse(data) as ResponseEvent;
    } catch {
      throw new ProviderError(null, "The provider sent an event that is not JSON.");
    }
    switch (event.type) {
      case "response.output_text.delta":
      case "response.refusal.delta":
        if (typeof event.delta === "string") {
          onEvent({ type: "text", text: event.delta });
        }
        break;
      case "response.reasoning_summary_text.delta":
        if (typeof event.delta === "string") {
          onEvent({ type: "thought", text: event.delta });
        }
        break;
      case "response.reasoning_summary_part.done":
        onEvent({ type: "thought", text: "\n\n" });
        break;
      case "response.output_item.done":
        if (event.item !== undefined) {
          done.push(event.item);
        }
        break;
      case "response.completed":
      case "response.incomplete":
        final = event.response;
        break;
      case "response.failed":
        throw fail(event.response?.error?.message ?? undefined);
      case "error":
        throw fail(event.message);
      default:
        break;
    }
  }
  // The completed response lists every output item in order; the items seen
  // one by one are the fallback if the stream ended without it.
  const output = final?.output ?? done;
  const toolCalls: ToolCallRequest[] = output
    .filter((item) => item.type === "function_call")
    .map((item) => ({
      id: String(item.call_id),
      name: String(item.name),
      input: parseToolInput(typeof item.arguments === "string" ? item.arguments : ""),
    }));
  const incomplete = final?.status === "incomplete";
  const refused = output.some(
    (item) =>
      item.type === "message" &&
      Array.isArray(item.content) &&
      item.content.some((part: { type?: string }) => part.type === "refusal"),
  );
  const stop = incomplete
    ? "max_tokens"
    : refused
      ? "refusal"
      : toolCalls.length > 0
        ? "tool_use"
        : final === undefined
          ? "other"
          : "end_turn";
  return { output, result: { stop, toolCalls } };
}
