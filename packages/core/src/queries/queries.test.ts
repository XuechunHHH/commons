import { describe, expect, it } from "vitest";
import { GRAPH_LABELS, RELATIONSHIPS } from "../projector.js";
import { MAX_CHAIN_HOPS } from "../tools/head.js";
import * as queries from "./index.js";

// A label or relationship type right after a colon with no space, such as
// `(d:Decision` or `[r:BASED_ON|SOURCE]`. Map keys take a space: `{id: d.id}`.
const NAMES = /([[(]?)\w*:([A-Za-z_]+(?:\|[A-Za-z_]+)*)/g;

describe("the .cypher queries", () => {
  it("use only the graph's labels and relationship types", () => {
    const labels = new Set<string>(Object.values(GRAPH_LABELS));
    const relationships = new Set<string>(Object.values(RELATIONSHIPS));
    for (const [name, cypher] of Object.entries(queries)) {
      for (const [, open, found] of cypher.matchAll(NAMES)) {
        for (const each of (found as string).split("|")) {
          const known = open === "[" ? relationships : labels;
          expect(known.has(each), `${name} names ${each}`).toBe(true);
        }
      }
    }
  });

  it("follow SUPERSEDES at most MAX_CHAIN_HOPS hops", () => {
    expect(queries.WHY_CHAIN).toContain(`-[:${RELATIONSHIPS.supersedes}*0..${MAX_CHAIN_HOPS}]->`);
    expect(queries.HEAD_OF).toContain(`-[:${RELATIONSHIPS.supersedes}*1..${MAX_CHAIN_HOPS}]->`);
  });
});
