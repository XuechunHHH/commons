import { beforeAll, describe, expect, it } from "vitest";
import { CryptoFormatError, CryptoVerifyError, fromBase64Url, toBase64Url } from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import {
  newMember,
  newProject,
  openTestEvent,
  sealTestEvent,
  type TestMember,
  type TestProject,
  testEventId,
} from "./crypto.test-support.js";
import {
  type Envelope,
  envelopeDigest,
  type KeyRecord,
  MAX_EVENT_BYTES,
  openEnvelope,
  sealEnvelope,
  verifyEnvelopeSignature,
} from "./envelope.js";
import { generateProjectKey } from "./keys.js";
import { getSodium } from "./sodium.js";

const BODY = { type: "FactAdded", text: "The relay stores ciphertext only", source: "test" };

let project: TestProject;
let ana: TestMember;
let devices: Map<string, string[]>;
let envelope: Envelope;
let keyRecord: KeyRecord;
let eventBytes: Uint8Array;

beforeAll(async () => {
  project = await newProject();
  ana = await newMember();
  devices = new Map([[ana.memberId, [ana.deviceId]]]);
  ({ envelope, keyRecord, eventBytes } = await sealTestEvent(
    project,
    0,
    ana.memberId,
    ana.keys.sign,
    BODY,
  ));
});

function open(env: unknown, record: unknown = keyRecord) {
  return openTestEvent(project.project, project.keys, devices, env, record);
}

/** Flips one bit of byte `index` of a base64url field. */
async function flipByte(text: string, index: number): Promise<string> {
  const bytes = await fromBase64Url(text, "field");
  bytes[index] = (bytes[index] ?? 0) ^ 0x01;
  return toBase64Url(bytes);
}

/** Signs a changed envelope with Ana's real key, so only the AEAD can catch the change. */
async function resign(changed: Envelope): Promise<Envelope> {
  const sodium = await getSodium();
  const digest = await envelopeDigest(
    changed,
    await fromBase64Url(changed.nonce, "nonce"),
    await fromBase64Url(changed.ciphertext, "ciphertext"),
  );
  const sig = sodium.crypto_sign_detached(digest, ana.keys.sign.secretKey);
  return { ...changed, sig: await toBase64Url(sig) };
}

describe("round trip", () => {
  it("opens to the same event bytes, author, and device", async () => {
    const opened = await open(envelope);
    expect(opened.eventBytes).toEqual(eventBytes);
    expect(opened.eventBytes).toEqual(canonicalBytes(BODY));
    expect(opened.author).toBe(ana.memberId);
    expect(opened.device).toBe(ana.deviceId);
    expect(opened.eventId).toBe(envelope.eventId);
  });

  it("uses a fresh nonce and event key for every seal", async () => {
    const again = await sealTestEvent(project, 0, ana.memberId, ana.keys.sign, BODY);
    expect(again.envelope.nonce).not.toBe(envelope.nonce);
    expect(again.envelope.ciphertext).not.toBe(envelope.ciphertext);
    expect(again.keyRecord.wrappedKey).not.toBe(keyRecord.wrappedKey);
  });

  it("verifies the signature with no secrets, as a relay does", async () => {
    expect(await verifyEnvelopeSignature(envelope)).toBe(true);
  });

  it("ignores unknown fields on the wire", async () => {
    const opened = await open({ ...envelope, extra: "ignored" });
    expect(opened.eventBytes).toEqual(eventBytes);
  });
});

