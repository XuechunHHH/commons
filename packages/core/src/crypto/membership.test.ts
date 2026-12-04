import { describe, expect, it } from "vitest";
import { CryptoVerifyError, fromBase64Url } from "./bytes.js";
import {
  newMember,
  newProject,
  openTestEvent,
  sealTestEvent,
  type TestMember,
} from "./crypto.test-support.js";
import { envelopeHash, parseEnvelope } from "./envelope.js";
import {
  createInvite,
  DEFAULT_INVITE_TTL_MS,
  inviteBundleId,
  openInviteBundle,
  parseInviteLink,
} from "./invite.js";
import { deviceIdOf, generateDeviceKeys, memberIdOf } from "./keys.js";
import {
  createGenesisManifest,
  createNextManifest,
  manifestHash,
  RelayGate,
  type RelayManifest,
  verifyManifest,
} from "./manifest.js";
import { InMemoryKeyRecordStore, retractEvent } from "./retraction.js";
import { openRotatedProjectKey, rotateProjectKey } from "./rotation.js";

const SITE = "https://commons.example";
const NOW = 1_800_000_000_000;

async function genesisFor(project: string, admin: TestMember, others: TestMember[] = []) {
  return createGenesisManifest(
    project,
    {
      admins: [admin.deviceId],
      devices: [admin.deviceId, ...others.map((member) => member.deviceId)],
      invites: [],
    },
    admin.keys.sign,
  );
}

describe("relay manifest", () => {
  it("chains versions and rejects a manifest out of order or by a non-admin", async () => {
    const { project } = await newProject();
    const ana = await newMember();
    const bob = await newMember();
    const v1 = await genesisFor(project, ana, [bob]);
    await verifyManifest(v1, null);
    const v2 = await createNextManifest(
      v1,
      { admins: v1.admins, devices: v1.devices, invites: [] },
      ana.keys.sign,
    );
    await verifyManifest(v2, v1);
    expect(v2.version).toBe(2);
    expect(v2.prev).toBe(await manifestHash(v1));

    await expect(verifyManifest(v2, null)).rejects.toBeInstanceOf(CryptoVerifyError);
    await expect(verifyManifest(v1, v2)).rejects.toBeInstanceOf(CryptoVerifyError);
    const byBob = await createNextManifest(
      v1,
      { admins: v1.admins, devices: v1.devices, invites: [] },
      bob.keys.sign,
    );
    await expect(verifyManifest(byBob, v1)).rejects.toThrow("not signed by an admin");
    const forkedPrev: RelayManifest = { ...v2, prev: await manifestHash(v2) };
    await expect(verifyManifest(forkedPrev, v1)).rejects.toBeInstanceOf(CryptoVerifyError);
  });

  it("rejects a manifest whose lists were edited after signing", async () => {
    const { project } = await newProject();
    const ana = await newMember();
    const mallory = await newMember();
    const v1 = await genesisFor(project, ana);
    const edited = { ...v1, devices: [...v1.devices, mallory.deviceId].sort() };
    await expect(verifyManifest(edited, null)).rejects.toThrow("signature does not verify");
  });

  it("lists keys only, never names", async () => {
    const { project } = await newProject();
    const ana = await newMember();
    const v1 = await genesisFor(project, ana);
    expect(Object.keys(v1).sort()).toEqual(
      ["admins", "devices", "invites", "prev", "project", "sig", "signer", "v", "version"].sort(),
    );
  });
});

