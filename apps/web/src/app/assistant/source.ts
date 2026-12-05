// The built-in assistant as a SessionSource: the agent view starts a turn in
// the worker and renders the updates the worker sends back as notices. The
// page never sees the key; it sends only the project, the request, and a
// session id it picks, so it can listen before the turn starts.

import { PROVIDER_INFO } from "../../shared/assistant";
import type { AssistantProvider } from "../../shared/protocol";
import type { SessionSource, SessionUpdate } from "../agent/session";
import type { Client } from "../client";

/** What the banner says about a live assistant session. */
export function assistantLabel(provider: AssistantProvider, model: string): string {
  return `Live: the built-in assistant, using ${PROVIDER_INFO[provider].label} ${model}. What it records goes into this project on this device.`;
}

/** A session of the built-in assistant on `project`. */
export function assistantSession(options: {
  client: Client;
  project: string;
  prompt: string;
  provider: AssistantProvider;
  model: string;
  /** Picks the session id. Tests pass a fixed one. */
  newId?: () => string;
}): SessionSource {
  const { client, project, prompt } = options;
  const session = (options.newId ?? (() => crypto.randomUUID()))();
  let stopped = false;
  let started = false;
  let pendingCancel: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    void client.call("assistantCancel", { session }).catch(() => undefined);
  };
  return {
    label: assistantLabel(options.provider, options.model),
    live: true,
    start(onUpdate) {
      // React's development mode starts an effect, stops it, and starts it
      // again at once. The turn starts only once, and a stop followed by a
      // start in the same task does not cancel it.
      clearTimeout(pendingCancel);
      const emit = (update: SessionUpdate) => {
        if (!stopped) {
          stopped = update.kind === "stop";
          onUpdate(update);
        }
      };
      const unsubscribe = client.onNotice((notice) => {
        if (notice.kind === "assistant" && notice.session === session) {
          emit(notice.update);
        }
      });
      if (!started) {
        started = true;
        client.call("assistantStart", { project, session, prompt }).catch((error: unknown) => {
          emit({ kind: "message", text: error instanceof Error ? error.message : String(error) });
          emit({
            kind: "stop",
            reason: "cancelled",
            digest: { learned: 0, decided: 0, finished: 0 },
          });
        });
      }
      return () => {
        unsubscribe();
        if (!stopped) {
          pendingCancel = setTimeout(cancel, 0);
        }
      };
    },
    respond() {
      // The assistant asks no permission questions: its only tools are Commons' own.
    },
    cancel,
  };
}
