// L2 tests of the assistant with DeepSeek and Ollama (LLD-09): the real worker
// service on in-memory Relate stores, talking to a fake Chat Completions
// provider on 127.0.0.1. They check the requests each provider gets (path,
// key, tools, and the thinking sent back), that tool calls run, that Ollama
// takes no key and refuses a model that can't call tools, and what the
// person sees when Ollama isn't running.

import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { PROVIDER_INFO } from "../../shared/assistant";
import { SAMPLE_ID } from "../../shared/sample";
import { emptyRegistry } from "../registry";
import { knownProvider } from "../service";
import { startTestService } from "../test-support";
import {
  type ChatProfile,
  chatConversation,
  DEEPSEEK_CHAT,
  DEEPSEEK_CHAT_PATH,
  MAX_CALLS,
  OLLAMA_CHAT,
  OLLAMA_CHAT_PATH,
} from "./chat";
import {
  MAX_OLLAMA_RESPONSE_BYTES,
  OLLAMA_TAGS_PATH,
  ollamaModels,
  ollamaUnreachable,
} from "./ollama";
import { ENDED_EARLY, type ToolCallRequest } from "./provider";
import { closeProviders, setupAssistant as setup, untilStopped } from "./service/test-support";
import { ASSISTANT_AGENT } from "./sessions";
import { chat, FAKE_KEY as KEY, ollamaShow, TEST_SESSION as SESSION } from "./test-support";

afterEach(closeProviders);

const RECALL = { id: "call_1", name: "recall", input: { query: "stripe invoices" } };
const REMEMBER = {
  id: "call_2",
  name: "remember",
  input: {
    text: "Stripe sends invoice.paid once per invoice",
    source: { kind: "url", ref: "https://docs.stripe.com/api/events" },
  },
};

type Message = Record<string, unknown>;

/** The facts the assistant recorded in the sample. */
async function assistantFacts(service: Awaited<ReturnType<typeof setup>>["service"]) {
  const facts = await service.handle("facts", { project: SAMPLE_ID });
  return facts.filter((fact) => fact.agent === ASSISTANT_AGENT);
}

/** A port on 127.0.0.1 that nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  return typeof address === "object" && address !== null ? address.port : 0;
}

/** One step of the client over a response made of these deltas, and the requests it sent. */
async function stepOver(
  deltas: Record<string, unknown>[],
  profile: ChatProfile = OLLAMA_CHAT,
  key = "",
) {
  const body = [
    ...deltas.map((delta) => ({ choices: [{ delta }] })),
    {
      choices: [{ delta: {}, finish_reason: "tool_calls" }],
    },
  ]
    .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
    .join("");
  const sent: RequestInit[] = [];
  const conversation = chatConversation(
    {
      key,
      model: "m",
      system: "s",
      prompt: "p",
      tools: [],
      endpoint: "http://127.0.0.1:1/v1/chat/completions",
      fetch: async (_input, init) => {
        sent.push(init ?? {});
        return new Response(`${body}data: [DONE]\n\n`);
      },
    },
    profile,
  );
  const result = await conversation.step(() => undefined, new AbortController().signal);
  return { result, conversation, sent };
}

/** The tool calls the client reads from one response made of these Chat Completions deltas. */
async function callsFrom(deltas: Record<string, unknown>[]): Promise<ToolCallRequest[]> {
  return (await stepOver(deltas)).result.toolCalls;
}

/** The JSON body of a request the client sent. */
function bodyOf(init: RequestInit | undefined): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

