// Renders a screen for a component test, with a client that answers from a
// real service on in-memory Relate stores, or one that stays loading, or one
// that fails.

import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { ClientProvider } from "../app/api";
import type { Client } from "../app/client";
import { ApiError } from "../app/client";
import type { Hello, Method, Notice, Params, Result } from "../shared/protocol";
import type { CommonsService } from "../worker/service";
import { RELAY_UNAVAILABLE } from "../worker/stubs";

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
  sync: { state: "unavailable", reason: RELAY_UNAVAILABLE },
};

/** Renders `ui` with `client`. */
export function renderWith(client: Client, ui: ReactNode, hello: Hello = TEST_HELLO) {
  return render(
    <ClientProvider client={client} hello={hello}>
      {ui}
    </ClientProvider>,
  );
}