describe("tampering", () => {
  it("fails when any byte of the nonce is flipped", async () => {
    for (let i = 0; i < 24; i++) {
      const changed = { ...envelope, nonce: await flipByte(envelope.nonce, i) };
      expect(await verifyEnvelopeSignature(changed)).toBe(false);
      await expect(open(changed)).rejects.toBeInstanceOf(CryptoVerifyError);
      await expect(open(await resign(changed))).rejects.toThrow("event does not decrypt");
    }
  });

  it("fails when any byte of the ciphertext is flipped", async () => {
    const length = (await fromBase64Url(envelope.ciphertext, "ciphertext")).length;
    for (let i = 0; i < length; i++) {
      const changed = { ...envelope, ciphertext: await flipByte(envelope.ciphertext, i) };
      expect(await verifyEnvelopeSignature(changed)).toBe(false);
      await expect(open(changed)).rejects.toBeInstanceOf(CryptoVerifyError);
      await expect(open(await resign(changed))).rejects.toThrow("event does not decrypt");
    }
  });

  it("fails when any byte of the signature is flipped", async () => {
    for (let i = 0; i < 64; i++) {
      const changed = { ...envelope, sig: await flipByte(envelope.sig, i) };
      expect(await verifyEnvelopeSignature(changed)).toBe(false);
      await expect(open(changed)).rejects.toThrow("signature does not verify");
    }
  });

  it("fails when the associated data changes: project, epoch, or event ID", async () => {
    const other = (await newProject()).project;
    const changes: Envelope[] = [
      { ...envelope, epoch: 1 },
      { ...envelope, eventId: `${envelope.eventId}x` },
    ];
    for (const changed of changes) {
      expect(await verifyEnvelopeSignature(changed)).toBe(false);
      await expect(open(changed)).rejects.toBeInstanceOf(CryptoVerifyError);
      // Re-signed and with a key record to match, the AEAD still rejects it.
      const record = { ...keyRecord, epoch: changed.epoch, eventId: changed.eventId };
      const keys = new Map([[changed.epoch, project.keys.get(0) as Uint8Array]]);
      await expect(
        openTestEvent(project.project, keys, devices, await resign(changed), record),
      ).rejects.toBeInstanceOf(CryptoVerifyError);
    }
    const moved = { ...envelope, project: other };
    expect(await verifyEnvelopeSignature(moved)).toBe(false);
    await expect(
      openTestEvent(other, project.keys, devices, await resign(moved), keyRecord),
    ).rejects.toThrow("does not decrypt");
  });

  it("fails when the author or device field changes", async () => {
    const bob = await newMember();
    const asBob = { ...envelope, author: bob.memberId };
    expect(await verifyEnvelopeSignature(asBob)).toBe(false);
    const byBobsDevice = { ...envelope, device: bob.deviceId };
    expect(await verifyEnvelopeSignature(byBobsDevice)).toBe(false);
    await expect(open(byBobsDevice)).rejects.toThrow("signature does not verify");
  });

  it("fails when the device does not belong to the author", async () => {
    const mallory = await newMember();
    const forged = await sealTestEvent(project, 0, ana.memberId, mallory.keys.sign, BODY);
    await expect(open(forged.envelope, forged.keyRecord)).rejects.toThrow(
      "does not belong to its author",
    );
  });

  it("fails when the key record belongs to another event", async () => {
    const other = await sealTestEvent(project, 0, ana.memberId, ana.keys.sign, { n: 2 });
    await expect(open(envelope, other.keyRecord)).rejects.toThrow("key record does not match");
    const relabelled = { ...other.keyRecord, eventId: envelope.eventId };
    await expect(open(envelope, relabelled)).rejects.toThrow("event key does not decrypt");
  });

  it("fails when the event ID does not match the plaintext", async () => {
    const projectKey = project.keys.get(0) as Uint8Array;
    const sealed = await sealEnvelope({
      eventBytes: canonicalBytes(BODY),
      eventId: "ev-not-the-hash",
      project: project.project,
      epoch: 0,
      author: ana.memberId,
      signer: ana.keys.sign,
      projectKey,
    });
    await expect(open(sealed.envelope, sealed.keyRecord)).rejects.toThrow(
      "event ID does not match",
    );
  });

  it("rejects malformed envelopes with a format error", async () => {
    await expect(open({ ...envelope, v: 2 })).rejects.toBeInstanceOf(CryptoFormatError);
    await expect(open({ ...envelope, epoch: -1 })).rejects.toBeInstanceOf(CryptoFormatError);
    await expect(open({ ...envelope, nonce: "AAAA" })).rejects.toBeInstanceOf(CryptoFormatError);
    await expect(open({ ...envelope, sig: "not base64!" })).rejects.toBeInstanceOf(
      CryptoFormatError,
    );
    await expect(open(null)).rejects.toBeInstanceOf(CryptoFormatError);
  });

  it("refuses to seal an event larger than the limit", async () => {
    await expect(
      sealEnvelope({
        eventBytes: new Uint8Array(MAX_EVENT_BYTES + 1),
        eventId: "ev-big",
        project: project.project,
        epoch: 0,
        author: ana.memberId,
        signer: ana.keys.sign,
        projectKey: project.keys.get(0) as Uint8Array,
      }),
    ).rejects.toBeInstanceOf(CryptoFormatError);
  });
});

describe("wrong key", () => {
  it("a non-member with another project key cannot decrypt", async () => {
    const strangerKeys = new Map([[0, await generateProjectKey()]]);
    await expect(
      openTestEvent(project.project, strangerKeys, devices, envelope, keyRecord),
    ).rejects.toThrow("event key does not decrypt");
  });

  it("a device with no key for the epoch cannot decrypt", async () => {
    await expect(
      openEnvelope({
        envelope,
        keyRecord,
        project: project.project,
        projectKeyForEpoch: () => undefined,
        isAuthorDevice: () => true,
        eventIdOf: testEventId,
      }),
    ).rejects.toThrow("no project key for this epoch");
  });
});
