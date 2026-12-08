// The Chat Completions client, for the providers that speak OpenAI's older
// chat format: DeepSeek (https://api-docs.deepseek.com/api/create-chat-completion)
// and Ollama on this computer (https://docs.ollama.com/api/openai-compatibility).
// It streams, keeps the whole conversation itself, and sends it every step.
//
// Both stream the model's thinking beside the answer, under a field of their
// own: DeepSeek's `reasoning_content`, Ollama's `reasoning`. DeepSeek answers
// 400 when a conversation with tools leaves its thinking out of a later
// request (https://api-docs.deepseek.com/guides/thinking_mode), so each
// assistant message goes back with its thinking, under the same field.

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
  type StepStop,
  type ToolCallRequest,
  type ToolResult,
} from "./provider";

/** The Chat Completions path. DeepSeek serves it at its root, Ollama under /v1. */
export const DEEPSEEK_CHAT_PATH = "/chat/completions";
export const OLLAMA_CHAT_PATH = "/v1/chat/completions";

/** The field a provider streams its thinking in, and wants it back in. */
export type ReasoningField = "reasoning_content" | "reasoning";

type Message = Record<string, unknown>;

/** The most tool calls one response is read with. The turn refuses calls past its own, lower limit. */
const MAX_CALLS = 64;

type ToolCallDelta = {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
};

type Chunk = {
  choices?: {
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: ToolCallDelta[];
    };
    finish_reason?: string | null;
  }[];
  error?: { message?: string };
};

const STOPS: Record<string, StepStop> = {
  stop: "end_turn",
  tool_calls: "tool_use",
  length: "max_tokens",
  content_filter: "refusal",
};

/** Starts a Chat Completions conversation. `key` is empty for a provider that takes none. */
export function chatConversation(
  options: ConversationOptions,
  reasoningField: ReasoningField,
): ProviderConversation {
  const messages: Message[] = [
    { role: "system", content: options.system },
    { role: "user", content: options.prompt },
  ];
  const tools = options.tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }));
  return {
    async step(onEvent, signal) {
      const body = await post(
        options,
        options.key === "" ? {} : { authorization: `Bearer ${options.key}` },
        {
          model: options.model,
          messages,
          tools,
          stream: true,
          max_tokens: MAX_OUTPUT_TOKENS,
        },
        signal,
      );
      let text = "";
      let thought = "";
      let finish: string | undefined;
      const calls: { id: string; name: string; arguments: string }[] = [];
      for await (const { data: chunk } of readJsonEvents<Chunk>(body)) {
        if (chunk === "[DONE]") {
          break;
        }
        if (chunk.error !== undefined) {
          throw providerMessage(
            chunk.error.message ?? "The provider stopped the response.",
            options.key,
          );
        }
        const choice = chunk.choices?.[0];
        const delta = choice?.delta;
        const thinking = delta?.[reasoningField];
        if (typeof thinking === "string" && thinking !== "") {
          thought += thinking;
          onEvent({ type: "thought", text: thinking });
        }
        if (typeof delta?.content === "string" && delta.content !== "") {
          text += delta.content;
          onEvent({ type: "text", text: delta.content });
        }
        for (const part of delta?.tool_calls ?? []) {
          // A call streams in pieces under one index; Ollama sends each whole.
          // The index comes from the provider: anything but a small whole number starts a new call.
          const raw = part.index;
          const index =
            typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw < MAX_CALLS
              ? raw
              : calls.length;
          let call = calls[index];
          if (call === undefined) {
            call = { id: "", name: "", arguments: "" };
            calls[index] = call;
          }
          call.id ||= part.id ?? "";
          call.name += part.function?.name ?? "";
          call.arguments += part.function?.arguments ?? "";
        }
        if (typeof choice?.finish_reason === "string") {
          finish = choice.finish_reason;
        }
      }
      // Without a finish reason the stream was cut off, and a reason this client doesn't know
      // (DeepSeek's `aborted` or `insufficient_system_resource`) means the same: its tool calls
      // may be partial, so none run and the answer isn't taken as complete.
      const known = finish === undefined ? undefined : STOPS[finish];
      if (known === undefined) {
        throw new ProviderError(null, ENDED_EARLY);
      }
      // A response cut at the token limit or by a filter may hold partial calls: none run.
      const cutShort = finish === "length" || finish === "content_filter";
      const made = cutShort ? [] : calls.filter((call) => call !== undefined);
      const toolCalls: ToolCallRequest[] = made.map((call, index) => ({
        id: call.id === "" ? `call_${index}` : call.id,
        name: call.name,
        input: parseToolInput(call.arguments),
      }));
      messages.push({
        role: "assistant",
        content: text,
        ...(thought === "" ? {} : { [reasoningField]: thought }),
        ...(toolCalls.length === 0
          ? {}
          : {
              tool_calls: toolCalls.map((call, index) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: made[index]?.arguments ?? "" },
              })),
            }),
      });
      // A finished response that made calls asks for their results, whatever its finish reason says.
      const stop = cutShort ? known : toolCalls.length > 0 ? "tool_use" : known;
      return { stop, toolCalls };
    },
    addToolResults(results: ToolResult[]) {
      for (const result of results) {
        messages.push({ role: "tool", tool_call_id: result.id, content: result.output });
      }
    },
  };
}
