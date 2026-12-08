// The built-in assistant as a SessionSource: the agent view starts a turn in
// the worker and renders the updates the worker sends back as notices. The
// page never sees the key; it sends only the project, the request, and a
// session id it picks, so it can listen before the turn starts.
//
// A turn keeps running when the person leaves the agent tab: the source
// keeps every update it has received, and the tab shows the same session
// again, with everything so far, when the person comes back. Only the Stop
// button cancels it.

import { PROVIDER_INFO } from "../../shared/assistant";
import type { AssistantProvider } from "../../shared/protocol";
import type { SessionSource, SessionUpdate } from "../agent/session";
import type { Client } from "../client";

/** What the banner says about a live assistant session. */
export function assistantLabel(provider: AssistantProvider, model: string): string {
  return `Live: the built-in assistant, using ${PROVIDER_INFO[provider].label} ${model}. What it records goes into this project on this device.`;
}

/** The latest assistant session of each project in this tab, so the agent tab can show it again. */
const latest = new Map<string, SessionSource>();

/** The project's latest assistant session in this tab, if any. */
export function latestAssistantSession(project: string): SessionSource | null {
  return latest.get(project) ?? null;
}

/** Forgets every project's latest session. For tests. */
export function forgetAssistantSessions(): void {
  latest.clear();
}

/** A session of the built-in assistant on `project`. Its turn starts at once. */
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
  const updates: SessionUpdate[] = [];
  const answered: [string, string][] = [];
  let viewer: ((update: SessionUpdate) => void) | null = null;
  let stopped = false;
  const receive = (update: SessionUpdate) => {
    if (stopped) {
      return;
    }
    stopped = update.kind === "stop";
    updates.push(update);
    viewer?.(update);
    if (stopped) {
      unsubscribe();
    }
  };
  const unsubscribe = client.onNotice((notice) => {
    if (notice.kind === "assistant" && notice.session === session) {
      receive(notice.update);
    }
  });
  client.call("assistantStart", { project, session, prompt }).catch((error: unknown) => {
    receive({
      kind: "stop",
      reason: "error",
      digest: { learned: 0, decided: 0, finished: 0 },
      error: error instanceof Error ? error.message : String(error),
    });
  });
  const source: SessionSource = {
    label: assistantLabel(options.provider, options.model),
    live: true,
    running: () => !stopped,
    start(onUpdate) {
      for (const update of updates) {
        onUpdate(update);
      }
      viewer = onUpdate;
      return () => {
        if (viewer === onUpdate) {
          viewer = null;
        }
      };
    },
    respond(request, option) {
      answered.push([request, option]);
      void client.call("assistantRespond", { session, request, option }).catch(() => undefined);
    },
    cancel() {
      void client.call("assistantCancel", { session }).catch(() => undefined);
    },
    answers: () => [...answered],
  };
  latest.set(project, source);
  return source;
}
