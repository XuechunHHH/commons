import { describe, expect, it } from "vitest";
import { makeEvent, TEST_CREATOR, TEST_EPOCH_MS } from "../test-support.js";
import { effectiveRetractionTargets } from "./retractions.js";

const TARGET = "a".repeat(64);
const retraction = (author: string) =>
  makeEvent(
    "Retracted",
    { target: TARGET, targetKind: "FactAdded", reason: "Wrong" },
    { author, ms: TEST_EPOCH_MS + 1 },
  );

describe("effectiveRetractionTargets", () => {
  it("counts a retraction by the target's author or the project's creator only", async () => {
    const authorOf = () => "bob";
    expect(await effectiveRetractionTargets([retraction("bob")], authorOf, TEST_CREATOR)).toEqual(
      new Set([TARGET]),
    );
    expect(
      await effectiveRetractionTargets([retraction(TEST_CREATOR)], authorOf, TEST_CREATOR),
    ).toEqual(new Set([TARGET]));
    expect(await effectiveRetractionTargets([retraction("cy")], authorOf, TEST_CREATOR)).toEqual(
      new Set(),
    );
    // A target with no stored envelope has no known author.
    expect(
      await effectiveRetractionTargets([retraction("cy")], () => undefined, TEST_CREATOR),
    ).toEqual(new Set());
  });
});