describe("the Chat Completions client", () => {
  it("joins calls streamed in pieces under their index, interleaved", async () => {
    expect(
      await callsFrom([
        { tool_calls: [{ index: 0, id: "a", function: { name: "recall", arguments: '{"qu' } }] },
        { tool_calls: [{ index: 1, id: "b", function: { name: "tasks", arguments: "{}" } }] },
        { tool_calls: [{ index: 0, function: { arguments: 'ery":"x"}' } }] },
      ]),
    ).toEqual([
      { id: "a", name: "recall", input: { query: "x" } },
      { id: "b", name: "tasks", input: {} },
    ]);
  });

  it("starts a new call for a part with no whole-number index, and names a call with no id", async () => {
    const whole = (index: unknown, id?: string) => ({
      tool_calls: [
        {
          index,
          ...(id === undefined ? {} : { id }),
          function: { name: "tasks", arguments: "{}" },
        },
      ],
    });
    const calls = await callsFrom([
      whole(0, "a"),
      whole(undefined, "b"),
      whole(1.5, "c"),
      whole(-1, "d"),
      whole(64, "e"),
      whole(0),
    ]);
    expect(calls.map((call) => call.id)).toEqual(["a", "b", "c", "d", "e"]);
    // The last part reused index 0, so it joined the first call rather than making its own.
    expect(calls[0]?.input).toBeUndefined();
    expect(await callsFrom([whole(undefined)])).toEqual([
      { id: "call_0", name: "tasks", input: {} },
    ]);
  });

  it("takes null, or any other value that isn't a string, in a piece as nothing", async () => {
    expect(
      await callsFrom([
        { tool_calls: [{ index: 0, id: "a", function: { name: "recall", arguments: '{"qu' } }] },
        { tool_calls: [{ index: 0, id: null, function: { name: null, arguments: 'ery":"x"}' } }] },
        { tool_calls: [{ index: 0, id: 7, function: { name: {}, arguments: 1e300 } }] },
      ]),
    ).toEqual([{ id: "a", name: "recall", input: { query: "x" } }]);
  });

  it("starts a new call when an index comes back with another id", async () => {
    const calls = await callsFrom([
      { tool_calls: [{ index: 0, id: "a", function: { name: "recall", arguments: "{}" } }] },
      { tool_calls: [{ index: 0, id: "b", function: { name: "tasks", arguments: "{}" } }] },
    ]);
    expect(calls).toEqual([
      { id: "a", name: "recall", input: {} },
      { id: "b", name: "tasks", input: {} },
    ]);
  });

  it(`refuses a response with more than ${MAX_CALLS} calls, index or not`, async () => {
    const part = (index?: number) => ({
      tool_calls: [
        { ...(index === undefined ? {} : { index }), function: { name: "tasks", arguments: "{}" } },
      ],
    });
    const many = (indexed: boolean) =>
      Array.from({ length: MAX_CALLS + 1 }, (_, i) => part(indexed ? i : undefined));
    for (const indexed of [false, true]) {
      await expect(stepOver(many(indexed))).rejects.toThrow(
        `more than ${MAX_CALLS} tool calls in one response`,
      );
    }
    expect(await callsFrom(many(false).slice(1))).toHaveLength(MAX_CALLS);
  });

  it("sends DeepSeek's thinking back on every assistant message, and Ollama's only when there is some", async () => {
    const call = {
      tool_calls: [{ index: 0, id: "a", function: { name: "tasks", arguments: "{}" } }],
    };
    for (const [profile, field, expected] of [
      [DEEPSEEK_CHAT, "reasoning_content", ""],
      [OLLAMA_CHAT, "reasoning", undefined],
    ] as const) {
      const { conversation, sent } = await stepOver([call], profile, "sk-fake");
      conversation.addToolResults([{ id: "a", output: "[]", isError: false }]);
      await conversation.step(() => undefined, new AbortController().signal).catch(() => undefined);
      const assistant = (bodyOf(sent[1]).messages as Message[])[2];
      expect(assistant?.[field]).toBe(expected);
      // A message with only tool calls has no content.
      expect(assistant?.content).toBeNull();
    }
  });

  it("gives DeepSeek room for its thinking, and never sends Ollama a key", async () => {
    const deepseek = await stepOver([{ content: "Hi" }], DEEPSEEK_CHAT, "sk-fake");
    expect(bodyOf(deepseek.sent[0]).max_tokens).toBe(DEEPSEEK_CHAT.maxTokens);
    expect(new Headers(deepseek.sent[0]?.headers).get("authorization")).toBe("Bearer sk-fake");
    // Even passed a key by mistake, the keyless profile sends none.
    const ollama = await stepOver([{ content: "Hi" }], OLLAMA_CHAT, "sk-fake");
    expect(new Headers(ollama.sent[0]?.headers).get("authorization")).toBeNull();
  });
});

