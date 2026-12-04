import { describe, expect, it } from "vitest";
import { productName } from "./index.js";

describe("productName", () => {
  it("returns the product name", () => {
    expect(productName()).toBe("Commons");
  });
});
