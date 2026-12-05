// L2 tests of the built-in assistant (LLD-09 section 3): the real worker
// service on in-memory Relate stores, talking to a fake provider on
// 127.0.0.1 that streams scripted responses with tool calls. They check that
// the key goes only into the requests to the provider, that the tools write
// events, and that the session updates have the agent view's shape.

import { afterEach, describe, expect, it } from "vitest";
import type { SessionUpdate } from "../../app/agent/session";
import type { AssistantProvider } from "../../shared/assistant";
import type { Notice } from "../../shared/protocol";
import { SAMPLE_ID } from "../sample";
import { startTestService } from "../test-support";
import { ANTHROPIC_BROWSER_HEADER } from "./anthropic";
import { ASSISTANT_AGENT } from "./sessions";
import {
  anthropic,
  type FakeProvider,
  openai,
  type ScriptedReply,
  startFakeProvider,
} from "./test-support";
import { ASSISTANT_STEP_LIMIT } from "./turn";

const KEY = "sk-ant-fake-key-for-tests-0123456789";
const SESSION = "0b0c5a6e-4d0e-4a59-9a43-6b1f2c3d4e5f";

let providers: FakeProvider[] = [];

afterEach(async () => {
  await Promise.all(providers.map((provider) => provider.close()));
  providers = [];
});

async function setup(provider: AssistantProvider, script: ScriptedReply[]) {
  const fake = await startFakeProvider(script);
  providers.push(fake);
  const fetched: { url: string; init: RequestInit | undefined }[] = [];
  const test = await startTestService({
    assistant: {
      fetch: (input, init) => {
        fetched.push({ url: String(input), init });
        return fetch(input, init);
      },
      origins: { [provider]: fake.origin },
    },
  });
  await test.service.handle("saveAssistant", { provider, key: KEY, model: null });
  return { ...test, fake, fetched };
}

function updatesOf(notices: Notice[], session = SESSION): SessionUpdate[] {
  return notices.flatMap((notice) =>
    notice.kind === "assistant" && notice.session === session ? [notice.update] : [],
  );
}