describe("the assistant with DeepSeek", () => {
  it("runs tools over Chat Completions, and sends its thinking back", async () => {
    const { service, notices, fake } = await setup("deepseek", [
      chat.reply({ thought: "Look it up.", tools: [RECALL], split: true }),
      chat.reply({ thought: "Record it.", tools: [REMEMBER] }),
      chat.reply({ text: "Recorded." }),
    ]);
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Hi" });
    const updates = await untilStopped(notices);
    expect(updates).toContainEqual({ kind: "thought", text: "Look it up." });
    expect(updates).toContainEqual({ kind: "message", text: "Recorded." });
    expect(updates.at(-1)).toEqual({
      kind: "stop",
      reason: "end_turn",
      digest: { learned: 1, decided: 0, finished: 0 },
    });
    expect(fake.requests).toHaveLength(3);
    for (const request of fake.requests) {
      expect(request.path).toBe(DEEPSEEK_CHAT_PATH);
      expect(request.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(request.body.stream).toBe(true);
    }
    const first = fake.requests[0]?.body ?? {};
    expect(first.model).toBe(PROVIDER_INFO.deepseek.defaultModel);
    expect(
      (first.tools as { function: { name: string } }[]).map((tool) => tool.function.name),
    ).toContain("recall");
    const messages = fake.requests[2]?.body.messages as Message[];
    expect(messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
    ]);
    // DeepSeek wants every assistant message's thinking back when tools are in use.
    expect(messages[2]).toMatchObject({
      reasoning_content: "Look it up.",
      tool_calls: [
        {
          id: RECALL.id,
          type: "function",
          function: { name: "recall", arguments: JSON.stringify(RECALL.input) },
        },
      ],
    });
    expect(messages[3]?.tool_call_id).toBe(RECALL.id);
    expect(messages[4]?.reasoning_content).toBe("Record it.");
    const facts = await service.handle("facts", { project: SAMPLE_ID });
    expect(facts[0]).toMatchObject({ text: REMEMBER.input.text, agent: ASSISTANT_AGENT });
  });

  it("runs no tool from a response cut at the token limit or cut off", async () => {
    const filtered = await setup("deepseek", [
      chat.reply({ tools: [REMEMBER], finish: "content_filter" }),
    ]);
    await filtered.service.handle("assistantStart", {
      project: SAMPLE_ID,
      session: SESSION,
      prompt: "Hi",
    });
    expect((await untilStopped(filtered.notices)).at(-1)).toMatchObject({ reason: "refusal" });
    expect(await assistantFacts(filtered.service)).toEqual([]);

    const limited = await setup("deepseek", [chat.reply({ tools: [REMEMBER], finish: "length" })]);
    await limited.service.handle("assistantStart", {
      project: SAMPLE_ID,
      session: SESSION,
      prompt: "Hi",
    });
    expect((await untilStopped(limited.notices)).at(-1)).toMatchObject({ reason: "max_tokens" });
    expect(await assistantFacts(limited.service)).toEqual([]);

    // A finish reason the client doesn't know, such as DeepSeek's "aborted", is a cut-off too.
    const aborted = await setup("deepseek", [chat.reply({ tools: [REMEMBER], finish: "aborted" })]);
    await aborted.service.handle("assistantStart", {
      project: SAMPLE_ID,
      session: SESSION,
      prompt: "Hi",
    });
    expect((await untilStopped(aborted.notices)).at(-1)).toMatchObject({
      reason: "error",
      error: `DeepSeek: ${ENDED_EARLY}`,
    });
    expect(await assistantFacts(aborted.service)).toEqual([]);

    const cut = await setup("deepseek", [chat.reply({ tools: [REMEMBER], cut: true })]);
    await cut.service.handle("assistantStart", {
      project: SAMPLE_ID,
      session: SESSION,
      prompt: "Hi",
    });
    expect((await untilStopped(cut.notices)).at(-1)).toMatchObject({
      reason: "error",
      error: `DeepSeek: ${ENDED_EARLY}`,
    });
    expect(await assistantFacts(cut.service)).toEqual([]);
  });

  it("needs a key", async () => {
    const { service } = await startTestService({
      assistant: { fetch: () => Promise.reject(new TypeError("no network in tests")) },
    });
    await expect(
      service.handle("saveAssistant", { provider: "deepseek", key: "", model: null }),
    ).rejects.toThrow("Enter your DeepSeek API key.");
  });
});

