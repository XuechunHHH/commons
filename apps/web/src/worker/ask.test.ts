import {
  ASK_VECTOR_DECISIONS,
  ASK_VECTOR_FACTS,
  ASK_VECTOR_SOURCE_ITEMS,
} from "@commons/core/queries";
import { describe, expect, it } from "vitest";
import { DECISION_INDEX, FACT_INDEX, SEARCH_TOP_K, SOURCE_ITEM_INDEX } from "./ask";

describe("the Ask vector queries", () => {
  it("search their own index for SEARCH_TOP_K nodes", () => {
    for (const [query, index] of [
      [ASK_VECTOR_FACTS, FACT_INDEX],
      [ASK_VECTOR_DECISIONS, DECISION_INDEX],
      [ASK_VECTOR_SOURCE_ITEMS, SOURCE_ITEM_INDEX],
    ]) {
      expect(query).toContain(`db.index.vector.queryNodes('${index}', ${SEARCH_TOP_K}, $q)`);
    }
  });
});
