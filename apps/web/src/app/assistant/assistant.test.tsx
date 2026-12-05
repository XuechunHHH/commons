// @vitest-environment happy-dom
// L1 component tests of the built-in assistant's screens: the setup text,
// the disabled state with no key, the settings form, and a live session
// rendered by the agent view from the worker's notices.

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { PROVIDER_INFO } from "../../shared/assistant";
import type { Method, Notice, Params, AssistantSettings as Settings } from "../../shared/protocol";
import { renderWith, serviceClient } from "../../test/render";
import { SAMPLE_ID } from "../../worker/sample";
import { startTestService } from "../../worker/test-support";
import type { SessionUpdate } from "../agent/session";
import type { Client } from "../client";
import { Agent } from "../screens/Agent";
import { SHARE_NOTE } from "./AssistantPanel";
import { AssistantSettings } from "./AssistantSettings";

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

/** A client with a saved key whose assistant replays SCRIPT as notices. */
function liveClient(settings: Settings) {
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
          for (const update of SCRIPT) {
            for (const listener of listeners) {
              listener({ kind: "assistant", session, update });
            }
          }
        }, 0);
        return { session } as never;
      }
      return { cancelled: true } as never;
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
    expect(setup).toContain("Settings, under Assistant");
    const link = screen.getByRole("link", { name: "Add a key in Settings" });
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
    expect(await screen.findByText("No key saved")).toBeTruthy();
    const key = screen.getByLabelText("Anthropic API key") as HTMLInputElement;
    expect(key.type).toBe("password");
    await userEvent.type(key, "sk-ant-component-test-key");
    await userEvent.click(screen.getByRole("button", { name: "Save key" }));
    expect(
      await screen.findByText("Your Anthropic key is saved, using claude-sonnet-5-5"),
    ).toBeTruthy();
    await waitFor(() => expect(key.value).toBe(""));
    expect(document.body.innerHTML).not.toContain("sk-ant-component-test-key");
    await userEvent.selectOptions(screen.getByLabelText("Provider"), "openai");
    expect(screen.getByLabelText("OpenAI API key")).toBeTruthy();
    expect(screen.getByPlaceholderText("gpt-6.2-astra")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Remove the key" }));
    expect(await screen.findByText("No key saved")).toBeTruthy();
    expect((await service.handle("assistant", {})).hasKey).toBe(false);
  });
});
