// The newest decision that replaced a decision, shared by `why` and `check`.

import { GRAPH_LABELS, RELATIONSHIPS, visibleNode } from "../projector.js";
import type { GraphStore } from "../store.js";

/** The longest SUPERSEDES chain the traversal follows. */
export const MAX_CHAIN_HOPS = 50;

const L = GRAPH_LABELS;
const R = RELATIONSHIPS;

/** The newest visible decision that transitively supersedes `anchor`, or `anchor` itself. */
export async function headOf(store: GraphStore, anchor: string): Promise<string> {
  const rows = await store.run(
    `MATCH p = (head:${L.decision})-[:${R.supersedes}*1..${MAX_CHAIN_HOPS}]->(a:${L.decision} {id: $anchor}) ` +
      `WHERE ${visibleNode("head")} ` +
      "RETURN head.id AS id, length(p) AS hops, head.at AS at ORDER BY hops DESC, at DESC LIMIT 1",
    { anchor },
  );
  return rows.length === 0 ? anchor : String(rows[0]?.id);
}
