// @vitest-environment happy-dom
// L1 component tests of the built-in assistant's screens: the setup text,
// the disabled state with no key, the settings form, and a live session
// rendered by the agent view from the worker's notices.

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { DEEPSEEK_PRIVACY_URL, PROVIDER_INFO } from "../../shared/assistant";
import type { Method, Notice, Params, AssistantSettings as Settings } from "../../shared/protocol";
import { SAMPLE_ID } from "../../shared/sample";
import { renderWith, serviceClient } from "../../test/render";
import { startTestService } from "../../worker/test-support";
import type { SessionUpdate } from "../agent/session";
import type { Client } from "../client";
import { Agent, digestSentence } from "../screens/Agent";
import { SHARE_NOTE } from "./AssistantPanel";
import { AssistantSettings } from "./AssistantSettings";
import { forgetAssistantSessions } from "./source";

afterEach(forgetAssistantSessions);

const SCRIPT: SessionUpdate[] = [
  {
    kind: "plan",
    entries: [{ content: "Read the brief", priority: "high", status: "in_progress" }],
  },
  { kind: "thought", text: "Start with what changed." },
  {
    kind: "tool_call",
    call: {
      id: "tool-1",
      title: "Read what changed in the project",
      kind: "read",
      status: "in_progress",
      locations: [],
      content: [],
    },
  },
  { kind: "tool_call_update", id: "tool-1", patch: { status: "completed" } },
  {
    kind: "memory",
    action: {
      id: "tool-2-0",
      text: "Recorded a decision: retry webhooks from a queue",
      link: { kind: "decision", title: "retry webhooks from a queue" },
      effect: "decided",
    },
  },
  { kind: "message", text: "Recorded the decision." },
  { kind: "stop", reason: "end_turn", digest: { learned: 0, decided: 1, finished: 0 } },
];

