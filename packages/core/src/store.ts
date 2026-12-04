// The small interface the Projector needs from a graph database, and adapters
// for the two Relate builds. The adapters are typed structurally, so core
// imports neither Relate package: the daemon passes a Node.js connection, the
// web app passes its WebAssembly database, and core runs unchanged in both.
//
// In the web app, the WebAssembly database and the Projector both live in one
// dedicated worker, and tabs call the Projector through the worker. The
// interface is async so a store can also sit behind a process or worker
// boundary, as the single-file test does.

/** A Cypher parameter value. Events only need JSON-shaped values. */
export type GraphValue =
  | null
  | boolean
  | number
  | string
  | GraphValue[]
  | { [key: string]: GraphValue };

/** Named Cypher parameters, referenced as `$name`. */
export type GraphParams = { [name: string]: GraphValue };

/** One result row, keyed by column name. */
export type GraphRow = Record<string, unknown>;

/** Runs one Cypher statement and returns its rows. */
export type GraphRun = (cypher: string, params?: GraphParams) => Promise<GraphRow[]>;

/**
 * What the Projector needs from a graph database. The adapters below run one
 * call at a time per store: a `run` or a whole `transaction` waits for the
 * calls before it. So any number of Projectors can share one store.
 */
export type GraphStore = {
  /** Runs one statement outside any explicit transaction. */
  run: GraphRun;
  /**
   * Runs `work` in one transaction: every statement it runs through the
   * given `run` commits together, or none does if `work` throws. Inside
   * `work`, use only the given `run`: the store's own `run` waits for the
   * transaction to end, so calling it there never returns.
   */
  transaction<T>(work: (run: GraphRun) => Promise<T>): Promise<T>;
};

/** Thrown when the database reports an error. The message is the engine's, without parameters. */
export class GraphStoreError extends Error {
  override readonly name = "GraphStoreError";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function storeError(error: unknown): GraphStoreError {
  return error instanceof GraphStoreError
    ? error
    : new GraphStoreError(messageOf(error), { cause: error });
}

// Wraps raw operations so a store runs one call at a time.
function oneAtATime(
  rawRun: GraphRun,
  rawTransaction: <T>(work: (run: GraphRun) => Promise<T>) => Promise<T>,
): GraphStore {
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(work);
    tail = result.catch(() => undefined);
    return result;
  };
  return {
    run: (cypher, params) => exclusive(() => rawRun(cypher, params)),
    transaction: (work) => exclusive(() => rawTransaction(work)),
  };
}

/** The part of a `@relate/relate` Connection the adapter uses. */
export type RelateNodeConnection = {
  query(cypher: string, params?: GraphParams): { rows: GraphRow[] };
  begin(): void;
  commit(): unknown;
  rollback(): void;
};

/**
 * Adapts a `@relate/relate` (Node.js) connection. `transaction` uses the
 * binding's explicit transaction: `begin`, then `commit`. If the work or the
 * commit fails, it rolls back. Every engine error becomes a GraphStoreError
 * with the engine's error as its `cause`.
 */
export function relateNodeStore(connection: RelateNodeConnection): GraphStore {
  const run: GraphRun = async (cypher, params) => {
    try {
      return connection.query(cypher, params ?? {}).rows;
    } catch (error) {
      throw storeError(error);
    }
  };
  // Rolls back after `failure`. If the rollback fails too, the rollback's
  // error is thrown, with the original failure as its cause.
  const rollBackAfter = (failure: unknown): void => {
    try {
      connection.rollback();
    } catch (rollbackError) {
      throw new GraphStoreError(
        `rollback failed (${messageOf(rollbackError)}) after: ${messageOf(failure)}`,
        { cause: failure },
      );
    }
  };
  const transaction = async <T>(work: (run: GraphRun) => Promise<T>): Promise<T> => {
    try {
      connection.begin();
    } catch (error) {
      throw storeError(error);
    }
    let result: T;
    try {
      result = await work(run);
    } catch (error) {
      rollBackAfter(error);
      throw error;
    }
    try {
      connection.commit();
    } catch (error) {
      rollBackAfter(error);
      throw storeError(error);
    }
    return result;
  };
  return oneAtATime(run, transaction);
}

/** The part of a `@relate/relate-wasm` RelateDb the adapter uses. */
export type RelateWasmDatabase = {
  execute(query: string, paramsJson?: string | null): string;
};

type WasmEnvelope = { rows?: GraphRow[]; error?: string | null };

/**
 * Adapts a `@relate/relate-wasm` database. Relate's WebAssembly build 1.5.0
 * has no explicit transactions: every statement commits on its own. So
 * `transaction` here only runs the work without interleaving, and a failure
 * halfway leaves the statements before it applied. The Projector tolerates
 * that, because applying an event again finishes its effects without
 * repeating them (see Projector.apply).
 */
export function relateWasmStore(database: RelateWasmDatabase): GraphStore {
  const run: GraphRun = async (cypher, params) => {
    const envelope = JSON.parse(
      database.execute(cypher, params === undefined ? null : JSON.stringify(params)),
    ) as WasmEnvelope;
    if (envelope.error) {
      throw new GraphStoreError(envelope.error);
    }
    return envelope.rows ?? [];
  };
  return oneAtATime(run, (work) => work(run));
}
