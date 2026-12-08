// The OpenAI client: the Responses API with streaming, called from the
// browser with plain fetch. Requests set `store: false`, so OpenAI keeps no
// conversation state; every output item (encrypted reasoning included) goes
// back in the next request's input, in order, as OpenAI's reasoning guide
// says for stateless use:
// https://developers.openai.com/api/docs/guides/reasoning
// Reasoning summaries stream as thought chunks.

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

/** The Responses API path, under the provider's origin. */
export const OPENAI_RESPONSES_PATH = "/v1/responses";

/**
 * Models that reject reasoning settings: the GPT-3, GPT-4, and GPT-4o
 * families. Every other model, including ones released after this was
 * written, gets reasoning summaries, so the live view shows its thinking; a
 * model that rejects them shows the provider's error.
 */
const NO_REASONING = /^(?:gpt-3|gpt-4|chatgpt-4|davinci|babbage)/;

/** The output item types that can be sent back as input. */
const REPLAYED = new Set(["message", "reasoning", "function_call"]);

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

/** Whether `model` takes reasoning settings. */
export function takesReasoning(model: string): boolean {
  return !NO_REASONING.test(model);
}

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
  const reasoning = takesReasoning(options.model)
    ? { reasoning: { summary: "auto" }, include: ["reasoning.encrypted_content"] }
    : {};
  return {
    async step(onEvent, signal) {
      const body = await post(
        options,
        { authorization: `Bearer ${options.key}` },
        {
          model: options.model,
          instructions: options.system,
          input,
          tools,
          stream: true,
          store: false,
          max_output_tokens: MAX_OUTPUT_TOKENS,
          ...reasoning,
        },
        signal,
      );
      const { output, result } = await readResponse(body, onEvent, options.key);
      // With `store: false` nothing is kept under an item's id, so items go
      // back without their ids; reasoning items keep their encrypted content.
      for (const item of output) {
        if (item.type !== undefined && REPLAYED.has(item.type)) {
          const { id: _id, status: _status, ...rest } = item;
          input.push(item.type === "reasoning" ? { ...rest, id: item.id } : rest);
        }
      }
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
  let final: ResponseEvent["response"] | undefined;
  // The streamed text and thinking, and the calls' ids, names, and arguments, share one budget.
  // The last event holds the whole response, and the stream reader caps each event.
  const spend = responseBudget();
  for await (const { data: event } of readJsonEvents<ResponseEvent>(body)) {
    if (event === "[DONE]") {
      break;
    }
    switch (event.type) {
      case "response.output_text.delta":
      case "response.refusal.delta":
        if (typeof event.delta === "string") {
          spend(event.delta);
          onEvent({ type: "text", text: event.delta });
        }
        break;
      case "response.reasoning_summary_text.delta":
        if (typeof event.delta === "string") {
          spend(event.delta);
          onEvent({ type: "thought", text: event.delta });
        }
        break;
      case "response.reasoning_summary_part.done":
        spend("\n\n");
        onEvent({ type: "thought", text: "\n\n" });
        break;
      case "response.completed":
      case "response.incomplete":
        final = event.response;
        break;
      case "response.failed":
        throw providerMessage(
          event.response?.error?.message ?? "The provider stopped the response.",
          key,
        );
      case "error":
        throw providerMessage(event.message ?? "The provider stopped the response.", key);
      default:
        break;
    }
  }
  // A stream that ends without the completed (or incomplete) response was
  // cut off: its function calls may be partial, so none of them run.
  if (final === undefined) {
    throw new ProviderError(null, ENDED_EARLY);
  }
  const output = final.output ?? [];
  const toolCalls: ToolCallRequest[] = output
    .filter((item) => item.type === "function_call")
    .map((item) => {
      const call = {
        id: String(item.call_id),
        name: String(item.name),
        arguments: typeof item.arguments === "string" ? item.arguments : "",
      };
      spend(call.id);
      spend(call.name);
      spend(call.arguments);
      return { id: call.id, name: call.name, input: parseToolInput(call.arguments) };
    });
  const refused = output.some(
    (item) =>
      item.type === "message" &&
      Array.isArray(item.content) &&
      item.content.some((part: { type?: string }) => part.type === "refusal"),
  );
  let stop: StepStop;
  if (final.status === "incomplete") {
    stop = final.incomplete_details?.reason === "content_filter" ? "refusal" : "max_tokens";
  } else if (refused) {
    stop = "refusal";
  } else {
    stop = toolCalls.length > 0 ? "tool_use" : "end_turn";
  }
  return { output, result: { stop, toolCalls } };
}