describe("relay check", () => {
  it("accepts a manifest device and rejects a key outside the manifest", async () => {
    const p = await newProject();
    const ana = await newMember();
    const mallory = await newMember();
    const gate = await RelayGate.create(await genesisFor(p.project, ana));
    const good = await sealTestEvent(p, 0, ana.memberId, ana.keys.sign, { n: 1 });
    expect(await gate.check(good.envelope, NOW)).toEqual({ accepted: true, via: "device" });
    const outsider = await sealTestEvent(p, 0, mallory.memberId, mallory.keys.sign, { n: 2 });
    expect(await gate.check(outsider.envelope, NOW)).toEqual({
      accepted: false,
      reason: "signer is not in the manifest",
    });
  });

  it("rejects a key that was in the manifest but has since been removed", async () => {
    const p = await newProject();
    const ana = await newMember();
    const bob = await newMember();
    const v1 = await genesisFor(p.project, ana, [bob]);
    const gate = await RelayGate.create(v1);
    const before = await sealTestEvent(p, 0, bob.memberId, bob.keys.sign, { n: 1 });
    expect((await gate.check(before.envelope, NOW)).accepted).toBe(true);
    const v2 = await createNextManifest(
      v1,
      { admins: [ana.deviceId], devices: [ana.deviceId], invites: [] },
      ana.keys.sign,
    );
    await gate.update(v2);
    const after = await sealTestEvent(p, 0, bob.memberId, bob.keys.sign, { n: 2 });
    expect(await gate.check(after.envelope, NOW)).toEqual({
      accepted: false,
      reason: "signer is not in the manifest",
    });
  });

  it("rejects a forged signature, another project, and a manifest update that does not chain", async () => {
    const p = await newProject();
    const ana = await newMember();
    const v1 = await genesisFor(p.project, ana);
    const gate = await RelayGate.create(v1);
    const good = await sealTestEvent(p, 0, ana.memberId, ana.keys.sign, { n: 1 });
    const forged = { ...good.envelope, ciphertext: `${good.envelope.ciphertext.slice(0, -2)}AA` };
    expect((await gate.check(forged, NOW)).accepted).toBe(false);
    expect((await gate.check({ nonsense: true }, NOW)).accepted).toBe(false);
    const other = await newProject();
    const elsewhere = await sealTestEvent(other, 0, ana.memberId, ana.keys.sign, { n: 1 });
    expect(await gate.check(elsewhere.envelope, NOW)).toEqual({
      accepted: false,
      reason: "envelope is for another project",
    });
    const mallory = await newMember();
    const takeover = await createGenesisManifest(
      p.project,
      { admins: [mallory.deviceId], devices: [mallory.deviceId], invites: [] },
      mallory.keys.sign,
    );
    await expect(gate.update(takeover)).rejects.toBeInstanceOf(CryptoVerifyError);
    expect(gate.manifest).toEqual(v1);
  });
});

