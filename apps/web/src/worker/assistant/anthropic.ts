// The Anthropic client: the Messages API with streaming, called from the
// browser with plain fetch. The `anthropic-dangerous-direct-browser-access`
// header is how Anthropic lets a page call the API with the visitor's own
// key. Thinking summaries stream as thought chunks, and every content block
// (thinking blocks with their signatures included) goes back unchanged on the
// next request, as tool use with thinking requires.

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
  type StepStop,
  type StreamEvent,
  type ToolCallRequest,
  type ToolResult,
} from "./provider";
import { readServerEvents } from "./sse";

/** The Messages API path, under the provider's origin. */
export const ANTHROPIC_MESSAGES_PATH = "/v1/messages";

/** The API version the requests are written for. They send no sampling parameters. */
export const ANTHROPIC_VERSION = "2026-10-21";

/** The header that lets a browser page call the API. */
export const ANTHROPIC_BROWSER_HEADER = "anthropic-dangerous-direct-browser-access";

/**
 * Models that take adaptive thinking with summaries. Older models reject the
 * setting, so they run without thinking and the view shows no thought chunks.
 */
const ADAPTIVE_THINKING_MODEL =
  /^claude-(?:fable|mythos|opus|sonnet|haiku)-(?:[5-9]|4-[6-9])(?:\D|$)/;

type Block = Record<string, unknown> & { type: string };
type Message = { role: "user" | "assistant"; content: string | Block[] };

const STOPS: Record<string, StepStop> = {
  tool_use: "tool_use",
  end_turn: "end_turn",
  stop_sequence: "end_turn",
  max_tokens: "max_tokens",
  model_context_window_exceeded: "max_tokens",
  refusal: "refusal",
};

/** Starts a conversation with Anthropic's Messages API. */
export function anthropicConversation(options: ConversationOptions): ProviderConversation {
  const messages: Message[] = [{ role: "user", content: options.prompt }];
  const tools = options.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
    eager_input_streaming: true,
  }));
  const thinking = ADAPTIVE_THINKING_MODEL.test(options.model)
    ? { thinking: { type: "adaptive", display: "summarized" } }
    : {};
  return {
    async step(onEvent, signal) {
      const response = await options.fetch(options.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": options.key,
          "anthropic-version": ANTHROPIC_VERSION,
          [ANTHROPIC_BROWSER_HEADER]: "true",
        },
        body: JSON.stringify({
          model: options.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          stream: true,
          system: options.system,
          messages,
          tools,
          ...thinking,
        }),
        signal,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      if (!response.ok || response.body === null) {
        throw await providerError(response, options.key);
      }
      const { blocks, result } = await readMessage(response.body, onEvent, options.key);
      messages.push({ role: "assistant", content: blocks });
      return result;
    },
    addToolResults(results: ToolResult[]) {
      messages.push({
        role: "user",
        content: results.map((result) => ({
          type: "tool_result",
          tool_use_id: result.id,
          content: result.output,
          ...(result.isError ? { is_error: true } : {}),
        })),
      });
    },
  };
}

type Delta = {
  type?: string;
  text?: string;
  thinking?: string;
  signature?: string;
  partial_json?: string;
};

type MessageEvent = {
  type?: string;
  index?: number;
  content_block?: Block;
  delta?: Delta & { stop_reason?: string | null };
  error?: { message?: string };
};

async function readMessage(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: StreamEvent) => void,
  key: string,
): Promise<{ blocks: Block[]; result: StepResult }> {
  const blocks: Block[] = [];
  const inputJson = new Map<number, string>();
  let stopReason: string | null = null;
  for await (const { data } of readServerEvents(body)) {
    let event: MessageEvent;
    try {
      event = JSON.parse(data) as MessageEvent;
    } catch {
      throw new ProviderError(null, "The provider sent an event that is not JSON.");
    }
    const index = event.index ?? -1;
    switch (event.type) {
      case "content_block_start": {
        if (event.content_block !== undefined) {
          blocks[index] = { ...event.content_block };
          if (event.content_block.type === "tool_use") {
            inputJson.set(index, "");
          }
        }
        break;
      }
      case "content_block_delta": {
        const block = blocks[index];
        const delta = event.delta;
        if (block === undefined || delta === undefined) {
          break;
        }
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          block.text = String(block.text ?? "") + delta.text;
          onEvent({ type: "text", text: delta.text });
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          block.thinking = String(block.thinking ?? "") + delta.thinking;
          onEvent({ type: "thought", text: delta.thinking });
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          block.signature = String(block.signature ?? "") + delta.signature;
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          inputJson.set(index, (inputJson.get(index) ?? "") + delta.partial_json);
        }
        break;
      }
      case "message_delta": {
        stopReason = event.delta?.stop_reason ?? stopReason;
        break;
      }
      case "error": {
        const message = event.error?.message ?? "The provider stopped the stream.";
        throw new ProviderError(null, redact(message, key).slice(0, MAX_ERROR_TEXT));
      }
      default:
        break;
    }
  }
  const toolCalls: ToolCallRequest[] = [];
  for (const [index, json] of inputJson) {
    const block = blocks[index];
    if (block === undefined) {
      continue;
    }
    const input = parseToolInput(json);
    // The block goes back to the API, which needs an object even when the JSON was cut off.
    block.input = input ?? {};
    toolCalls.push({ id: String(block.id), name: String(block.name), input });
  }
  const stop = STOPS[stopReason ?? ""] ?? "other";
  return { blocks: blocks.filter((block) => block !== undefined), result: { stop, toolCalls } };
}
