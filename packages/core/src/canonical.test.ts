import { describe, expect, it } from "vitest";
import { CanonicalJsonError, canonicalJson } from "./canonical.js";

describe("canonicalJson", () => {
  it("sorts keys at every depth and writes no whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: [true, null], c: "x" } })).toBe(
      '{"a":{"c":"x","d":[true,null]},"b":1}',
    );
  });

  it("sorts keys by UTF-16 code unit, as RFC 8785 does", () => {
    // U+00E9 sorts after "z", and the surrogate pair of U+1F600 after U+00E9.
    expect(canonicalJson({ "\u{1F600}": 3, é: 2, z: 1, A: 0 })).toBe(
      '{"A":0,"z":1,"é":2,"\u{1F600}":3}',
    );
  });

  it("escapes strings as JSON.stringify does", () => {
    expect(canonicalJson('quote " slash \\ newline \n tab \t nul \u0000')).toBe(
      JSON.stringify('quote " slash \\ newline \n tab \t nul \u0000'),
    );
  });

  it("leaves out object members whose value is undefined", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a bigint", 1n],
    ["a function", () => 1],
    ["a class instance", new Date(0)],
    ["undefined in an array", [undefined]],
    ["undefined at the top", undefined],
  ])("rejects %s", (_name, value) => {
    expect(() => canonicalJson(value)).toThrow(CanonicalJsonError);
  });

  it.each([
    ["a lone high surrogate", "x\ud800"],
    ["a lone low surrogate", "\udc00x"],
    ["a lone surrogate in a key", { "k\ud800": 1 }],
  ])("rejects %s, which is not valid Unicode", (_name, value) => {
    expect(() => canonicalJson(value)).toThrow(CanonicalJsonError);
  });

  it("accepts a surrogate pair", () => {
    expect(canonicalJson("\u{1F600}")).toBe(JSON.stringify("\u{1F600}"));
  });

  it("describes undefined at the top in plain words", () => {
    expect(() => canonicalJson(undefined)).toThrow("$: undefined has no JSON form");
  });

  it("names the path of a value it rejects", () => {
    expect(() => canonicalJson({ body: { items: [1, Number.NaN] } })).toThrow(
      "$.body.items[1]: NaN has no JSON form",
    );
  });
});