describe("invites", () => {
  async function setUp(ttlMs?: number) {
    const p = await newProject();
    const ana = await newMember();
    const projectKey = p.keys.get(0) as Uint8Array;
    const members = [{ member: ana.memberId, devices: [ana.deviceId] }];
    const invite = await createInvite({
      site: SITE,
      project: p.project,
      epoch: 0,
      projectKey,
      members,
      now: NOW,
      ...(ttlMs === undefined ? {} : { ttlMs }),
    });
    const v1 = await genesisFor(p.project, ana);
    const v2 = await createNextManifest(
      v1,
      { admins: v1.admins, devices: v1.devices, invites: [invite.manifestEntry] },
      ana.keys.sign,
    );
    const gate = await RelayGate.create(v1);
    await gate.update(v2);
    return { p, ana, members, invite, gate };
  }

  /** The new device's side: read the link, fetch and open the bundle, make keys, sign MemberAdded. */
  async function join(link: string, bundle: unknown, now: number) {
    const { project, secret } = await parseInviteLink(link);
    const contents = await openInviteBundle({ bundle, secret, project, now });
    const keys = await generateDeviceKeys();
    const memberId = await memberIdOf(keys.sign.publicKey);
    const deviceId = await deviceIdOf(keys.sign.publicKey);
    const projectKeys = new Map([[contents.epoch, contents.projectKey]]);
    const sealed = await sealTestEvent(
      { project, keys: projectKeys },
      contents.epoch,
      memberId,
      contents.inviteKeys,
      { type: "MemberAdded", member: memberId, device: deviceId },
    );
    return { contents, sealed, memberId };
  }

  it("puts the secret in the fragment and names the bundle by its hash", async () => {
    const { p, invite } = await setUp();
    const url = new URL(invite.link);
    expect(url.origin).toBe(SITE);
    expect(url.pathname).toBe("/");
    expect(url.search).toBe("");
    expect(url.hash.startsWith(`#join=${p.project}.`)).toBe(true);
    const { secret } = await parseInviteLink(invite.link);
    expect(invite.bundle.id).toBe(await inviteBundleId(secret));
    expect(invite.manifestEntry.expiresAt).toBe(NOW + DEFAULT_INVITE_TTL_MS);
  });

  it("lets a new device join with no member online, once", async () => {
    const { p, invite, gate, members, ana } = await setUp();
    const first = await join(invite.link, invite.bundle, NOW + 1);
    expect(first.contents.members).toEqual(members);
    expect(first.contents.projectKey).toEqual(p.keys.get(0));
    expect(await gate.check(first.sealed.envelope, NOW + 1)).toEqual({
      accepted: true,
      via: "invite",
      invite: invite.manifestEntry.key,
      bundle: invite.bundle.id,
    });
    // Existing members can read the join event: the invite key signed for the new member.
    const opened = await openTestEvent(
      p.project,
      p.keys,
      new Map([[first.memberId, [invite.manifestEntry.key]]]),
      first.sealed.envelope,
      first.sealed.keyRecord,
    );
    expect(opened.author).toBe(first.memberId);

    const second = await join(invite.link, invite.bundle, NOW + 2);
    expect(await gate.check(second.sealed.envelope, NOW + 2)).toEqual({
      accepted: false,
      reason: "invite already used",
    });
    expect(gate.spentInvites).toEqual([invite.manifestEntry.key]);

    // A relay restarted with its spent list still refuses the invite.
    const restarted = await RelayGate.resume(gate.manifest, gate.spentInvites);
    expect(await restarted.check(second.sealed.envelope, NOW + 3)).toEqual({
      accepted: false,
      reason: "invite already used",
    });
    // The member keeps the invite in the next manifest by mistake: still spent.
    const v3 = await createNextManifest(
      gate.manifest,
      { admins: [ana.deviceId], devices: [ana.deviceId], invites: [invite.manifestEntry] },
      ana.keys.sign,
    );
    await restarted.update(v3);
    expect((await restarted.check(second.sealed.envelope, NOW + 3)).accepted).toBe(false);
  });

  it("tells the relay which bundle to delete, so a used or expired link reads nothing", async () => {
    const ttlMs = 1000;
    const { invite, gate } = await setUp(ttlMs);
    expect(invite.manifestEntry.bundle).toBe(invite.bundle.id);
    // A stand-in relay store: bundles by ID, deleted as the gate says.
    const bundles = new Map([[invite.bundle.id, invite.bundle]]);
    const fetchBundle = (id: string) => bundles.get(id) ?? null;
    const { secret } = await parseInviteLink(invite.link);
    const id = await inviteBundleId(secret);

    const first = await join(invite.link, fetchBundle(id), NOW + 1);
    const result = await gate.check(first.sealed.envelope, NOW + 1);
    if (!result.accepted || result.via !== "invite") {
      throw new Error("expected the join to be accepted through the invite");
    }
    bundles.delete(result.bundle);
    expect(gate.closedInvites(NOW + 1)).toEqual([invite.manifestEntry]);
    // Whoever finds the link later gets no bundle, so no project key.
    expect(fetchBundle(id)).toBeNull();
    await expect(join(invite.link, fetchBundle(id), NOW + 2)).rejects.toThrow(
      "invite bundle must be an object",
    );

    // An invite nobody used is closed at its expiry too.
    const unused = await setUp(ttlMs);
    expect(unused.gate.closedInvites(NOW + ttlMs - 1)).toEqual([]);
    expect(unused.gate.closedInvites(NOW + ttlMs)).toEqual([unused.invite.manifestEntry]);
  });

  it("refuses an expired invite, in the bundle and at the relay", async () => {
    const ttlMs = 1000;
    const { invite, gate } = await setUp(ttlMs);
    await expect(join(invite.link, invite.bundle, NOW + ttlMs)).rejects.toThrow("invite expired");
    // A device that opened the bundle in time but signs too late is refused by the relay.
    const late = await join(invite.link, invite.bundle, NOW + ttlMs - 1);
    expect(await gate.check(late.sealed.envelope, NOW + ttlMs)).toEqual({
      accepted: false,
      reason: "invite expired",
    });
  });

  it("refuses a wrong secret, another project, or a bad link", async () => {
    const { p, invite } = await setUp();
    const { secret } = await parseInviteLink(invite.link);
    const wrong = secret.slice();
    wrong[0] = (wrong[0] ?? 0) ^ 1;
    await expect(
      openInviteBundle({ bundle: invite.bundle, secret: wrong, project: p.project, now: NOW }),
    ).rejects.toThrow("does not match the secret");
    const other = await newProject();
    await expect(
      openInviteBundle({ bundle: invite.bundle, secret, project: other.project, now: NOW }),
    ).rejects.toThrow("does not decrypt");
    await expect(parseInviteLink(`${SITE}/?join=x.y`)).rejects.toThrow("no join fragment");
    await expect(parseInviteLink(`${SITE}/#join=onlyproject`)).rejects.toThrow();
    await expect(
      createInvite({
        site: "http://commons.example",
        project: p.project,
        epoch: 0,
        projectKey: p.keys.get(0) as Uint8Array,
        members: [],
        now: NOW,
      }),
    ).rejects.toThrow("https");
  });
});