async function untilStopped(notices: Notice[], session = SESSION): Promise<SessionUpdate[]> {
  for (let i = 0; i < 400; i++) {
    const updates = updatesOf(notices, session);
    if (updates.some((update) => update.kind === "stop")) {
      return updates;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The session never stopped.");
}

/** The tool results the provider got in its request number `index`. */
function toolResults(fake: FakeProvider, index: number) {
  const messages = (fake.requests[index]?.body.messages ?? []) as { content: unknown }[];
  return (messages[2]?.content ?? []) as { is_error?: boolean; content: string }[];
}

const RECALL = { id: "toolu_1", name: "recall", input: { query: "stripe invoices" } };
const PLAN = {
  id: "toolu_2",
  name: "update_plan",
  input: {
    entries: [
      { content: "Read why invoices changed", priority: "high", status: "completed" },
      { content: "Record what I learned", priority: "medium", status: "in_progress" },
    ],
  },
};
const REMEMBER = {
  id: "toolu_3",
  name: "remember",
  input: {
    text: "Stripe sends invoice.paid once per invoice",
    source: { kind: "url", ref: "https://docs.stripe.com/api/events" },
    scope: "project",
  },
};
const DECIDE = {
  id: "toolu_4",
  name: "decide",
  input: { choice: "Retry webhooks from a queue", reason: "Handlers time out under load" },
};

describe("the assistant with Anthropic", () => {
  it("streams a turn with tool calls, writes events, and sends the key only to the provider", async () => {
    const { service, notices, fake, fetched } = await setup("anthropic", [
      anthropic.reply({ thought: "The brief first. ", tools: [RECALL, PLAN] }),
      anthropic.reply({ text: "Recording it. ", tools: [REMEMBER, DECIDE] }),
      anthropic.reply({ text: "Done." }),
    ]);
    const started = await service.handle("assistantStart", {
      project: SAMPLE_ID,
      session: SESSION,
      prompt: "What did we decide about invoices?",
    });
    expect(started).toEqual({ session: SESSION });
    const updates = await untilStopped(notices);

    // The view's shape: plan, thought chunks, a read tool call, memory rows, the stop.
    expect(updates).toContainEqual({ kind: "thought", text: "The brief first. " });
    expect(updates).toContainEqual({ kind: "plan", entries: PLAN.input.entries });
    const call = updates.find((update) => update.kind === "tool_call");
    expect(call).toMatchObject({
      kind: "tool_call",
      call: { kind: "search", status: "in_progress" },
    });
    expect(updates).toContainEqual({
      kind: "tool_call_update",
      id: call?.kind === "tool_call" ? call.call.id : "",
      patch: { status: "completed" },
    });
    const memory = updates.filter((update) => update.kind === "memory");
    expect(memory.map((update) => update.kind === "memory" && update.action.text)).toEqual([
      "Recorded a fact: Stripe sends invoice.paid once per invoice",
      "Recorded a decision: Retry webhooks from a queue",
    ]);
    expect(updates.at(-1)).toEqual({
      kind: "stop",
      reason: "end_turn",
      digest: { learned: 1, decided: 1, finished: 0 },
    });
    const message = updates
      .flatMap((update) => (update.kind === "message" ? [update.text] : []))
      .join("");
    expect(message).toBe("Recording it. Done.");

    // The tools wrote real events, tagged with the assistant's agent name.
    const facts = await service.handle("facts", { project: SAMPLE_ID });
    expect(facts[0]).toMatchObject({ text: REMEMBER.input.text, agent: ASSISTANT_AGENT });
    const decisions = await service.handle("decisions", { project: SAMPLE_ID });
    expect(decisions[0]).toMatchObject({ choice: DECIDE.input.choice, agent: ASSISTANT_AGENT });
    expect(notices).toContainEqual(
      expect.objectContaining({ kind: "changed", project: SAMPLE_ID }),
    );

    // The key went only to the provider, in its header, and nowhere else.
    expect(fetched.map((item) => item.url)).toEqual([
      `${fake.origin}/v1/messages`,
      `${fake.origin}/v1/messages`,
      `${fake.origin}/v1/messages`,
    ]);
    for (const request of fake.requests) {
      expect(request.headers["x-api-key"]).toBe(KEY);
      expect(request.headers[ANTHROPIC_BROWSER_HEADER]).toBe("true");
      expect(request.headers.authorization).toBeUndefined();
      expect(JSON.stringify(request.body)).not.toContain(KEY);
    }
    expect(JSON.stringify(notices)).not.toContain(KEY);
    expect(JSON.stringify(await service.handle("assistant", {}))).not.toContain(KEY);

    // The request: the default model, the ten tools and the plan tool, adaptive thinking.
    const first = fake.requests[0]?.body ?? {};
    expect(first.model).toBe("claude-sonnet-5-5");
    expect(first.stream).toBe(true);
    expect(first.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect((first.tools as { name: string }[]).map((tool) => tool.name)).toEqual([
      "brief",
      "recall",
      "remember",
      "decide",
      "work",
      "tasks",
      "claim",
      "release",
      "handoff",
      "timeline",
      "update_plan",
    ]);
    expect(first.temperature).toBeUndefined();
    const remember = (first.tools as { name: string; input_schema: Record<string, unknown> }[])[2];
    expect(remember?.input_schema).toMatchObject({
      type: "object",
      required: ["text", "source"],
      properties: { scope: { enum: ["private", "project"] } },
    });
    expect(remember?.input_schema.$schema).toBeUndefined();

    // The thinking block and its signature go back unchanged, with the tool results.
    const second = fake.requests[1]?.body.messages as { role: string; content: unknown }[];
    expect(second[1]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "The brief first. ", signature: "sig-abc" },
        { type: "tool_use", id: "toolu_1", name: "recall", input: RECALL.input },
        { type: "tool_use", id: "toolu_2", name: "update_plan", input: PLAN.input },
      ],
    });
    const results = second[2]?.content as { tool_use_id: string; content: string }[];
    expect(results.map((result) => result.tool_use_id)).toEqual(["toolu_1", "toolu_2"]);
    const recalled = JSON.parse(results[0]?.content ?? "{}") as {
      decisions: { rows: { choice: string }[] };
    };
    expect(recalled.decisions.rows.length).toBeGreaterThan(0);
  });

  it("answers a bad tool call with an error the model can fix, and shows it as failed", async () => {
    const { service, notices, fake } = await setup("anthropic", [
      anthropic.reply({
        tools: [{ id: "toolu_9", name: "claim", input: { task: "not-an-id", until: "2h" } }],
      }),
      anthropic.reply({ text: "I couldn't claim it." }),
    ]);
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Go" });
    const updates = await untilStopped(notices);
    expect(updates).toContainEqual(
      expect.objectContaining({
        kind: "tool_call",
        call: expect.objectContaining({ status: "failed", title: "Couldn't claim" }),
      }),
    );
    const results = toolResults(fake, 1);
    expect(results[0]?.is_error).toBe(true);
    expect(results[0]?.content).toContain("must be an ID of 64 lowercase hex characters");
  });

  it("refuses to store a secret, as the daemon does", async () => {
    const { service, notices, fake } = await setup("anthropic", [
      anthropic.reply({
        tools: [
          {
            id: "toolu_5",
            name: "remember",
            input: { text: `The key is ${KEY}`, source: { kind: "other", ref: "chat" } },
          },
        ],
      }),
      anthropic.reply({ text: "Not stored." }),
    ]);
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Go" });
    const updates = await untilStopped(notices);
    expect(updates.at(-1)).toMatchObject({ digest: { learned: 0 } });
    const results = toolResults(fake, 1);
    expect(results[0]?.content).toContain("Commons never stores secrets");
  });

  it("stops at the step limit and says so", async () => {
    const loop = Array.from({ length: ASSISTANT_STEP_LIMIT + 2 }, (_, i) =>
      anthropic.reply({ tools: [{ id: `t${i}`, name: "work", input: {} }] }),
    );
    const { service, notices, fake } = await setup("anthropic", loop);
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Go" });
    const updates = await untilStopped(notices);
    expect(fake.requests).toHaveLength(ASSISTANT_STEP_LIMIT);
    expect(updates).toContainEqual(
      expect.objectContaining({
        kind: "message",
        text: expect.stringContaining(`Stopped after ${ASSISTANT_STEP_LIMIT} steps`),
      }),
    );
  });

  it("can be cancelled while the provider is still answering", async () => {
    const { service, notices } = await setup("anthropic", [{ hang: true }]);
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Go" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await service.handle("assistantCancel", { session: SESSION })).toEqual({
      cancelled: true,
    });
    const updates = await untilStopped(notices);
    expect(updates.at(-1)).toMatchObject({ kind: "stop", reason: "cancelled" });
  });

  it("shows the provider's error without the key, even if the provider echoes it", async () => {
    const { service, notices } = await setup("anthropic", [
      { status: 401, json: { error: { message: `invalid x-api-key ${KEY}` } } },
    ]);
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Go" });
    const updates = await untilStopped(notices);
    const message = updates.find((update) => update.kind === "message");
    expect(message).toMatchObject({ text: expect.stringContaining("answered 401") });
    expect(JSON.stringify(notices)).not.toContain(KEY);
  });

  it("uses the model picked in settings, and keeps the key when only the model changes", async () => {
    const { service, notices, fake } = await setup("anthropic", [anthropic.reply({ text: "Hi" })]);
    const saved = await service.handle("saveAssistant", {
      provider: "anthropic",
      key: "",
      model: "claude-opus-5-5",
    });
    expect(saved).toEqual({ provider: "anthropic", hasKey: true, model: "claude-opus-5-5" });
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Hi" });
    await untilStopped(notices);
    expect(fake.requests[0]?.body.model).toBe("claude-opus-5-5");
    expect(fake.requests[0]?.headers["x-api-key"]).toBe(KEY);
    await expect(
      service.handle("saveAssistant", { provider: "openai", key: "", model: null }),
    ).rejects.toThrow("Enter your OpenAI API key.");
    await expect(
      service.handle("saveAssistant", { provider: "anthropic", key: "", model: "bad model!" }),
    ).rejects.toThrow("A model id");
  });
});

