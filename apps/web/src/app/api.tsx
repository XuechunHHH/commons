// The worker client as React context, and a hook that loads one request's
// result and loads it again whenever the worker says that project changed.

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { Hello, Method, Notice, Params, Result } from "../shared/protocol";
import type { Client } from "./client";

const ClientContext = createContext<Client | null>(null);
const HelloContext = createContext<Hello | null>(null);

/** Provides the worker client and the worker's hello to every screen. */
export function ClientProvider({
  client,
  hello,
  children,
}: {
  client: Client;
  hello: Hello | null;
  children: ReactNode;
}) {
  return (
    <ClientContext.Provider value={client}>
      <HelloContext.Provider value={hello}>{children}</HelloContext.Provider>
    </ClientContext.Provider>
  );
}

/** The worker client. */
export function useClient(): Client {
  const client = useContext(ClientContext);
  if (client === null) {
    throw new Error("useClient needs a ClientProvider");
  }
  return client;
}

/** The worker's hello: who this device is, and the state of storage, search, and sync. */
export function useHello(): Hello | null {
  return useContext(HelloContext);
}

/** A request's state. */
export type Loadable<T> =
  | { state: "loading" }
  | { state: "error"; error: Error }
  | { state: "ready"; data: T };

/** Calls `listener` for every worker notice. */
export function useNotices(listener: (notice: Notice) => void): void {
  const client = useClient();
  const latest = useRef(listener);
  latest.current = listener;
  useEffect(() => client.onNotice((notice) => latest.current(notice)), [client]);
}

/**
 * Loads `method` with `params`, and again when the worker reports a change to
 * `params.project`. Pass null params to wait. A reload after a change keeps
 * showing the last result, so the screen never blanks; new params show the
 * loading state, so an old answer never sits under a new heading.
 */
export function useApi<M extends Method>(
  method: M,
  params: Params<M> | null,
): Loadable<Result<M>> & { reload: () => void } {
  const client = useClient();
  // Each result remembers the params it answers.
  const [state, setState] = useState<Loadable<Result<M>> & { key?: string | null }>({
    state: "loading",
  });
  const [version, setVersion] = useState(0);
  const key = params === null ? null : JSON.stringify(params);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  const project =
    params !== null && typeof params === "object" && "project" in params
      ? String((params as { project: unknown }).project)
      : null;

  useNotices((notice) => {
    if (notice.kind === "changed" && (project === null || notice.project === project)) {
      reload();
    }
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `params`, and `version` forces a reload
  useEffect(() => {
    if (key === null) {
      return;
    }
    let live = true;
    client
      .call(method, JSON.parse(key) as Params<M>)
      .then((data) => {
        if (live) {
          setState({ state: "ready", data, key });
        }
      })
      .catch((error: unknown) => {
        if (live) {
          setState({
            state: "error",
            error: error instanceof Error ? error : new Error(String(error)),
            key,
          });
        }
      });
    return () => {
      live = false;
    };
  }, [client, method, key, version]);

  if (state.state !== "loading" && state.key !== key) {
    return { state: "loading", reload };
  }
  const { key: _answered, ...shown } = state;
  return { ...(shown as Loadable<Result<M>>), reload };
}

/** A stable "now" for a screen, refreshed when the screen mounts. */
export function useNow(): number {
  const [now] = useState(() => Date.now());
  return now;
}
