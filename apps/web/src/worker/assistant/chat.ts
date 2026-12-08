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
  responseBudget,
  type StepStop,
  type ToolCallRequest,
  type ToolResult,
} from "./provider";

/** The Chat Completions path. DeepSeek serves it at its root, Ollama under /v1. */
export const DEEPSEEK_CHAT_PATH = "/chat/completions";
export const OLLAMA_CHAT_PATH = "/v1/chat/completions";

/** The field a provider streams its thinking in, and wants it back in. */
export type ReasoningField = "reasoning_content" | "reasoning";

/** How one provider speaks Chat Completions. */
export type ChatProfile = {
  reasoningField: ReasoningField;
  /** Whether every assistant message goes back with its thinking field, empty or not. */
  alwaysSendReasoning: boolean;
  /** Whether the request carries the key. A keyless provider never gets one, whatever is passed. */
  sendsKey: boolean;
  /** The most output tokens, thinking included, one response may use. */
  maxTokens: number;
};

/**
 * DeepSeek. It answers 400 when a conversation with tools leaves any
 * assistant message's `reasoning_content` out, even for a turn without a tool
 * call (https://api-docs.deepseek.com/guides/thinking_mode). Thinking is on
 * by default and counts toward `max_tokens`, whose default in thinking mode
 * is 64K (https://api-docs.deepseek.com/api/create-chat-completion), so a
 * long chain of thought before a tool call isn't cut at the 16K other
 * providers get.
 */
export const DEEPSEEK_CHAT: ChatProfile = {
  reasoningField: "reasoning_content",
  alwaysSendReasoning: true,
  sendsKey: true,
  maxTokens: 64_000,
};

/** Ollama on this computer: no key, and `reasoning` is optional on the way back. */
export const OLLAMA_CHAT: ChatProfile = {
  reasoningField: "reasoning",
  alwaysSendReasoning: false,
  sendsKey: false,
  maxTokens: MAX_OUTPUT_TOKENS,
};

type Message = Record<string, unknown>;

type Call = { id: string; name: string; arguments: string };

/**
 * The most tool calls one response may hold. A response with more is the
 * provider's error, and none of its calls run. The turn refuses calls past
 * its own, lower limit, but every call read here goes back in the next
 * request, so this keeps a broken or hostile server from growing it.
 */
export const MAX_CALLS = 64;

/** One piece of a tool call. Each field is checked: a server may send null or any other JSON. */
type ToolCallDelta = {
  index?: unknown;
  id?: unknown;
  function?: { name?: unknown; arguments?: unknown };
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

/** Starts a Chat Completions conversation with one provider. */
export function chatConversation(
  options: ConversationOptions,
  profile: ChatProfile,
): ProviderConversation {
  const { reasoningField } = profile;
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
        profile.sendsKey ? { authorization: `Bearer ${options.key}` } : {},
        {
          model: options.model,
          messages,
          tools,
          stream: true,
          max_tokens: profile.maxTokens,
        },
        signal,
      );
      let text = "";
      let thought = "";
      // Thinking, text, and every call's id, name, and arguments share one budget.
      const spend = responseBudget();
      let finish: string | undefined;
      const calls: Call[] = [];
      // The call last started under each index the provider sent.
      const byIndex = new Map<number, Call>();
      const start = (): Call => {
        if (calls.length >= MAX_CALLS) {
          throw new ProviderError(
            null,
            `The provider sent more than ${MAX_CALLS} tool calls in one response. None of them ran.`,
          );
        }
        const call = { id: "", name: "", arguments: "" };
        calls.push(call);
        return call;
      };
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
          spend(thinking);
          thought += thinking;
          onEvent({ type: "thought", text: thinking });
        }
        if (typeof delta?.content === "string" && delta.content !== "") {
          spend(delta.content);
          text += delta.content;
          onEvent({ type: "text", text: delta.content });
        }
        for (const part of delta?.tool_calls ?? []) {
          // A call streams in pieces under one index; Ollama sends each whole. A part without a
          // whole-number index, or with an index whose call has another id, starts a new call.
          const index =
            typeof part.index === "number" && Number.isInteger(part.index) && part.index >= 0
              ? part.index
              : undefined;
          const previous = index === undefined ? undefined : byIndex.get(index);
          const reused =
            previous !== undefined &&
            typeof part.id === "string" &&
            part.id !== "" &&
            previous.id !== "" &&
            part.id !== previous.id;
          const call = previous === undefined || reused ? start() : previous;
          if (index !== undefined) {
            byIndex.set(index, call);
          }
          // Only strings are kept: some servers send null for a field a later piece leaves out.
          if (call.id === "" && typeof part.id === "string") {
            spend(part.id);
            call.id = part.id;
          }
          const name = typeof part.function?.name === "string" ? part.function.name : "";
          const json = typeof part.function?.arguments === "string" ? part.function.arguments : "";
          spend(name);
          spend(json);
          call.name += name;
          call.arguments += json;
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
      const made = cutShort ? [] : calls;
      const toolCalls: ToolCallRequest[] = made.map((call, index) => ({
        id: call.id === "" ? `call_${index}` : call.id,
        name: call.name,
        input: parseToolInput(call.arguments),
      }));
      messages.push({
        role: "assistant",
        // A message with only tool calls has no content, as the Chat Completions format writes it.
        content: text === "" && toolCalls.length > 0 ? null : text,
        ...(thought === "" && !profile.alwaysSendReasoning ? {} : { [reasoningField]: thought }),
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
