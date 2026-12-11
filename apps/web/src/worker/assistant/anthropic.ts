// The Anthropic client: the Messages API with streaming, called from the
// browser with plain fetch. Thinking summaries stream as thought chunks, and
// every content block (thinking blocks with their signatures included) goes
// back unchanged on the next request, as tool use with thinking requires:
// https://platform.claude.com/docs/en/build-with-claude/extended-thinking

import { ANTHROPIC_BROWSER_HEADER, ANTHROPIC_VERSION } from "../../shared/assistant";
import {
  type ConversationOptions,
  ENDED_EARLY,
  MAX_OUTPUT_TOKENS,
  type ProviderConversation,
  ProviderError,
  parseToolInput,
  post,
  providerMessage,
  readJsonEvents,
  responseBudget,
  type StepResult,
  type StepStop,
  type StreamEvent,
  type ToolCallRequest,
  type ToolResult,
} from "./provider";

/** The Messages API path, under the provider's origin. */
export const ANTHROPIC_MESSAGES_PATH = "/v1/messages";

/** Anthropic's model list (https://platform.claude.com/docs/en/api/models/list). */
export const ANTHROPIC_MODELS_PATH = "/v1/models";

/** The headers of every request to Anthropic: the key, the API version, and leave to call it from a browser. */
export function anthropicHeaders(key: string): Record<string, string> {
  return {
    "x-api-key": key,
    "anthropic-version": ANTHROPIC_VERSION,
    [ANTHROPIC_BROWSER_HEADER]: "true",
  };
}

/**
 * Models that reject adaptive thinking: Claude 3 and earlier, and the Claude
 * 4 models before 4.6, which take only a fixed thinking budget. Every other
 * model, including ones released after this was written, gets
 * `thinking: {type: "adaptive", display: "summarized"}`, so the live view
 * shows its thinking; if a model rejects it, the turn shows the provider's
 * error instead of silently losing thought chunks.
 */
const NO_ADAPTIVE_THINKING =
  /^claude-(?:[0-3](?:[.-]|$)|instant|(?:opus|sonnet|haiku)-4(?:-[0-5])?(?:-\d{8}|@\d+)?$|(?:opus|sonnet)-4-\d{8})/;

/** The most content blocks one response may hold, so a broken stream can't grow an array without bound. */
const MAX_BLOCKS = 256;

type Block = Record<string, unknown> & { type: string };
type Message = { role: "user" | "assistant"; content: string | Block[] };

const STOPS: Record<string, StepStop> = {
  tool_use: "tool_use",
  end_turn: "end_turn",
  stop_sequence: "end_turn",
  pause_turn: "end_turn",
  max_tokens: "max_tokens",
  model_context_window_exceeded: "max_tokens",
  refusal: "refusal",
};

/** Whether `model` takes adaptive thinking. */
export function takesAdaptiveThinking(model: string): boolean {
  return !NO_ADAPTIVE_THINKING.test(model);
}

/** Starts a conversation with Anthropic's Messages API. */
export function anthropicConversation(options: ConversationOptions): ProviderConversation {
  const messages: Message[] = [{ role: "user", content: options.prompt }];
  const tools = options.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
    eager_input_streaming: true,
  }));
  const thinking = takesAdaptiveThinking(options.model)
    ? { thinking: { type: "adaptive", display: "summarized" } }
    : {};
  return {
    async step(onEvent, signal) {
      const body = await post(
        options,
        anthropicHeaders(options.key),
        {
          model: options.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          stream: true,
          system: options.system,
          messages,
          tools,
          ...thinking,
        },
        signal,
      );
      const { blocks, result } = await readMessage(body, onEvent, options.key);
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
  let stopped = false;
  // Every block as it starts, and every delta, share one budget: all of it goes back next request.
  const spend = responseBudget();
  for await (const { data: event } of readJsonEvents<MessageEvent>(body)) {
    if (event === "[DONE]") {
      continue;
    }
    const index = event.index ?? -1;
    switch (event.type) {
      case "content_block_start": {
        if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_BLOCKS) {
          throw new ProviderError(null, "The provider sent a content block out of range.");
        }
        if (event.content_block !== undefined) {
          spend(JSON.stringify(event.content_block));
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
          spend(delta.text);
          block.text = String(block.text ?? "") + delta.text;
          onEvent({ type: "text", text: delta.text });
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          spend(delta.thinking);
          block.thinking = String(block.thinking ?? "") + delta.thinking;
          onEvent({ type: "thought", text: delta.thinking });
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          spend(delta.signature);
          block.signature = String(block.signature ?? "") + delta.signature;
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          spend(delta.partial_json);
          inputJson.set(index, (inputJson.get(index) ?? "") + delta.partial_json);
        }
        break;
      }
      case "message_delta":
        stopReason = event.delta?.stop_reason ?? stopReason;
        break;
      case "message_stop":
        stopped = true;
        break;
      case "error":
        throw providerMessage(event.error?.message ?? "The provider stopped the stream.", key);
      default:
        break;
    }
  }
  // A stream that ends without `message_stop` was cut off: its tool calls
  // may be incomplete, so none of them run.
  if (!stopped) {
    throw new ProviderError(null, ENDED_EARLY);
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
  const stop = STOPS[stopReason ?? ""] ?? (toolCalls.length > 0 ? "tool_use" : "end_turn");
  return { blocks: blocks.filter((block) => block !== undefined), result: { stop, toolCalls } };
}