describe("removing a member and rotating keys", () => {
  it("a removed member cannot decrypt events of the new epoch; the others can", async () => {
    const p = await newProject();
    const ana = await newMember();
    const bob = await newMember();
    const cy = await newMember();
    const devices = new Map([
      [ana.memberId, [ana.deviceId]],
      [bob.memberId, [bob.deviceId]],
    ]);
    const before = await sealTestEvent(p, 0, ana.memberId, ana.keys.sign, { n: "before" });

    // Ana removes Cy: a new key for epoch 1, sealed to Ana and Bob only.
    const rotation = await rotateProjectKey({
      project: p.project,
      epoch: 1,
      recipients: [
        { device: ana.deviceId, boxPublicKey: ana.keys.box.publicKey },
        { device: bob.deviceId, boxPublicKey: bob.keys.box.publicKey },
      ],
    });
    p.keys.set(1, rotation.projectKey);
    const after = await sealTestEvent(p, 1, ana.memberId, ana.keys.sign, { n: "after" });

    const bobsKey = await openRotatedProjectKey({
      project: p.project,
      epoch: 1,
      sealedKeys: rotation.sealedKeys,
      device: bob.deviceId,
      boxKeys: bob.keys.box,
    });
    expect(bobsKey).toEqual(rotation.projectKey);
    const bobKeys = new Map([
      [0, p.keys.get(0) as Uint8Array],
      [1, bobsKey],
    ]);
    const opened = await openTestEvent(
      p.project,
      bobKeys,
      devices,
      after.envelope,
      after.keyRecord,
    );
    expect(opened.eventBytes).toEqual(after.eventBytes);

    // Cy has no sealed key, and Bob's box does not open with Cy's keys.
    await expect(
      openRotatedProjectKey({
        project: p.project,
        epoch: 1,
        sealedKeys: rotation.sealedKeys,
        device: cy.deviceId,
        boxKeys: cy.keys.box,
      }),
    ).rejects.toThrow("no key was sealed to this device");
    await expect(
      openRotatedProjectKey({
        project: p.project,
        epoch: 1,
        sealedKeys: rotation.sealedKeys.map((entry) => ({ ...entry, device: cy.deviceId })),
        device: cy.deviceId,
        boxKeys: cy.keys.box,
      }),
    ).rejects.toThrow("does not open");
    // Cy keeps the old epoch key: old events still open, new ones do not.
    const cyKeys = new Map([[0, p.keys.get(0) as Uint8Array]]);
    await expect(
      openTestEvent(p.project, cyKeys, devices, before.envelope, before.keyRecord),
    ).resolves.toBeDefined();
    await expect(
      openTestEvent(p.project, cyKeys, devices, after.envelope, after.keyRecord),
    ).rejects.toThrow("no project key for this epoch");
  });

  it("refuses a sealed key relabelled for another epoch", async () => {
    const p = await newProject();
    const ana = await newMember();
    const rotation = await rotateProjectKey({
      project: p.project,
      epoch: 2,
      recipients: [{ device: ana.deviceId, boxPublicKey: ana.keys.box.publicKey }],
    });
    await expect(
      openRotatedProjectKey({
        project: p.project,
        epoch: 3,
        sealedKeys: rotation.sealedKeys,
        device: ana.deviceId,
        boxKeys: ana.keys.box,
      }),
    ).rejects.toThrow("another project, epoch, or device");
  });
});

describe("retraction", () => {
  it("after deleting the key record, the envelope hashes the same and cannot be decrypted", async () => {
    const p = await newProject();
    const ana = await newMember();
    const devices = new Map([[ana.memberId, [ana.deviceId]]]);
    const sealed = await sealTestEvent(p, 0, ana.memberId, ana.keys.sign, { secret: "oops" });
    const keyRecords = new InMemoryKeyRecordStore();
    keyRecords.put(sealed.keyRecord);
    const plaintexts = new Map([[sealed.envelope.eventId, sealed.eventBytes]]);
    const hashBefore = await envelopeHash(sealed.envelope);

    await retractEvent(sealed.envelope.eventId, [
      keyRecords,
      { deleteEvent: (eventId) => void plaintexts.delete(eventId) },
    ]);

    expect(keyRecords.get(sealed.envelope.eventId)).toBeUndefined();
    expect(plaintexts.size).toBe(0);
    // The stored envelope is untouched: same hash, still a valid signature.
    const stored = await parseEnvelope(JSON.parse(JSON.stringify(sealed.envelope)));
    expect(await envelopeHash(stored)).toBe(hashBefore);
    await expect(
      openTestEvent(p.project, p.keys, devices, stored, keyRecords.get(sealed.envelope.eventId)),
    ).rejects.toThrow();
    // Even with the project key, the ciphertext alone gives nothing: the event key is gone.
    expect((await fromBase64Url(stored.ciphertext, "ciphertext")).length).toBeGreaterThan(16);
  });

  it("deletes from every store even if one fails", async () => {
    const keyRecords = new InMemoryKeyRecordStore();
    keyRecords.put({ eventId: "ev-1", epoch: 0, wrappedKey: "AA" });
    await expect(
      retractEvent("ev-1", [
        {
          deleteEvent: () => {
            throw new Error("disk full");
          },
        },
        keyRecords,
      ]),
    ).rejects.toThrow("disk full");
    expect(keyRecords.get("ev-1")).toBeUndefined();
  });
});
