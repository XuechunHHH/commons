// GraphStore over Relate's Node.js build.

import { type Connection, Database, type ParamValue } from "@relate/relate";
import type { Statement } from "../gen/cypher.js";
import type { GraphStore, Row } from "../gen/workload.js";

export function connectionStore(connection: Connection): GraphStore {
  return {
    run(statement: Statement): Row[] {
      return connection.query(statement.cypher, statement.params as Record<string, ParamValue>)
        .rows;
    },
    transaction(body: () => void): void {
      connection.begin();
      try {
        body();
        connection.commit();
      } catch (error) {
        connection.rollback();
        throw error;
      }
    },
  };
}

export interface OpenedStore {
  database: Database;
  connection: Connection;
  store: GraphStore;
  openMs: number;
}

export function openStore(path: string, options: { readOnly?: boolean } = {}): OpenedStore {
  const start = performance.now();
  const database = Database.open(path, { readOnly: options.readOnly ?? false });
  const connection = database.connect();
  const openMs = performance.now() - start;
  return { database, connection, store: connectionStore(connection), openMs };
}
