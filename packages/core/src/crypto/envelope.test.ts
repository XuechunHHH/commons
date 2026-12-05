import { beforeAll, describe, expect, it } from "vitest";
import { signHello } from "../sync/protocol.js";
import {
  CryptoFormatError,
  CryptoVerifyError,
  encodeFields,
  fromBase64Url,
  toBase64Url,
} from "./bytes.js";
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
import { proveDeviceKeys } from "./device-proof.js";
import {
  type Envelope,
  envelopeDigest,
  envelopeHash,
  type KeyRecord,
  keyRecordDigest,
  MAX_EVENT_BYTES,
  sealEnvelope,
  sealEnvelopeWith,
  verifyEnvelopeSignature,
  verifyKeyRecord,
} from "./envelope.js";
import { deviceIdOf, generateProjectKey, type SigningKeyPair } from "./keys.js";
import { createProject } from "./manifest.js";
import { getSodium } from "./sodium.js";

const BODY = { type: "FactAdded", text: "The relay stores ciphertext only", source: "test" };

let project: TestProject;
let ana: TestMember;
let envelope: Envelope;
let keyRecord: KeyRecord;
let eventBytes: Uint8Array;

beforeAll(async () => {
  ana = await newMember();
  project = await newProject(ana);
  ({ envelope, keyRecord, eventBytes } = await sealTestEvent(
    project,
    0,
    ana.memberId,
    ana.keys.sign,
    BODY,
  ));
});

function open(env: unknown, record: unknown = keyRecord) {
  return openTestEvent(project, env, record);
}

/** Flips one bit of byte `index` of a base64url field. */
async function flipByte(text: string, index: number): Promise<string> {
  const bytes = await fromBase64Url(text, "field");
  bytes[index] = (bytes[index] ?? 0) ^ 0x01;
  return toBase64Url(bytes);
}

/** Signs a changed envelope with a real key, so only a later check can catch the change. */
async function resign(changed: Envelope, signer: SigningKeyPair = ana.keys.sign) {
  const sodium = await getSodium();
  const digest = await envelopeDigest(
    changed,
    await fromBase64Url(changed.nonce, "nonce"),
    await fromBase64Url(changed.ciphertext, "ciphertext"),
  );
  return {
    ...changed,
    sig: await toBase64Url(sodium.crypto_sign_detached(digest, signer.secretKey)),
  };
}

/** Signs a changed key record with a real key. */
async function resignRecord(
  changed: KeyRecord,
  projectId: string,
  signer: SigningKeyPair = ana.keys.sign,
): Promise<KeyRecord> {
  const sodium = await getSodium();
  const digest = await keyRecordDigest(
    projectId,
    changed.epoch,
    changed.keyId,
    changed.eventId,
    changed.device,
    await fromBase64Url(changed.wrappedKey, "wrappedKey"),
  );
  return {
    ...changed,
    sig: await toBase64Url(sodium.crypto_sign_detached(digest, signer.secretKey)),
  };
}

describe("round trip", () => {
  it("opens to the same event bytes, author, device, and key ID", async () => {
    const opened = await open(envelope);
    expect(opened.eventBytes).toEqual(eventBytes);
    expect(opened.eventBytes).toEqual(canonicalBytes(BODY));
    expect(opened.author).toBe(ana.memberId);
    expect(opened.device).toBe(ana.deviceId);
    expect(opened.keyId).toBe(envelope.keyId);
    expect(opened.via).toBe("device");
  });

  it("uses a fresh nonce and event key for every seal", async () => {
    const again = await sealTestEvent(project, 0, ana.memberId, ana.keys.sign, BODY);
    expect(again.envelope.nonce).not.toBe(envelope.nonce);
    expect(again.envelope.ciphertext).not.toBe(envelope.ciphertext);
    expect(again.keyRecord.wrappedKey).not.toBe(keyRecord.wrappedKey);
  });

  it("verifies both signatures with no secrets, as a relay does", async () => {
    expect(await verifyEnvelopeSignature(envelope)).toBe(true);
    expect(await verifyKeyRecord(keyRecord, project.project)).toBe(true);
    expect(await verifyKeyRecord(keyRecord, (await newProject()).project)).toBe(false);
  });

  it("ignores unknown fields when opening and hashing", async () => {
    const extra = { ...envelope, extra: "ignored" };
    const opened = await open(extra, { ...keyRecord, extra: 1 });
    expect(opened.eventBytes).toEqual(eventBytes);
    expect(await envelopeHash(extra)).toBe(await envelopeHash(envelope));
  });
});

