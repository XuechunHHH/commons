// The small interface the Projector needs from a graph database, and adapters
// for the two Relate builds. The adapters are typed structurally, so core
// imports neither Relate package: the daemon passes a Node.js connection, the
// web app passes its WebAssembly database, and core runs unchanged in both.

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

/** What the Projector needs from a graph database. */
export type GraphStore = {
  /** Runs one statement outside any explicit transaction. */
  run: GraphRun;
  /**
   * Runs `work` in one transaction: every statement it runs through the
   * given `run` commits together, or none does if `work` throws. The caller
   * must not run other statements on the same store until it settles.
   */
  transaction<T>(work: (run: GraphRun) => Promise<T>): Promise<T>;
};

/** Thrown when the database reports an error. The message is the engine's, without parameters. */
export class GraphStoreError extends Error {
  override readonly name = "GraphStoreError";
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
 * binding's explicit transaction: `begin`, then `commit`, or `rollback` if
 * the work throws.
 */
export function relateNodeStore(connection: RelateNodeConnection): GraphStore {
  const run: GraphRun = async (cypher, params) => connection.query(cypher, params ?? {}).rows;
  return {
    run,
    async transaction(work) {
      connection.begin();
      let result: Awaited<ReturnType<typeof work>>;
      try {
        result = await work(run);
      } catch (error) {
        connection.rollback();
        throw error;
      }
      connection.commit();
      return result;
    },
  };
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
  return { run, transaction: (work) => work(run) };
}
