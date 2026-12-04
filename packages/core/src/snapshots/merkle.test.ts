import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { concatBytes, digest, fromHex, SHA256, toHex } from "./hash.js";
import { EventIdError, merkleRoot, sortEventIds } from "./merkle.js";

const ID_A = "a".repeat(64);
const ID_B = "b".repeat(64);
const ID_C = "c".repeat(64);
const eventIdArbitrary = fc.uint8Array({ minLength: 32, maxLength: 32 }).map(toHex);

const sha = async (...parts: Uint8Array[]) => digest(SHA256, concatBytes(...parts));
const LEAF = Uint8Array.of(0);
const NODE = Uint8Array.of(1);

describe("merkleRoot", () => {
  it("matches the tree computed by hand", async () => {
    const [a, b, c] = await Promise.all([ID_A, ID_B, ID_C].map((id) => sha(LEAF, fromHex(id))));
    const ab = await sha(NODE, a as Uint8Array, b as Uint8Array);
    const expected = toHex(await sha(NODE, ab, c as Uint8Array));
    expect(await merkleRoot([ID_C, ID_A, ID_B], SHA256)).toBe(expected);
  });

  it("gives fixed known roots, so the format cannot change silently", async () => {
    expect(await merkleRoot([], SHA256)).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(await merkleRoot([ID_A, ID_B, ID_C], SHA256)).toMatchInlineSnapshot(
      `"d73cea60f2ce124730a688b2456b84beb6fed822ab3e6d23c30c1ccdcbb5433b"`,
    );
  });

  it("ignores order and duplicates", async () => {
    expect(await merkleRoot([ID_B, ID_A, ID_B], SHA256)).toBe(
      await merkleRoot([ID_A, ID_B], SHA256),
    );
  });

  it("does not pair a lone node with itself", async () => {
    expect(await merkleRoot([ID_A, ID_B, ID_C], SHA256)).not.toBe(
      await merkleRoot([ID_A, ID_B, ID_C, ID_C.replace(/c$/, "d")], SHA256),
    );
    const single = await merkleRoot([ID_A], SHA256);
    expect(single).toBe(toHex(await sha(LEAF, fromHex(ID_A))));
    expect(single).not.toBe(ID_A);
  });

  it("changes when any event ID changes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(eventIdArbitrary, { minLength: 1, maxLength: 40 }),
        fc.nat(),
        eventIdArbitrary,
        async (ids, pick, replacement) => {
          fc.pre(!ids.includes(replacement));
          const changed = [...ids];
          changed[pick % ids.length] = replacement;
          expect(await merkleRoot(changed, SHA256)).not.toBe(await merkleRoot(ids, SHA256));
        },
      ),
    );
  });

  it("changes when an event ID is added or removed", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(eventIdArbitrary, { minLength: 1, maxLength: 40 }),
        async (ids) => {
          expect(await merkleRoot(ids.slice(1), SHA256)).not.toBe(await merkleRoot(ids, SHA256));
        },
      ),
    );
  });

  it("rejects values that are not event IDs", async () => {
    for (const bad of ["", "A".repeat(64), "a".repeat(63), "g".repeat(64), 7]) {
      await expect(merkleRoot([bad as string], SHA256)).rejects.toThrow(EventIdError);
    }
  });
});

describe("sortEventIds", () => {
  it("sorts and removes duplicates", () => {
    expect(sortEventIds([ID_C, ID_A, ID_C])).toEqual([ID_A, ID_C]);
  });
});
