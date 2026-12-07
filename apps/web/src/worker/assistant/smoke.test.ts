// An opt-in smoke test against a real provider, for a person to run before a
// release: one short turn that calls one tool. It is skipped unless
// ASSISTANT_SMOKE names the provider, and it reads the key from
// ASSISTANT_SMOKE_KEY. Never commit a key, and never set these in CI.
//
//   ASSISTANT_SMOKE=anthropic ASSISTANT_SMOKE_KEY=... npx vitest run apps/web/src/worker/assistant/smoke.test.ts
//
// It costs a few cents of the key owner's credit, and prints nothing about the key.

import { describe, expect, it } from "vitest";
import { ASSISTANT_PROVIDERS, type AssistantProvider } from "../../shared/assistant";
import { SAMPLE_ID } from "../../shared/sample";
import { startTestService } from "../test-support";
import { untilStopped, updatesOf } from "./service/test-support";
import { TEST_SESSION } from "./test-support";

const provider = process.env.ASSISTANT_SMOKE as AssistantProvider | undefined;
const key = process.env.ASSISTANT_SMOKE_KEY ?? "";
const enabled =
  provider !== undefined && (ASSISTANT_PROVIDERS as readonly string[]).includes(provider);

describe.skipIf(!enabled)("the assistant against the real provider", () => {
  it("runs one short turn with a tool call and ends normally", async () => {
    expect(key, "Set ASSISTANT_SMOKE_KEY to the provider key.").not.toBe("");
    const { service, notices } = await startTestService({
      assistant: { fetch: (input, init) => fetch(input, init) },
    });
    await service.handle("saveAssistant", {
      provider: provider as AssistantProvider,
      key,
      model: process.env.ASSISTANT_SMOKE_MODEL ?? null,
    });
    await service.handle("assistantStart", {
      project: SAMPLE_ID,
      session: TEST_SESSION,
      prompt: "Call the work tool once, then name one open work item in one short sentence.",
    });
    const updates = await untilStopped(notices, TEST_SESSION, 6000);
    const stop = updates.at(-1);
    expect(stop?.kind === "stop" ? (stop.error ?? stop.reason) : "no stop").toBe("end_turn");
    expect(updates.some((update) => update.kind === "tool_call")).toBe(true);
    expect(updatesOf(notices).some((update) => update.kind === "message")).toBe(true);
    expect(JSON.stringify(notices)).not.toContain(key);
  }, 120_000);
});
