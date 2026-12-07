import { describe, expect, it } from "vitest";
import {
  CryptoFormatError,
  CryptoVerifyError,
  encodeFields,
  fromBase64Url,
  jsonDepth,
  MAX_JSON_DEPTH,
  parseDecryptedJson,
  utf8,
} from "./bytes.js";
import { newMember, newProject, sealTestEvent } from "./crypto.test-support.js";
import { AEAD_NONCE_BYTES } from "./envelope.js";
import { generateProjectKey } from "./keys.js";
import { CRYPTO_SIZES, cryptoPrimitives } from "./primitives.js";
import { getSodium } from "./sodium.js";
import {
  isProjectSubkey,
  PROJECT_SUBKEY,
  type ProjectSubkey,
  projectSubkey,
  wipeSubkey,
} from "./subkeys.js";

const CONTEXT = { tag: "commons/test/v1", fields: ["a", 1] } as const;

describe("cryptoPrimitives", () => {
  it("seals and opens with a project subkey, bound to the tag, the fields, and the key", async () => {
    const crypto = await cryptoPrimitives();
    const projectKey = await generateProjectKey();
    const key = await projectSubkey(projectKey, "snapshotFields");
    const sealed = crypto.seal(utf8("hello"), CONTEXT, key, "snapshotFields");
    expect(sealed.length).toBe(CRYPTO_SIZES.nonce + 5 + CRYPTO_SIZES.tag);
    expect(crypto.open(sealed, CONTEXT, key, "snapshotFields")).toEqual(utf8("hello"));
    // A fresh nonce every time.
    expect(crypto.seal(utf8("hello"), CONTEXT, key, "snapshotFields")).not.toEqual(sealed);
    for (const context of [
      { ...CONTEXT, tag: "commons/test/v2" },
      { ...CONTEXT, fields: ["a", 2] },
      // A number and a string with the same text encode differently.
      { ...CONTEXT, fields: ["a", "1"] },
    ]) {
      expect(() => crypto.open(sealed, context, key, "snapshotFields")).toThrow(CryptoVerifyError);
    }
    // Another purpose's subkey is refused before anything opens.
    const other = await projectSubkey(projectKey, "snapshotIdList");
    expect(() => crypto.open(sealed, CONTEXT, other as never, "snapshotFields")).toThrow(
      CryptoFormatError,
    );
    expect(() => crypto.open(sealed, CONTEXT, other, "snapshotIdList")).toThrow(CryptoVerifyError);
    expect(() => crypto.open(sealed.subarray(0, 20), CONTEXT, key, "snapshotFields")).toThrow(
      "too short",
    );
    // The purpose comes from the key's type, so a mismatch does not compile.
    expect(() =>
      // @ts-expect-error a snapshotFields subkey is not a snapshotIdList subkey
      crypto.seal(utf8("x"), CONTEXT, key, "snapshotIdList"),
    ).toThrow(CryptoFormatError);
    // A wiped subkey is forgotten, so it can never seal with all-zero bytes.
    wipeSubkey(key);
    expect(key.every((byte) => byte === 0)).toBe(true);
    expect(isProjectSubkey(key)).toBe(false);
    expect(() => crypto.seal(utf8("x"), CONTEXT, key, "snapshotFields")).toThrow(CryptoFormatError);
  });

  it("refuses to seal or open with a raw project key or any bytes not from projectSubkey", async () => {
    const crypto = await cryptoPrimitives();
    const projectKey = await generateProjectKey();
    const sealed = crypto.seal(
      utf8("x"),
      CONTEXT,
      await projectSubkey(projectKey, "snapshotFields"),
      "snapshotFields",
    );
    for (const key of [projectKey, new Uint8Array(32), new Uint8Array(16)]) {
      expect(() =>
        crypto.seal(utf8("x"), CONTEXT, key as ProjectSubkey<"snapshotFields">, "snapshotFields"),
      ).toThrow(CryptoFormatError);
      expect(() =>
        crypto.open(sealed, CONTEXT, key as ProjectSubkey<"snapshotFields">, "snapshotFields"),
      ).toThrow(CryptoFormatError);
    }
    expect(isProjectSubkey(projectKey)).toBe(false);
    expect(isProjectSubkey(await projectSubkey(projectKey, "eventKeyWrap"), "eventKeyWrap")).toBe(
      true,
    );
    expect(isProjectSubkey(await projectSubkey(projectKey, "eventKeyWrap"), "snapshotFields")).toBe(
      false,
    );
  });

  it("signs a tagged digest, so a signature for one use never verifies for another", async () => {
    const crypto = await cryptoPrimitives();
    const ana = await newMember();
    const signature = crypto.signTagged(CONTEXT, ana.keys.sign.secretKey);
    expect(signature.length).toBe(CRYPTO_SIZES.signature);
    const { publicKey } = ana.keys.sign;
    expect(crypto.verifyTagged(signature, CONTEXT, publicKey)).toBe(true);
    expect(crypto.verifyTagged(signature, { ...CONTEXT, tag: "commons/other/v1" }, publicKey)).toBe(
      false,
    );
    expect(crypto.verifyTagged(signature, { ...CONTEXT, fields: ["a", 2] }, publicKey)).toBe(false);
    // The signature is over the digest, never over the raw fields.
    const sodium = await getSodium();
    const encoded = encodeFields(CONTEXT.tag, CONTEXT.fields);
    expect(sodium.crypto_sign_verify_detached(signature, encoded, publicKey)).toBe(false);
    expect(crypto.verifyTagged(signature.subarray(1), CONTEXT, publicKey)).toBe(false);
    expect(crypto.verifyTagged(signature, CONTEXT, new Uint8Array(3))).toBe(false);
    expect(() => crypto.signTagged(CONTEXT, new Uint8Array(32))).toThrow(CryptoFormatError);
  });

  it("encodes base64url and refuses anything else", async () => {
    const crypto = await cryptoPrimitives();
    expect(crypto.fromBase64Url(crypto.toBase64Url(Uint8Array.of(1, 2, 255)))).toEqual(
      Uint8Array.of(1, 2, 255),
    );
    expect(() => crypto.fromBase64Url("not base64!")).toThrow(CryptoFormatError);
    expect(crypto.blake2b256(utf8("")).length).toBe(CRYPTO_SIZES.hash);
  });
});

