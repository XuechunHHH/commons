import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { concatBytes, fromHex, toHex } from "./hash.js";
import { EventIdError, merkleRoot, sortEventIds } from "./merkle.js";
import { type HashFunction, snapshotCrypto } from "./primitives.js";

const id = (digit: string) => digit.repeat(64);
const eventIdArbitrary = fc.uint8Array({ minLength: 32, maxLength: 32 }).map(toHex);
const LEAF = Uint8Array.of(0);
const NODE = Uint8Array.of(1);

let hash: HashFunction;
beforeAll(async () => {
  hash = (await snapshotCrypto()).hash;
});

const leaf = (digit: string) => hash.digest(concatBytes(LEAF, fromHex(id(digit))));
const node = (left: Uint8Array, right: Uint8Array) => hash.digest(concatBytes(NODE, left, right));

describe("merkleRoot", () => {
  it("matches trees computed by hand, carrying a lone node up at each level", () => {
    const [one, a, b, c, d, e, f] = ["1", "a", "b", "c", "d", "e", "f"].map(leaf) as [
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
    ];
    expect(merkleRoot([id("c"), id("a"), id("b")], hash)).toBe(toHex(node(node(a, b), c)));
    // Five leaves: e is carried up two levels, then joins the top.
    const five = node(node(node(a, b), node(c, d)), e);
    expect(merkleRoot(["a", "b", "c", "d", "e"].map(id), hash)).toBe(toHex(five));
    // Seven leaves in sorted order 1 a b c d e f: f is carried up one level.
    const seven = node(node(node(one, a), node(b, c)), node(node(d, e), f));
    expect(merkleRoot(["a", "b", "c", "d", "e", "f", "1"].map(id), hash)).toBe(toHex(seven));
    // A lone node paired with itself would give a different root.
    expect(toHex(seven)).not.toBe(
      toHex(node(node(node(one, a), node(b, c)), node(node(d, e), node(f, f)))),
    );
  });

  it("gives fixed known roots, so the format cannot change silently", () => {
    expect(merkleRoot([], hash)).toBe(toHex(hash.digest(new Uint8Array())));
    expect(merkleRoot([id("a"), id("b"), id("c")], hash)).toMatchInlineSnapshot(
      `"aa45943d1964a05951703900b6208a7710ca2216d357a29b76e202b2055ccb14"`,
    );
  });

  it("ignores order and duplicates", () => {
    expect(merkleRoot([id("b"), id("a"), id("b")], hash)).toBe(
      merkleRoot([id("a"), id("b")], hash),
    );
  });

  it("hashes a single ID as a tagged leaf, never as the ID itself", () => {
    expect(merkleRoot([id("a")], hash)).toBe(toHex(leaf("a")));
  });

  it("changes when any event ID changes", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(eventIdArbitrary, { minLength: 1, maxLength: 40 }),
        fc.nat(),
        eventIdArbitrary,
        (ids, pick, replacement) => {
          fc.pre(!ids.includes(replacement));
          const changed = [...ids];
          changed[pick % ids.length] = replacement;
          expect(merkleRoot(changed, hash)).not.toBe(merkleRoot(ids, hash));
        },
      ),
    );
  });

  it("changes when an event ID is added or removed", () => {
    fc.assert(
      fc.property(fc.uniqueArray(eventIdArbitrary, { minLength: 1, maxLength: 40 }), (ids) => {
        expect(merkleRoot(ids.slice(1), hash)).not.toBe(merkleRoot(ids, hash));
      }),
    );
  });

  it("rejects values that are not event IDs", () => {
    for (const bad of ["", "A".repeat(64), "a".repeat(63), "g".repeat(64), 7]) {
      expect(() => merkleRoot([bad as string], hash)).toThrow(EventIdError);
    }
  });

  it("builds the root of 100,000 IDs quickly, with no awaits", () => {
    const ids = Array.from({ length: 100_000 }, (_, index) => index.toString(16).padStart(64, "0"));
    const started = performance.now();
    merkleRoot(ids, hash);
    // Generous, so slow CI machines pass; the async SHA-256 version took about 2 s.
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});

describe("sortEventIds", () => {
  it("sorts and removes duplicates", () => {
    expect(sortEventIds([id("c"), id("a"), id("c")])).toEqual([id("a"), id("c")]);
  });
});
