// Renders a screen for a component test, with a client that answers from a
// real service on in-memory Relate stores, or one that stays loading, or one
// that fails.

import { MAX_NAME_LENGTH, MAX_TEXT_LENGTH } from "@commons/core";
import { HOUR_MS } from "@commons/core/snapshots";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { ClientProvider } from "../app/api";
import type { Client } from "../app/client";
import { ApiError } from "../app/client";
import type { Hello, Method, Notice, Params, Result } from "../shared/protocol";
import { MAX_PROJECT_FILE_BYTES, MAX_QUESTION_LENGTH } from "../worker/limits";
import type { CommonsService } from "../worker/service";
import { DEFAULT_RELAY_URL } from "../worker/sync/syncHub";

/** A client that answers from `service`. */
export function serviceClient(service: CommonsService): Client & { emit(notice: Notice): void } {
  const listeners = new Set<(notice: Notice) => void>();
  return {
    call: <M extends Method>(method: M, params: Params<M>) =>
      service.handle(method, structuredClone(params)) as Promise<Result<M>>,
    onNotice: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (notice) => {
      for (const listener of listeners) {
        listener(notice);
      }
    },
  };
}

/** A client whose every request stays pending. */
export const loadingClient: Client = {
  call: () => new Promise(() => undefined),
  onNotice: () => () => undefined,
};

/** A client whose every request fails. */
export const failingClient: Client = {
  call: () => Promise.reject(new ApiError("storage-locked", "Another window holds the storage.")),
  onNotice: () => () => undefined,
};

/** The hello the screens see in tests. */
export const TEST_HELLO: Hello = {
  me: { id: "me", name: "You" },
  persistence: "persisted",
  model: { available: true, note: null },
  sync: { relayUrl: DEFAULT_RELAY_URL, defaultRelayUrl: DEFAULT_RELAY_URL, paused: false },
  limits: {
    text: MAX_TEXT_LENGTH,
    name: MAX_NAME_LENGTH,
    question: MAX_QUESTION_LENGTH,
    fileBytes: MAX_PROJECT_FILE_BYTES,
  },
  hourMs: HOUR_MS,
};

/** Renders `ui` with `client`. */
export function renderWith(client: Client, ui: ReactNode, hello: Hello = TEST_HELLO) {
  return render(
    <ClientProvider client={client} hello={hello}>
      {ui}
    </ClientProvider>,
  );
}