describe("tampering", () => {
  it("fails when any byte of the nonce is flipped", async () => {
    for (let i = 0; i < 24; i++) {
      const changed = { ...envelope, nonce: await flipByte(envelope.nonce, i) };
      expect(await verifyEnvelopeSignature(changed)).toBe(false);
      await expect(open(changed)).rejects.toThrow("envelope signature does not verify");
      await expect(open(await resign(changed))).rejects.toThrow("event does not decrypt");
    }
  });

  it("fails when any byte of the ciphertext is flipped", async () => {
    const length = (await fromBase64Url(envelope.ciphertext, "ciphertext")).length;
    for (let i = 0; i < length; i++) {
      const changed = { ...envelope, ciphertext: await flipByte(envelope.ciphertext, i) };
      expect(await verifyEnvelopeSignature(changed)).toBe(false);
      await expect(open(changed)).rejects.toThrow("envelope signature does not verify");
      await expect(open(await resign(changed))).rejects.toThrow("event does not decrypt");
    }
  });

  it("fails when any byte of the signature is flipped", async () => {
    for (let i = 0; i < 64; i++) {
      const changed = { ...envelope, sig: await flipByte(envelope.sig, i) };
      expect(await verifyEnvelopeSignature(changed)).toBe(false);
      await expect(open(changed)).rejects.toThrow("envelope signature does not verify");
    }
  });

  it("fails when any byte of the wrapped key is flipped: nonce, key, or tag", async () => {
    const length = (await fromBase64Url(keyRecord.wrappedKey, "wrappedKey")).length;
    expect(length).toBe(24 + 32 + 16);
    for (let i = 0; i < length; i++) {
      const changed = { ...keyRecord, wrappedKey: await flipByte(keyRecord.wrappedKey, i) };
      expect(await verifyKeyRecord(changed, project.project)).toBe(false);
      await expect(open(envelope, changed)).rejects.toThrow("key record signature does not verify");
      await expect(open(envelope, await resignRecord(changed, project.project))).rejects.toThrow(
        "event key does not decrypt",
      );
    }
  });

  it("binds the key ID and event ID in the event's associated data", async () => {
    // For each change, wrap the same event key under the changed context, so
    // the key record opens, then reuse the original ciphertext and nonce. Only
    // the event AEAD's associated data can catch it. The key ID hashes the
    // project and epoch, so changing either also changes the key ID, and
    // these cases cannot isolate project or epoch in the associated data;
    // the known-answer vectors pin the exact associated data.
    const sodium = await getSodium();
    const eventKey = sodium.randombytes_buf(32);
    const nonce = sodium.randombytes_buf(24);
    const keyNonce = sodium.randombytes_buf(24);
    const base = {
      eventBytes,
      eventId: await testEventId(eventBytes),
      project: project.project,
      epoch: 0,
      author: ana.memberId,
      signer: ana.keys.sign,
      projectKey: project.keys.get(0) as Uint8Array,
    };
    const original = await sealEnvelopeWith(base, { eventKey, nonce, keyNonce });
    await expect(open(original.envelope, original.keyRecord)).resolves.toBeDefined();

    const otherProject = await newProject(ana);
    const epochOneKey = await generateProjectKey();
    const otherKey = await generateProjectKey();
    const cases = [
      {
        name: "epoch",
        target: project,
        keys: new Map([[1, epochOneKey]]),
        change: { epoch: 1, projectKey: epochOneKey },
      },
      {
        name: "key ID",
        target: project,
        keys: new Map([[0, otherKey]]),
        change: { projectKey: otherKey },
      },
      {
        name: "event ID",
        target: project,
        keys: project.keys,
        change: { eventId: "0".repeat(64) },
      },
      {
        name: "project",
        target: otherProject,
        keys: otherProject.keys,
        change: {
          project: otherProject.project,
          projectKey: otherProject.keys.get(0) as Uint8Array,
        },
      },
    ];
    for (const { name, target, keys, change } of cases) {
      const reframed = await sealEnvelopeWith(
        { ...base, ...change },
        { eventKey, nonce, keyNonce },
      );
      const forged = await resign({
        ...reframed.envelope,
        ciphertext: original.envelope.ciphertext,
      });
      await expect(
        openTestEvent({ ...target, keys }, forged, reframed.keyRecord),
        name,
      ).rejects.toThrow("event does not decrypt");
    }
  });

  it("fails when the author or device field changes", async () => {
    const bob = await newMember();
    expect(await verifyEnvelopeSignature({ ...envelope, author: bob.memberId })).toBe(false);
    const byBobsDevice = { ...envelope, device: bob.deviceId };
    expect(await verifyEnvelopeSignature(byBobsDevice)).toBe(false);
    await expect(open(byBobsDevice)).rejects.toThrow("envelope signature does not verify");
  });

  it("does not verify a field whose type changed, such as a string epoch", async () => {
    // The envelope is parsed before verifying, so a string epoch is refused.
    expect(await verifyEnvelopeSignature({ ...envelope, epoch: "\u0000".repeat(8) })).toBe(false);
    // And the field encoding is typed: the number 0 and eight NUL characters
    // have the same 8 bytes of content but different encodings.
    expect(encodeFields("t", [0])).not.toEqual(encodeFields("t", ["\u0000".repeat(8)]));
  });

  it("fails when the device does not belong to the author", async () => {
    const mallory = await newMember();
    const forged = await sealTestEvent(project, 0, ana.memberId, mallory.keys.sign, BODY);
    await expect(open(forged.envelope, forged.keyRecord)).rejects.toThrow(
      "may not sign for its author",
    );
  });

  it("fails when the key record belongs to another event or another device", async () => {
    const other = await sealTestEvent(project, 0, ana.memberId, ana.keys.sign, { n: 2 });
    await expect(open(envelope, other.keyRecord)).rejects.toThrow("key record does not match");
    const relabelled = { ...other.keyRecord, eventId: envelope.eventId };
    await expect(open(envelope, relabelled)).rejects.toThrow(
      "key record signature does not verify",
    );
    await expect(open(envelope, await resignRecord(relabelled, project.project))).rejects.toThrow(
      "event key does not decrypt",
    );
    // A record signed by another device, for this event, is refused.
    const mallory = await newMember();
    const byMallory = await resignRecord(
      { ...keyRecord, device: mallory.deviceId },
      project.project,
      mallory.keys.sign,
    );
    expect(await verifyKeyRecord(byMallory, project.project)).toBe(true);
    await expect(open(envelope, byMallory)).rejects.toThrow("key record does not match");
    const claimsAna = await resignRecord(keyRecord, project.project, mallory.keys.sign);
    await expect(open(envelope, claimsAna)).rejects.toThrow("key record signature does not verify");
  });

  it("fails when the event ID does not match the plaintext", async () => {
    const sealed = await sealEnvelope({
      eventBytes: canonicalBytes(BODY),
      eventId: "f".repeat(64),
      project: project.project,
      epoch: 0,
      author: ana.memberId,
      signer: ana.keys.sign,
      projectKey: project.keys.get(0) as Uint8Array,
    });
    await expect(open(sealed.envelope, sealed.keyRecord)).rejects.toThrow(
      "event ID does not match",
    );
  });

  it("rejects malformed envelopes with a format error", async () => {
    for (const bad of [
      { ...envelope, v: 2 },
      { ...envelope, epoch: -1 },
      { ...envelope, nonce: "AAAA" },
      { ...envelope, sig: "not base64!" },
      { ...envelope, eventId: "ev-1" },
      { ...envelope, keyId: "AAAA" },
      { ...envelope, ciphertext: "AAAA" },
      null,
    ]) {
      await expect(open(bad)).rejects.toBeInstanceOf(CryptoFormatError);
    }
    await expect(open(envelope, { ...keyRecord, wrappedKey: "AAAA" })).rejects.toBeInstanceOf(
      CryptoFormatError,
    );
  });

  it("refuses to seal an event larger than the limit", async () => {
    await expect(
      sealEnvelope({
        eventBytes: new Uint8Array(MAX_EVENT_BYTES + 1),
        eventId: "a".repeat(64),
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
    const strangerKey = await generateProjectKey();
    await expect(
      openTestEvent(project, envelope, keyRecord, { projectKeyFor: () => strangerKey }),
    ).rejects.toThrow("does not have the envelope's key ID");
  });

  it("a device with no key for the epoch and key ID cannot decrypt", async () => {
    await expect(
      openTestEvent(project, envelope, keyRecord, { projectKeyFor: () => undefined }),
    ).rejects.toThrow("no project key for this epoch and key ID");
  });
});

describe("writes are bound to the epoch", () => {
  it("rejects a removed device for epochs from its removal on, not before", async () => {
    const bob = await newMember();
    const p = await newProject(ana, [bob]);
    p.keys.set(1, await generateProjectKey());
    p.registry.removeDevice(bob.deviceId, 1);
    const old = await sealTestEvent(p, 0, bob.memberId, bob.keys.sign, { n: "old" });
    await expect(openTestEvent(p, old.envelope, old.keyRecord)).resolves.toBeDefined();
    const late = await sealTestEvent(p, 1, bob.memberId, bob.keys.sign, { n: "late" });
    await expect(openTestEvent(p, late.envelope, late.keyRecord)).rejects.toThrow(
      "may not sign for its author in this epoch",
    );
  });

  it("lets an invite key sign only one MemberAdded, in its epoch", async () => {
    const p = await newProject(ana);
    const invite = await newMember();
    const joiner = await newMember();
    p.registry.addInvite(invite.deviceId, 0);
    const fact = await sealTestEvent(p, 0, joiner.memberId, invite.keys.sign, BODY);
    await expect(openTestEvent(p, fact.envelope, fact.keyRecord)).rejects.toThrow(
      "an invite key may sign only a MemberAdded for its author",
    );
    // A MemberAdded that adds someone other than its author is refused too.
    const other = await sealTestEvent(p, 0, joiner.memberId, invite.keys.sign, {
      type: "MemberAdded",
      member: (await newMember()).memberId,
    });
    await expect(openTestEvent(p, other.envelope, other.keyRecord)).rejects.toThrow(
      "an invite key may sign only a MemberAdded for its author",
    );
    // An invite key cannot speak for an existing member.
    const asAna = await sealTestEvent(p, 0, ana.memberId, invite.keys.sign, {
      type: "MemberAdded",
      member: ana.memberId,
    });
    await expect(openTestEvent(p, asAna.envelope, asAna.keyRecord)).rejects.toThrow(
      "may not sign for its author",
    );
    const join = await sealTestEvent(p, 0, joiner.memberId, invite.keys.sign, {
      type: "MemberAdded",
      member: joiner.memberId,
    });
    const opened = await openTestEvent(p, join.envelope, join.keyRecord);
    expect(opened.via).toBe("invite");
    p.registry.spendInvite(invite.deviceId);
    const again = await sealTestEvent(p, 0, joiner.memberId, invite.keys.sign, {
      type: "MemberAdded",
      member: "someone-else",
    });
    await expect(openTestEvent(p, again.envelope, again.keyRecord)).rejects.toThrow(
      "may not sign for its author",
    );
    p.keys.set(1, await generateProjectKey());
    // A fresh, unspent invite works only in its own epoch.
    const fresh = await newMember();
    p.registry.addInvite(fresh.deviceId, 0);
    expect(p.registry.authorize(joiner.memberId, fresh.deviceId, 0)).toBe("invite");
    expect(p.registry.authorize(joiner.memberId, fresh.deviceId, 1)).toBe(false);
  });

  it("refuses a device registered to another member", async () => {
    const bob = await newMember();
    expect(() => project.registry.addDevice(bob.memberId, ana.deviceId, 0)).toThrow(
      "device already belongs to another member",
    );
  });
});

describe("retracted events", () => {
  it("are never opened, even with a valid key record", async () => {
    const opening = openTestEvent(project, envelope, keyRecord, { isRetracted: () => true });
    await expect(opening).rejects.toBeInstanceOf(CryptoVerifyError);
    await expect(opening).rejects.toThrow("event was retracted");
  });
});

describe("sealing refuses what peers would refuse, with the promised error class", () => {
  it("refuses an event nested deeper than every peer opens", async () => {
    let deep: unknown = "x";
    for (let i = 0; i < 40; i++) {
      deep = [deep];
    }
    await expect(
      sealTestEvent(project, 0, ana.memberId, ana.keys.sign, deep as never),
    ).rejects.toThrow(/nests deeper than 32 levels/);
  });

  it("refuses signing keys of the wrong length as CryptoFormatError, not a libsodium error", async () => {
    const short = { publicKey: ana.keys.sign.publicKey, secretKey: new Uint8Array(32) };
    await expect(
      sealTestEvent(project, 0, ana.memberId, short as SigningKeyPair, BODY),
    ).rejects.toThrow(CryptoFormatError);
    await expect(
      proveDeviceKeys(project.project, ana.memberId, {
        ...ana.keys,
        sign: short as SigningKeyPair,
      }),
    ).rejects.toThrow(CryptoFormatError);
    await expect(
      createProject(
        { admins: [ana.deviceId], devices: [ana.deviceId], invites: [] },
        short as SigningKeyPair,
      ),
    ).rejects.toThrow(CryptoFormatError);
    await expect(signHello("p", "nonce", short as SigningKeyPair)).rejects.toThrow(
      CryptoFormatError,
    );
  });
});