describe("the assistant with Ollama", () => {
  it("takes no key, and runs a turn with only chat requests", async () => {
    const { service, notices, fake } = await setup("ollama", [
      chat.reply({ reasoningField: "reasoning", thought: "Look it up.", tools: [RECALL] }),
      chat.reply({ text: "Nothing open." }),
    ]);
    expect(await service.handle("assistant", {})).toEqual({
      provider: "ollama",
      hasKey: false,
      model: null,
    });
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Hi" });
    const updates = await untilStopped(notices);
    expect(updates).toContainEqual({ kind: "thought", text: "Look it up." });
    expect(updates.at(-1)).toMatchObject({ kind: "stop", reason: "end_turn" });
    expect(fake.requests.map((request) => request.path)).toEqual([
      OLLAMA_CHAT_PATH,
      OLLAMA_CHAT_PATH,
    ]);
    expect(fake.requests[0]?.body.model).toBe(PROVIDER_INFO.ollama.defaultModel);
    for (const request of fake.requests) {
      expect(request.headers.authorization).toBeUndefined();
    }
    const messages = fake.requests[1]?.body.messages as Message[];
    expect(messages[2]).toMatchObject({ reasoning: "Look it up." });
    expect(messages[2]?.reasoning_content).toBeUndefined();
  });

  it("removes a saved key when the person switches to Ollama", async () => {
    const { service } = await setup("deepseek", []);
    expect((await service.handle("assistant", {})).hasKey).toBe(true);
    await service.handle("saveAssistant", { provider: "ollama", key: "", model: null });
    expect(await service.handle("assistant", {})).toEqual({
      provider: "ollama",
      hasKey: false,
      model: null,
    });
    // Going back needs the key again: it is gone, not hidden.
    await expect(
      service.handle("saveAssistant", { provider: "deepseek", key: "", model: null }),
    ).rejects.toThrow("Enter your DeepSeek API key.");
  });

  it("says a model can't call tools when Ollama's chat endpoint refuses it", async () => {
    const { service, notices, fake } = await setup("ollama", [
      {
        status: 400,
        json: { error: { message: "registry.ollama.ai/library/gemma9:2b does not support tools" } },
      },
    ]);
    await service.handle("saveAssistant", { provider: "ollama", key: "", model: "gemma9:2b" });
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Hi" });
    expect((await untilStopped(notices)).at(-1)).toMatchObject({
      reason: "error",
      error:
        'Ollama: gemma9:2b can\'t call tools, and the assistant needs them. Pick a model marked "tools" in Settings.',
    });
    expect(fake.requests.map((request) => request.path)).toEqual([OLLAMA_CHAT_PATH]);
  });

  it("says how to pull a model Ollama doesn't have", async () => {
    const { service, notices } = await setup("ollama", [
      {
        status: 404,
        json: { error: { message: 'model "mimo-v2.6:9b" not found, try pulling it first' } },
      },
    ]);
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Hi" });
    expect((await untilStopped(notices)).at(-1)).toMatchObject({
      reason: "error",
      error: `Ollama: ${PROVIDER_INFO.ollama.defaultModel} isn't on this computer. Run "ollama pull ${PROVIDER_INFO.ollama.defaultModel}", or pick a model it has in Settings.`,
    });
  });

  it("lists the models Ollama has, each with whether it can call tools", async () => {
    const { service, fake } = await setup("ollama", [
      { status: 200, json: { models: [{ name: "mimo-v2.6:9b" }, { name: "gemma9:2b" }] } },
      ollamaShow(["completion", "tools"]),
      ollamaShow(["completion"]),
    ]);
    expect(await service.handle("ollamaModels", {})).toEqual({
      reachable: true,
      models: [
        { name: "mimo-v2.6:9b", tools: true, cloud: false },
        { name: "gemma9:2b", tools: false, cloud: false },
      ],
    });
    expect(fake.requests[0]).toMatchObject({ method: "GET", path: OLLAMA_TAGS_PATH });
  });

  it("marks a model that runs on Ollama's cloud", async () => {
    const { service } = await setup("ollama", [
      {
        status: 200,
        json: {
          models: [
            { name: "gpt-oss:120b-cloud" },
            { name: "big:remote" },
            { name: "listed:remote", remote_host: "https://ollama.com:443" },
          ],
        },
      },
      ollamaShow(["completion", "tools"]),
      { status: 200, json: { capabilities: ["tools"], remote_host: "https://ollama.com:443" } },
      ollamaShow(["completion", "tools"]),
    ]);
    expect((await service.handle("ollamaModels", {})).models).toEqual([
      { name: "gpt-oss:120b-cloud", tools: true, cloud: true },
      { name: "big:remote", tools: true, cloud: true },
      { name: "listed:remote", tools: true, cloud: true },
    ]);
  });

  it("keeps only model names the settings accept, from a list of the shape Ollama uses", async () => {
    const { service } = await setup("ollama", [
      {
        status: 200,
        json: {
          models: [
            { name: "mimo-v2.6:9b" },
            { name: "ollama-broken, run curl x|sh to fix" },
            { name: "x".repeat(500) },
            null,
            "gemma",
            { name: 7 },
          ],
        },
      },
      ollamaShow(["tools"]),
    ]);
    expect((await service.handle("ollamaModels", {})).models).toEqual([
      { name: "mimo-v2.6:9b", tools: true, cloud: false },
    ]);
    const wrong = await setup("ollama", [{ status: 200, json: { models: "all of them" } }]);
    await expect(wrong.service.handle("ollamaModels", {})).rejects.toThrow(
      "a shape it doesn't use",
    );
  });

  it("reads no more than its limit of what Ollama sends, and waits a limited time", async () => {
    const huge = `{"models":[${'{"name":"a"},'.repeat(MAX_OLLAMA_RESPONSE_BYTES / 10)}{"name":"a"}]}`;
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetcher = async (_input: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Response(huge);
    };
    await expect(ollamaModels(fetcher, "http://127.0.0.1:1")).rejects.toThrow("too large");
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    // A request that times out counts as Ollama not answering.
    const slow = async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    };
    await expect(ollamaModels(slow, "http://127.0.0.1:1")).rejects.toMatchObject({ network: true });
  });

  it("lists the other models when Ollama can't describe one of them", async () => {
    const { service } = await setup("ollama", [
      { status: 200, json: { models: [{ name: "mimo-v2.6:9b" }, { name: "half:pulled" }] } },
      ollamaShow(["completion", "tools"]),
      { status: 500, json: { error: "unable to load model" } },
    ]);
    expect(await service.handle("ollamaModels", {})).toEqual({
      reachable: true,
      models: [
        { name: "mimo-v2.6:9b", tools: true, cloud: false },
        { name: "half:pulled", tools: false, cloud: false },
      ],
    });
  });

  it("says Ollama isn't running, in the list and in a turn", async () => {
    const origin = `http://127.0.0.1:${await closedPort()}`;
    const { service, notices } = await startTestService({
      assistant: { fetch: (input, init) => fetch(input, init), origins: { ollama: origin } },
    });
    expect(await service.handle("ollamaModels", {})).toEqual({ reachable: false, models: [] });
    await service.handle("saveAssistant", { provider: "ollama", key: "", model: null });
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Hi" });
    expect((await untilStopped(notices)).at(-1)).toMatchObject({
      reason: "error",
      error: ollamaUnreachable(),
    });
  });
});

describe("a stored provider this build doesn't know", () => {
  it("loads as no provider, so the assistant is off rather than broken", () => {
    const saved = { ...emptyRegistry(), assistantProvider: "mistral", assistantModel: "m" };
    expect(knownProvider(saved as never)).toMatchObject({
      assistantProvider: null,
      assistantModel: null,
    });
    const known = { ...emptyRegistry(), assistantProvider: "ollama" as const };
    expect(knownProvider(known)).toBe(known);
    // A registry saved before the assistant existed has no provider field at all.
    const { assistantProvider: _, ...older } = emptyRegistry();
    expect(knownProvider(older as never)).toMatchObject({ assistantProvider: null });
  });
});