describe("the assistant with OpenAI", () => {
  it("streams a turn over the Responses API and sends reasoning items back", async () => {
    const { service, notices, fake } = await setup("openai", [
      openai.reply({ thought: "Look it up.", tools: [RECALL] }),
      openai.reply({ tools: [REMEMBER] }),
      openai.reply({ text: "Recorded." }),
    ]);
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Hi" });
    const updates = await untilStopped(notices);
    expect(updates).toContainEqual({ kind: "thought", text: "Look it up." });
    expect(updates.at(-1)).toEqual({
      kind: "stop",
      reason: "end_turn",
      digest: { learned: 1, decided: 0, finished: 0 },
    });
    for (const request of fake.requests) {
      expect(request.path).toBe("/v1/responses");
      expect(request.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(request.headers["x-api-key"]).toBeUndefined();
      expect(request.body.store).toBe(false);
    }
    const first = fake.requests[0]?.body ?? {};
    expect(first.model).toBe("gpt-6.2-astra");
    expect(first.reasoning).toEqual({ summary: "auto" });
    const input = fake.requests[1]?.body.input as Record<string, unknown>[];
    expect(input.map((item) => item.type ?? item.role)).toEqual([
      "user",
      "reasoning",
      "function_call",
      "function_call_output",
    ]);
    expect(input[1]?.encrypted_content).toBe("enc-xyz");
    expect(input[3]?.call_id).toBe(RECALL.id);
    const facts = await service.handle("facts", { project: SAMPLE_ID });
    expect(facts[0]).toMatchObject({ text: REMEMBER.input.text, agent: ASSISTANT_AGENT });
  });
});

describe("the assistant with no key", () => {
  it("refuses to start, and calls no provider", async () => {
    const fetched: string[] = [];
    const { service, notices } = await startTestService({
      assistant: {
        fetch: async (input) => {
          fetched.push(String(input));
          throw new TypeError("unreachable");
        },
      },
    });
    expect(await service.handle("assistant", {})).toEqual({
      provider: null,
      hasKey: false,
      model: null,
    });
    await expect(
      service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Hi" }),
    ).rejects.toThrow("Add an API key in Settings");
    expect(fetched).toEqual([]);
    expect(updatesOf(notices)).toEqual([]);
  });

  it("checks the session id and the request", async () => {
    const { service } = await setup("anthropic", []);
    await expect(
      service.handle("assistantStart", { project: SAMPLE_ID, session: "x", prompt: "Hi" }),
    ).rejects.toThrow("UUID");
    await expect(
      service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: " " }),
    ).rejects.toThrow("A request is required");
  });
});