/** A client with a saved key whose assistant replays `script` as notices. */
function liveClient(settings: Settings, script: SessionUpdate[] = SCRIPT) {
  const listeners = new Set<(notice: Notice) => void>();
  const calls: { method: Method; params: unknown }[] = [];
  const client: Client = {
    call: async <M extends Method>(method: M, params: Params<M>) => {
      calls.push({ method, params });
      if (method === "assistant") {
        return settings as never;
      }
      if (method === "assistantStart") {
        const { session } = params as Params<"assistantStart">;
        setTimeout(() => {
          for (const update of script) {
            for (const listener of listeners) {
              listener({ kind: "assistant", session, update });
            }
          }
        }, 0);
        return { session } as never;
      }
      return (method === "assistantRespond" ? { answered: true } : { cancelled: true }) as never;
    },
    onNotice: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { client, calls };
}

describe("The assistant on the agent screen", () => {
  it("is clearly off with no key, names the providers and models, and the example still plays", async () => {
    const { service } = await startTestService();
    renderWith(serviceClient(service), <Agent project={SAMPLE_ID} />);
    expect(await screen.findByText("The assistant is off")).toBeTruthy();
    const setup = screen.getByRole("region", { name: "Built-in assistant" }).textContent ?? "";
    for (const info of Object.values(PROVIDER_INFO)) {
      expect(setup).toContain(info.label);
      expect(setup).toContain(info.defaultModel);
    }
    expect(setup).toContain("Your key stays in this browser, encrypted.");
    expect(setup).toContain("Enter the key in Settings, under Assistant.");
    expect(setup).toContain("What it reads, private facts included, goes to that provider.");
    expect(setup).toContain("DeepSeek, stored in China");
    expect(setup).toContain("It asks before sharing a fact or replacing a decision.");
    const rows = screen.getAllByRole("row").map((row) => row.textContent ?? "");
    expect(rows[0]).toBe("ProviderDefault modelWhere data goes");
    expect(rows).toHaveLength(Object.keys(PROVIDER_INFO).length + 1);
    expect(rows.find((row) => row.startsWith("Ollama"))).toContain("This computer");
    expect(rows.find((row) => row.startsWith("Ollama"))).toContain("OLLAMA_ORIGINS");
    expect(screen.getByRole("link", { name: "privacy policy" }).getAttribute("href")).toBe(
      DEEPSEEK_PRIVACY_URL,
    );
    const link = screen.getByRole("link", { name: "Set it up in Settings" });
    expect(link.getAttribute("href")).toBe(`#/p/${SAMPLE_ID}/settings`);
    expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Play a recorded example" }));
    expect(screen.getByText(/Recorded example. Not a live agent/)).toBeTruthy();
  });

  it("renders a live session from the worker's notices in the agent view", async () => {
    const { client, calls } = liveClient({ provider: "anthropic", hasKey: true, model: null });
    renderWith(client, <Agent project={SAMPLE_ID} />);
    const box = await screen.findByLabelText("Your request");
    expect(screen.getByText(/Uses Anthropic claude-sonnet-5-5/)).toBeTruthy();
    await userEvent.type(box, "What changed?");
    await userEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText(SHARE_NOTE)).toBeTruthy();
    expect(screen.getByText(/Live: the built-in assistant, using Anthropic/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Plan" })).toBeTruthy();
    expect(screen.getByText("Thinking")).toBeTruthy();
    const timeline = screen.getByRole("list", { name: "Tool calls and memory actions" });
    expect(within(timeline).getByText("Read what changed in the project")).toBeTruthy();
    expect(within(timeline).getByText("Done")).toBeTruthy();
    expect(
      within(timeline).getByText("Recorded a decision: retry webhooks from a queue"),
    ).toBeTruthy();
    expect(screen.getByText("Recorded the decision.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Share with the project" })).toBeNull();
    const start = calls.find((call) => call.method === "assistantStart");
    expect(start?.params).toMatchObject({ project: SAMPLE_ID, prompt: "What changed?" });
    expect(JSON.stringify(calls)).not.toMatch(/key/i);
  });
});

describe("The assistant's settings", () => {
  it("saves a key without ever showing it again, and removes it", async () => {
    const { service } = await startTestService();
    renderWith(serviceClient(service), <AssistantSettings />);
    expect(await screen.findByText("No provider set")).toBeTruthy();
    const key = screen.getByLabelText("Anthropic API key") as HTMLInputElement;
    expect(key.type).toBe("password");
    await userEvent.type(key, "sk-ant-component-test-key");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("Your Anthropic key is saved, using claude-sonnet-5-5"),
    ).toBeTruthy();
    await waitFor(() => expect(key.value).toBe(""));
    expect(document.body.innerHTML).not.toContain("sk-ant-component-test-key");
    await userEvent.selectOptions(screen.getByLabelText("Provider"), "openai");
    expect(screen.getByLabelText("OpenAI API key")).toBeTruthy();
    expect(screen.getByPlaceholderText("gpt-6.2-astra")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Remove the key" }));
    expect(await screen.findByText("No provider set")).toBeTruthy();
    expect((await service.handle("assistant", {})).hasKey).toBe(false);
  });
});

describe("The assistant's settings with Ollama", () => {
  /**
   * A worker whose Ollama answers each request with the next reply, or isn't
   * running once the replies run out. With `key`, an Anthropic key is saved first.
   */
  async function withOllama(replies: unknown[] | null, key?: string) {
    const asked: string[] = [];
    const { service } = await startTestService({
      assistant: {
        fetch: async (input) => {
          asked.push(String(input));
          const reply = replies?.shift();
          if (reply === undefined) {
            throw new TypeError("Failed to fetch");
          }
          return Response.json(reply);
        },
      },
    });
    if (key !== undefined) {
      await service.handle("saveAssistant", { provider: "anthropic", key, model: null });
    }
    renderWith(serviceClient(service), <AssistantSettings />);
    await screen.findByText(key === undefined ? "No provider set" : /Your Anthropic key is saved/);
    await userEvent.selectOptions(screen.getByLabelText("Provider"), "ollama");
    return { service, asked };
  }

  /** The models the model field offers. */
  function offered(): string[] {
    const list = document.getElementById(
      (screen.getByLabelText("Model") as HTMLInputElement).getAttribute("list") ?? "",
    );
    return [...(list?.querySelectorAll("option") ?? [])].map((option) => option.value);
  }

  it("offers only the models that can call tools, takes no key, saves, and turns off", async () => {
    const { service, asked } = await withOllama([
      { models: [{ name: "mimo-v2.6:9b" }, { name: "gemma9:2b" }] },
      { capabilities: ["completion", "tools"] },
      { capabilities: ["completion"] },
    ]);
    expect(
      await screen.findByText("Ollama is running, with 1 model that can call tools"),
    ).toBeTruthy();
    expect(offered()).toEqual(["mimo-v2.6:9b"]);
    expect(screen.getByText(/these can't be used: gemma9:2b/)).toBeTruthy();
    expect(screen.queryByText(/run on Ollama's cloud/)).toBeNull();
    expect(screen.queryByLabelText(/API key/)).toBeNull();
    expect(screen.getByText("Ollama takes no key.")).toBeTruthy();
    expect(asked[0]).toBe(`${PROVIDER_INFO.ollama.origin}/api/tags`);
    await userEvent.type(screen.getByLabelText("Model"), "mimo-v2.6:9b");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("The assistant uses Ollama on this computer, with mimo-v2.6:9b"),
    ).toBeTruthy();
    expect(await service.handle("assistant", {})).toEqual({
      provider: "ollama",
      hasKey: false,
      model: "mimo-v2.6:9b",
    });
    await userEvent.click(screen.getByRole("button", { name: "Turn it off" }));
    expect(
      await screen.findByText(
        "Turned off. The assistant is off until you add a key or pick Ollama again.",
      ),
    ).toBeTruthy();
  });

  it("says when the default model isn't on this computer, or a typed one isn't listed", async () => {
    await withOllama([{ models: [{ name: "qwen9:4b" }] }, { capabilities: ["tools"] }]);
    const { defaultModel } = PROVIDER_INFO.ollama;
    expect(
      await screen.findByText(
        `${defaultModel} isn't on this computer. Pick a model Ollama has, or run "ollama pull ${defaultModel}" (about 7 to 9 GB).`,
      ),
    ).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Model"), "llama9");
    expect(screen.getByText("Ollama has no model named llama9 that can call tools.")).toBeTruthy();
    await userEvent.clear(screen.getByLabelText("Model"));
    await userEvent.type(screen.getByLabelText("Model"), "qwen9:4b");
    expect(screen.getByText(`Leave it empty for ${defaultModel}.`)).toBeTruthy();
  });

  it("warns before saving Ollama removes a saved key", async () => {
    await withOllama(null, "sk-ant-component-test-key");
    expect(
      screen.getByText(
        "Ollama takes no key. Saving it removes your saved Anthropic key, which you would paste again to switch back.",
      ),
    ).toBeTruthy();
  });

  it("says which models send the project's data to Ollama's cloud", async () => {
    await withOllama([
      { models: [{ name: "gpt-oss:120b-cloud" }] },
      { capabilities: ["completion", "tools"] },
    ]);
    expect(
      await screen.findByText(
        /These run on Ollama's cloud, not this computer, .* go to Ollama under its terms: gpt-oss:120b-cloud\./,
      ),
    ).toBeTruthy();
  });

  it("says clearly when Ollama isn't running, how to start it for this site, and checks again", async () => {
    const replies: unknown[] = [];
    const { asked } = await withOllama(replies);
    const note =
      (await screen.findByText(`Ollama isn't answering at ${PROVIDER_INFO.ollama.origin}`)).closest(
        "[role]",
      )?.parentElement ?? document.body;
    const text = note.textContent ?? "";
    const site = window.location.origin;
    expect(text).toContain(`OLLAMA_ORIGINS=${site} OLLAMA_CONTEXT_LENGTH=64000 ollama serve`);
    expect(text).toContain(`launchctl setenv OLLAMA_ORIGINS ${site}`);
    expect(text).toContain("launchctl setenv OLLAMA_CONTEXT_LENGTH 64000");
    expect(text).toContain("Quit the Ollama app");
    expect(screen.getByRole("link", { name: "Ollama's FAQ" }).getAttribute("href")).toBe(
      "https://docs.ollama.com/faq",
    );
    // Ollama starts: Check again asks it again, and finds it.
    replies.push({ models: [{ name: "mimo-v2.6:9b" }] }, { capabilities: ["tools"] });
    const before = asked.length;
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(
      await screen.findByText("Ollama is running, with 1 model that can call tools"),
    ).toBeTruthy();
    expect(asked.length).toBeGreaterThan(before);
  });
});

describe("The assistant's settings for every provider", () => {
  it("says another OpenAI-compatible server can't be added", async () => {
    const { service } = await startTestService();
    renderWith(serviceClient(service), <AssistantSettings />);
    await screen.findByText("No provider set");
    expect(screen.getByText(/Other OpenAI-compatible servers can't be added/)).toBeTruthy();
  });
});

describe("A live session after the visitor leaves the tab", () => {
  it("keeps running, and shows again with everything so far when they come back", async () => {
    const { client, calls } = liveClient({ provider: "anthropic", hasKey: true, model: null });
    const first = renderWith(client, <Agent project={SAMPLE_ID} />);
    await userEvent.type(await screen.findByLabelText("Your request"), "What changed?");
    await userEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText(SHARE_NOTE)).toBeTruthy();
    first.unmount();
    renderWith(client, <Agent project={SAMPLE_ID} />);
    expect(await screen.findByText(SHARE_NOTE)).toBeTruthy();
    expect(screen.getByText("Recorded the decision.")).toBeTruthy();
    expect(calls.filter((call) => call.method === "assistantStart")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "assistantCancel")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Play a recorded example" })).toBeTruthy();
  });

  it("shows a confirmation card, sends the answer, and offers Stop while it runs", async () => {
    const card: SessionUpdate = {
      kind: "permission",
      request: {
        id: "confirm-1",
        title: "Record this fact for the whole project?",
        detail: "Stripe retries for 3 days",
        options: [
          { id: "allow", name: "Allow", kind: "allow_once" },
          { id: "reject", name: "Don't allow", kind: "reject_once" },
        ],
      },
    };
    const { client, calls } = liveClient({ provider: "openai", hasKey: true, model: null }, [card]);
    renderWith(client, <Agent project={SAMPLE_ID} />);
    await userEvent.type(await screen.findByLabelText("Your request"), "Share what you know");
    await userEvent.click(screen.getByRole("button", { name: "Ask" }));
    await userEvent.click(await screen.findByRole("button", { name: "Allow" }));
    expect(calls.find((call) => call.method === "assistantRespond")?.params).toMatchObject({
      request: "confirm-1",
      option: "allow",
    });
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(calls.some((call) => call.method === "assistantCancel")).toBe(true);
  });
});

describe("The share digest", () => {
  const digest = { learned: 1, decided: 2, finished: 0 };
  it("says how each turn ended, and what stays in the project", () => {
    expect(digestSentence({ reason: "end_turn" }, digest, true)).toBe(
      "I learned 1 thing, made 2 decisions, finished 0 tasks. Share them with the project?",
    );
    expect(digestSentence({ reason: "cancelled" }, digest, false)).toBe(
      "Stopped. I learned 1 thing, made 2 decisions, finished 0 tasks. That stays in this project.",
    );
    expect(
      digestSentence({ reason: "cancelled" }, { learned: 0, decided: 0, finished: 0 }, false),
    ).toBe("Stopped before it recorded anything.");
    expect(digestSentence({ reason: "refusal" }, digest, false)).toMatch(
      /^The provider declined this request\./,
    );
    expect(digestSentence({ reason: "max_turn_requests" }, digest, false)).toMatch(
      /^Stopped at the step limit\./,
    );
    expect(
      digestSentence({ reason: "error", error: "Anthropic: overloaded." }, digest, false),
    ).toMatch(/^It stopped: Anthropic: overloaded\. I learned/);
  });
});

describe("The assistant's settings errors", () => {
  it("shows a refused key as an error on the field", async () => {
    const { service } = await startTestService();
    renderWith(serviceClient(service), <AssistantSettings />);
    await userEvent.type(await screen.findByLabelText("Anthropic API key"), "sk-ant with spaces");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toContain("with no spaces");
  });
});

describe("Test connection in the assistant's settings", () => {
  it("is offered only for the saved provider, and shows one result line", async () => {
    const answers: (Response | Error)[] = [
      Response.json({ error: { message: "Incorrect API key provided." } }, { status: 401 }),
      new TypeError("Failed to fetch"),
      Response.json({ data: [{ id: "claude-sonnet-5-5" }] }),
    ];
    const { service } = await startTestService({
      assistant: {
        fetch: async () => {
          const answer = answers.shift();
          if (answer === undefined || answer instanceof Error) {
            throw answer ?? new TypeError("Failed to fetch");
          }
          return answer;
        },
      },
    });
    renderWith(serviceClient(service), <AssistantSettings />);
    await screen.findByText("No provider set");
    expect(screen.queryByRole("button", { name: "Test connection" })).toBeNull();
    await userEvent.type(screen.getByLabelText("Anthropic API key"), "sk-ant-component-test-key");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const test = await screen.findByRole("button", { name: "Test connection" });
    const status = () => screen.getByRole("status").textContent;
    await userEvent.click(test);
    await waitFor(() =>
      expect(status()).toBe("Anthropic rejected the key: Incorrect API key provided."),
    );
    await userEvent.click(test);
    await waitFor(() => expect(status()).toContain("Your browser couldn't reach Anthropic."));
    await userEvent.click(test);
    await waitFor(() =>
      expect(status()).toBe("Connected. Your key works, and claude-sonnet-5-5 is available."),
    );
    // Another provider on screen isn't saved yet, so there is nothing to test.
    await userEvent.selectOptions(screen.getByLabelText("Provider"), "openai");
    expect(screen.queryByRole("button", { name: "Test connection" })).toBeNull();
    expect(status()).toBe("");
  });
});
