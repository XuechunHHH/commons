// The "why" traversal: from a decision, follow SUPERSEDES back to the first
// decision it replaced, with the facts each step was BASED_ON. It runs as
// one Cypher query in the project's Relate store.

import type { GraphStore } from "@commons/core";
import type { ChainStep } from "../shared/protocol";
import type { ProjectGraph } from "./project";

/** The longest SUPERSEDES chain the traversal follows. */
export const MAX_CHAIN_HOPS = 50;

/** The newest visible decision that transitively supersedes `anchor`, or `anchor` itself. */
export async function headOf(store: GraphStore, anchor: string): Promise<string> {
  const rows = await store.run(
    `MATCH p = (head:Decision)-[:SUPERSEDES*1..${MAX_CHAIN_HOPS}]->(a:Decision {id: $anchor}) ` +
      "WHERE head.author IS NOT NULL AND head.retracted IS NULL " +
      "RETURN head.id AS id, length(p) AS hops, head.at AS at ORDER BY hops DESC, at DESC LIMIT 1",
    { anchor },
  );
  return rows.length === 0 ? anchor : String(rows[0]?.id);
}

/** The chain from the decision `head` back through everything it replaced, with each step's facts. */
export async function chainFromHead(
  store: GraphStore,
  graph: ProjectGraph,
  head: string,
): Promise<ChainStep[]> {
  const rows = await store.run(
    `MATCH p = (head:Decision {id: $head})-[:SUPERSEDES*0..${MAX_CHAIN_HOPS}]->(d:Decision) ` +
      "WHERE d.author IS NOT NULL AND d.retracted IS NULL " +
      "OPTIONAL MATCH (d)-[:BASED_ON]->(f:Fact) " +
      "OPTIONAL MATCH (f)-[:SOURCED_FROM]->(s:Source) " +
      "RETURN d.id AS decision, min(length(p)) AS depth, collect(DISTINCT f.id) AS facts, " +
      "count(DISTINCT s) AS sources ORDER BY depth",
    { head },
  );
  return rows.flatMap((row) => {
    const card = graph.decisions.get(String(row.decision));
    if (card === undefined) {
      return [];
    }
    const basedOn = (row.facts as string[]).flatMap((id) => {
      const fact = graph.facts.get(String(id));
      return fact === undefined ? [] : [fact];
    });
    return [{ ...card, basedOn }];
  });
}
