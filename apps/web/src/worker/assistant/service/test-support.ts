// Helpers for the assistant's service tests: a worker service on in-memory
// Relate stores with a fake key saved, whose assistant calls a fake provider
// on 127.0.0.1, and ways to follow a session's notices.

import type { AssistantProvider } from "../../../shared/assistant";
import type { Notice } from "../../../shared/protocol";
import type { SessionUpdate } from "../../../shared/session";
import { startTestService } from "../../test-support";
import {
  FAKE_KEY,
  type FakeProvider,
  type ScriptedReply,
  startFakeProvider,
  TEST_SESSION,
} from "../test-support";

const providers: FakeProvider[] = [];

/** Closes every fake provider the tests started. Call it in afterEach. */
export async function closeProviders(): Promise<void> {
  await Promise.all(providers.splice(0).map((provider) => provider.close()));
}

/** A test service with a saved fake key, whose assistant calls a fake provider. */
export async function setupAssistant(provider: AssistantProvider, script: ScriptedReply[]) {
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
  await test.service.handle("saveAssistant", { provider, key: FAKE_KEY, model: null });
  return { ...test, fake, fetched };
}

/** The updates of one session among the notices. */
export function updatesOf(notices: Notice[], session = TEST_SESSION): SessionUpdate[] {
  return notices.flatMap((notice) =>
    notice.kind === "assistant" && notice.session === session ? [notice.update] : [],
  );
}

/** Waits for a session to stop, and returns its updates. */
export async function untilStopped(
  notices: Notice[],
  session = TEST_SESSION,
  attempts = 400,
): Promise<SessionUpdate[]> {
  for (let i = 0; i < attempts; i++) {
    const updates = updatesOf(notices, session);
    if (updates.some((update) => update.kind === "stop")) {
      return updates;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The session never stopped.");
}

/** The tool results the provider got in its request number `index`. */
export function toolResultsOf(fake: FakeProvider, index: number) {
  const messages = (fake.requests[index]?.body.messages ?? []) as { content: unknown }[];
  return (messages[2]?.content ?? []) as { is_error?: boolean; content: string }[];
}
