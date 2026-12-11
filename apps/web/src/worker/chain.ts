// The "why" traversal for the web app's screens: core's Cypher query, from a
// decision back along SUPERSEDES to the first decision it replaced, with the
// facts and imported items each step was BASED_ON. The daemon's MCP tool `why` runs the same
// query, so agents and the app read one chain.

import type { GraphStore } from "@commons/core";
import { chainFromHead as coreChainFromHead } from "@commons/core/tools";
import type { ChainStep } from "../shared/protocol";
import type { ProjectGraph } from "./project";

/** The chain from the decision `head` back through everything it replaced, with each step's facts. */
export async function chainFromHead(
  store: GraphStore,
  graph: ProjectGraph,
  head: string,
): Promise<ChainStep[]> {
  return (await coreChainFromHead(store, head)).flatMap((step) => {
    const card = graph.decisions.get(step.id);
    if (card === undefined) {
      return [];
    }
    const basedOn = step.facts.flatMap((fact) => {
      const found = graph.facts.get(fact.id);
      return found === undefined ? [] : [found];
    });
    const items = step.items.map(({ id, ref, title, url }) => ({ id, ref, title, url }));
    return [{ ...card, basedOn, items }];
  });
}
