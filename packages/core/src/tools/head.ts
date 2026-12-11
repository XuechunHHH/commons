// The newest decision that replaced a decision, shared by `why` and `check`.

import { HEAD_OF } from "../queries/index.js";
import type { GraphStore } from "../store.js";

/**
 * The longest SUPERSEDES chain the traversal follows. why-chain.cypher and
 * head-of.cypher hold it as the 50 in `*0..50` and `*1..50`.
 */
export const MAX_CHAIN_HOPS = 50;

/** The newest visible decision that transitively supersedes `anchor`, or `anchor` itself. */
export async function headOf(store: GraphStore, anchor: string): Promise<string> {
  const rows = await store.run(HEAD_OF, { anchor });
  return rows.length === 0 ? anchor : String(rows[0]?.id);
}
