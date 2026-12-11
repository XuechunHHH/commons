import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readQueryFiles } from "../gen-queries.mjs";
import { parseQuery, QUERIES_MODULE, queryConstantName, renderQueries } from "../lib/queries.mjs";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

describe("the generated query module", () => {
  it("is up to date with the .cypher files (run `npm run queries`)", () => {
    const committed = readFileSync(join(REPO_ROOT, QUERIES_MODULE), "utf8");
    expect(renderQueries(readQueryFiles(REPO_ROOT))).toBe(committed);
  });
});

describe("parseQuery", () => {
  it("splits the header comment from the query, joined into one line", () => {
    const text =
      "// What it answers.\n// Parameters: $id.\nMATCH (n {id: $id})\n  RETURN n.id AS id\n";
    expect(parseQuery("a.cypher", text)).toEqual({
      comment: ["What it answers.", "Parameters: $id."],
      cypher: "MATCH (n {id: $id}) RETURN n.id AS id",
    });
  });

  it("refuses a file with no header, no query, or a comment inside the query", () => {
    expect(() => parseQuery("a.cypher", "MATCH (n) RETURN n")).toThrow(/comment/);
    expect(() => parseQuery("a.cypher", "// Only a comment.\n")).toThrow(/no query/);
    expect(() => parseQuery("a.cypher", "// Header.\nMATCH (n)\n// Note.\nRETURN n")).toThrow(
      /only in the header/,
    );
    expect(() => parseQuery("a.cypher", "// Ends */ early.\nRETURN 1")).toThrow(/\*\//);
  });
});

describe("queryConstantName", () => {
  it("names a query file's constant in upper snake case", () => {
    expect(queryConstantName("why-chain.cypher")).toBe("WHY_CHAIN");
    expect(() => queryConstantName("WhyChain.cypher")).toThrow();
    expect(() => queryConstantName("why-chain.txt")).toThrow();
  });
});