describe("projectSubkey", () => {
  it("gives a different key for each purpose, never the project key itself", async () => {
    const key = await generateProjectKey();
    const subkeys = await Promise.all(
      (Object.keys(PROJECT_SUBKEY) as (keyof typeof PROJECT_SUBKEY)[]).map((purpose) =>
        projectSubkey(key, purpose),
      ),
    );
    const all = [key, ...subkeys].map((bytes) => bytes.join(","));
    expect(new Set(all).size).toBe(all.length);
    expect(await projectSubkey(key, "eventKeyWrap")).toEqual(subkeys[0]);
    await expect(projectSubkey(new Uint8Array(16), "eventKeyWrap")).rejects.toThrow(
      CryptoFormatError,
    );
  });

  it("is what wraps an event key: the project key itself does not unwrap it", async () => {
    const sodium = await getSodium();
    const p = await newProject();
    const { envelope, keyRecord } = await sealTestEvent(p, 0, p.admin.memberId, p.admin.keys.sign, {
      n: 1,
    });
    const wrapped = await fromBase64Url(keyRecord.wrappedKey, "wrappedKey");
    const projectKey = p.keys.get(0) as Uint8Array;
    const unwrap = (key: Uint8Array) =>
      sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null,
        wrapped.subarray(AEAD_NONCE_BYTES),
        // The record's associated data, rebuilt from the envelope.
        keyRecordAd(envelope),
        wrapped.subarray(0, AEAD_NONCE_BYTES),
        key,
      );
    expect(() => unwrap(projectKey)).toThrow();
    expect(unwrap(await projectSubkey(projectKey, "eventKeyWrap")).length).toBe(32);
  });
});

describe("parseDecryptedJson", () => {
  it("refuses JSON nested deeper than the limit, without recursing", () => {
    const at = (depth: number) => utf8(`${"[".repeat(depth)}${"]".repeat(depth)}`);
    expect(parseDecryptedJson(at(MAX_JSON_DEPTH), "x")).toBeDefined();
    expect(() => parseDecryptedJson(at(MAX_JSON_DEPTH + 1), "x")).toThrow("nests deeper");
    // Deep enough to overflow a recursive parser: refused as a verify error.
    expect(() => parseDecryptedJson(at(200_000), "x")).toThrow(CryptoVerifyError);
    // Brackets inside strings, and escaped quotes, do not count.
    expect(jsonDepth('{"a":"[[[[\\"]]]"}')).toBe(1);
  });
});

/** The key record's associated data, as envelope.ts builds it, for the unwrap check. */
function keyRecordAd(envelope: { project: string; epoch: number; keyId: string; eventId: string }) {
  return encodeFields("commons/key-record-ad/v2", [
    envelope.project,
    envelope.epoch,
    envelope.keyId,
    envelope.eventId,
  ]);
}
