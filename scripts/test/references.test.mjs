import { describe, expect, it } from "vitest";
import { findMissingReferences, normalizeReference } from "../lib/references.mjs";

describe("normalizeReference", () => {
  it("maps a folder to its tsconfig.json and keeps a file path", () => {
    expect(normalizeReference("packages/core")).toBe("packages/core/tsconfig.json");
    expect(normalizeReference("./packages/core/")).toBe("packages/core/tsconfig.json");
    expect(normalizeReference("packages/core/tsconfig.test.json")).toBe(
      "packages/core/tsconfig.test.json",
    );
  });
});

describe("findMissingReferences", () => {
  it("passes when every tsconfig is referenced", () => {
    const refs = ["packages/core", "packages/core/tsconfig.test.json"];
    const tsconfigs = ["packages/core/tsconfig.json", "packages/core/tsconfig.test.json"];
    expect(findMissingReferences(refs, tsconfigs)).toEqual([]);
  });

  it("lists each tsconfig that the root does not reference", () => {
    const tsconfigs = [
      "packages/core/tsconfig.json",
      "apps/web/tsconfig.json",
      "packages/core/tsconfig.test.json",
    ];
    expect(findMissingReferences(["packages/core"], tsconfigs)).toEqual([
      "apps/web/tsconfig.json",
      "packages/core/tsconfig.test.json",
    ]);
  });
});
