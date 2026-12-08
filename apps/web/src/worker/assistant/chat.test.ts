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
import { startTestService } from "../test-support";
import { DEEPSEEK_CHAT_PATH, OLLAMA_CHAT_PATH } from "./chat";
import { OLLAMA_SHOW_PATH, OLLAMA_TAGS_PATH } from "./ollama";
import { ENDED_EARLY } from "./provider";
import { closeProviders, setupAssistant as setup, untilStopped } from "./service/test-support";
import { ASSISTANT_AGENT, ollamaUnreachable } from "./sessions";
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
    const limited = await setup("deepseek", [chat.reply({ tools: [REMEMBER], finish: "length" })]);
    await limited.service.handle("assistantStart", {
      project: SAMPLE_ID,
      session: SESSION,
      prompt: "Hi",
    });
    expect((await untilStopped(limited.notices)).at(-1)).toMatchObject({ reason: "max_tokens" });
    expect(await assistantFacts(limited.service)).toEqual([]);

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
  it("takes no key, checks the model can call tools, and runs a turn", async () => {
    const { service, notices, fake } = await setup("ollama", [
      ollamaShow(["completion", "tools", "thinking"]),
      chat.reply({ reasoningField: "reasoning", thought: "Look it up.", tools: [RECALL] }),
      chat.reply({ text: "Nothing open." }),
    ]);
    // Saving Ollama keeps no key, even the one the setup saved first.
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
      OLLAMA_SHOW_PATH,
      OLLAMA_CHAT_PATH,
      OLLAMA_CHAT_PATH,
    ]);
    expect(fake.requests[0]?.body).toEqual({ model: PROVIDER_INFO.ollama.defaultModel });
    for (const request of fake.requests) {
      expect(request.headers.authorization).toBeUndefined();
    }
    const messages = fake.requests[2]?.body.messages as Message[];
    expect(messages[2]).toMatchObject({ reasoning: "Look it up." });
    expect(messages[2]?.reasoning_content).toBeUndefined();
  });

  it("refuses a model that can't call tools, before any chat request", async () => {
    const { service, notices, fake } = await setup("ollama", [ollamaShow(["completion"])]);
    await service.handle("saveAssistant", { provider: "ollama", key: "", model: "gemma9:2b" });
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Hi" });
    expect((await untilStopped(notices)).at(-1)).toMatchObject({
      reason: "error",
      error:
        'Ollama: gemma9:2b can\'t call tools, and the assistant needs them. Pick a model marked "tools" in Settings.',
    });
    expect(fake.requests.map((request) => request.path)).toEqual([OLLAMA_SHOW_PATH]);
  });

  it("says how to pull a model Ollama doesn't have", async () => {
    const { service, notices } = await setup("ollama", [
      { status: 404, json: { error: "model not found" } },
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
        { name: "mimo-v2.6:9b", tools: true },
        { name: "gemma9:2b", tools: false },
      ],
    });
    expect(fake.requests[0]).toMatchObject({ method: "GET", path: OLLAMA_TAGS_PATH });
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
