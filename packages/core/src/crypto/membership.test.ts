import { describe, expect, it } from "vitest";
import { CryptoFormatError, CryptoVerifyError, toBase64Url } from "./bytes.js";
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
import { envelopeHash, parseEnvelope, sealEnvelope, sealEnvelopeWith } from "./envelope.js";
import {
  createInvite,
  DEFAULT_INVITE_TTL_MS,
  inviteBundleId,
  openInviteBundle,
  parseInviteLink,
} from "./invite.js";
import { deviceIdOf, generateDeviceKeys, memberIdOf } from "./keys.js";
import {
  createNextManifest,
  createProject,
  type InviteEntry,
  manifestHash,
  parseManifest,
  RelayGate,
  type RelayManifest,
  verifyManifest,
} from "./manifest.js";
import { InMemoryKeyRecordStore, retractEvent } from "./retraction.js";
import {
  openRotatedProjectKey,
  rotateProjectKey,
  rotationDigest,
  sealedKeyPayload,
  verifyKeyRotation,
} from "./rotation.js";
import { getSodium } from "./sodium.js";
import { MAX_LIST_LENGTH } from "./validate.js";

const SITE = "https://commons.example";
const NOW = 1_800_000_000_000;

/** A random 32-byte base64url key, for list-shape tests. */
async function randomKey(): Promise<string> {
  const sodium = await getSodium();
  return toBase64Url(sodium.randombytes_buf(32));
}

function next(previous: RelayManifest, admin: TestMember, contents: Partial<RelayManifest>) {
  return createNextManifest(
    previous,
    {
      admins: contents.admins ?? previous.admins,
      devices: contents.devices ?? previous.devices,
      invites: contents.invites ?? previous.invites,
    },
    admin.keys.sign,
  );
}

describe("project ID", () => {
  it("is the hash of the first manifest, and differs per project", async () => {
    const ana = await newMember();
    const a = await newProject(ana);
    const b = await newProject(ana);
    expect(a.project).not.toBe(b.project);
    expect(a.project).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await expect(verifyManifest(a.genesis, null)).resolves.toEqual(a.genesis);
    await expect(RelayGate.create(a.project, a.genesis)).resolves.toBeInstanceOf(RelayGate);
  });

  it("cannot be claimed by someone else's first manifest", async () => {
    const real = await newProject();
    const mallory = await newMember();
    const squat = await createProject(
      { admins: [mallory.deviceId], devices: [mallory.deviceId], invites: [] },
      mallory.keys.sign,
    );
    // Mallory's genesis relabelled with the real ID does not hash to it.
    const relabelled = { ...squat.genesis, project: real.project };
    await expect(RelayGate.create(real.project, squat.genesis)).rejects.toThrow(
      "for another project",
    );
    await expect(RelayGate.create(real.project, relabelled)).rejects.toThrow(
      "project ID is not the hash of the first manifest",
    );
  });

  it("refuses a first manifest signed by a device that is not an admin", async () => {
    const ana = await newMember();
    const bob = await newMember();
    const { project, genesis } = await createProject(
      { admins: [ana.deviceId], devices: [ana.deviceId, bob.deviceId], invites: [] },
      bob.keys.sign,
    );
    await expect(RelayGate.create(project, genesis)).rejects.toThrow(
      "the first manifest must be signed by one of its admins",
    );
  });
});

describe("relay manifest", () => {
  it("chains versions and rejects a manifest out of order or by a non-admin", async () => {
    const ana = await newMember();
    const bob = await newMember();
    const { genesis: v1 } = await newProject(ana, [bob]);
    const v2 = await next(v1, ana, {});
    await verifyManifest(v2, v1);
    expect(v2.version).toBe(2);
    expect(v2.seed).toBeNull();
    expect(v2.prev).toBe(await manifestHash(v1));

    await expect(verifyManifest(v2, null)).rejects.toThrow("must be version 1");
    await expect(verifyManifest(v1, v2)).rejects.toBeInstanceOf(CryptoVerifyError);
    await expect(verifyManifest(await next(v1, bob, {}), v1)).rejects.toThrow(
      "not signed by an admin",
    );
    const forkedPrev: RelayManifest = { ...v2, prev: await manifestHash(v2) };
    await expect(verifyManifest(forkedPrev, v1)).rejects.toThrow("does not chain");
  });

  it("rejects a manifest whose lists were edited after signing", async () => {
    const ana = await newMember();
    const { genesis } = await newProject(ana);
    const devices = [...genesis.devices, await randomKey()].sort();
    const v2 = await next(genesis, ana, {});
    await expect(verifyManifest({ ...v2, devices }, genesis)).rejects.toThrow(
      "signature does not verify",
    );
  });

  it("hashes only the known fields", async () => {
    const ana = await newMember();
    const { genesis } = await newProject(ana);
    const stored = { ...genesis, storedAt: 123 };
    expect(await manifestHash(stored)).toBe(await manifestHash(genesis));
    const v2 = await createNextManifest(
      stored as RelayManifest,
      { admins: genesis.admins, devices: genesis.devices, invites: [] },
      ana.keys.sign,
    );
    await expect(verifyManifest(v2, genesis)).resolves.toBeDefined();
  });

  it("refuses unsorted, duplicate, and inconsistent lists before checking the signature", async () => {
    const ana = await newMember();
    const { genesis } = await newProject(ana);
    const [a, b] = [await randomKey(), await randomKey()].sort() as [string, string];
    const bundle = await randomKey();
    const invite = (key: string): InviteEntry => ({ key, epoch: 0, expiresAt: NOW, bundle });
    const bad: Array<[Partial<RelayManifest>, string]> = [
      [{ devices: [ana.deviceId, b, a].sort().reverse() }, "devices must be sorted and unique"],
      [{ devices: [a, a, ana.deviceId].sort() }, "devices must be sorted and unique"],
      [{ admins: [a] }, "every admin must also be a device"],
      [{ invites: [invite(b), invite(a)] }, "invites must be sorted by key and unique"],
      [{ invites: [invite(ana.deviceId)] }, "an invite key is also a device key"],
    ];
    for (const [change, message] of bad) {
      const changed = { ...genesis, ...change };
      await expect(parseManifest(changed)).rejects.toThrow(message);
      await expect(verifyManifest(changed, null)).rejects.toBeInstanceOf(CryptoFormatError);
    }
  });

  it("caps each list at the limit", async () => {
    const ana = await newMember();
    const { genesis } = await newProject(ana);
    const many: string[] = [];
    for (let i = 0; i <= MAX_LIST_LENGTH; i++) {
      many.push(await randomKey());
    }
    many.sort();
    await expect(parseManifest({ ...genesis, devices: many })).rejects.toThrow(
      `devices has more than ${MAX_LIST_LENGTH} entries`,
    );
    await expect(parseManifest({ ...genesis, admins: many })).rejects.toThrow(
      `admins has more than ${MAX_LIST_LENGTH} entries`,
    );
    const bundle = await randomKey();
    const invites = many.map((key) => ({ key, epoch: 0, expiresAt: NOW, bundle }));
    await expect(parseManifest({ ...genesis, invites })).rejects.toThrow(
      `invites has more than ${MAX_LIST_LENGTH} entries`,
    );
    // Exactly the limit is accepted.
    const atLimit = [...many.slice(0, MAX_LIST_LENGTH - 1), ana.deviceId].sort();
    await expect(parseManifest({ ...genesis, devices: atLimit })).resolves.toBeDefined();
  });

  it("lists keys only, never names", async () => {
    const { genesis } = await newProject();
    expect(Object.keys(genesis).sort()).toEqual(
      [
        "admins",
        "devices",
        "epoch",
        "invites",
        "keyId",
        "prev",
        "project",
        "seed",
        "sig",
        "signer",
        "v",
        "version",
      ].sort(),
    );
  });
});

describe("relay check", () => {
  it("accepts a manifest device and rejects a key outside the manifest", async () => {
    const p = await newProject();
    const mallory = await newMember();
    const gate = await RelayGate.create(p.project, p.genesis);
    const good = await sealTestEvent(p, 0, p.admin.memberId, p.admin.keys.sign, { n: 1 });
    expect(await gate.check(good.envelope, NOW)).toEqual({ accepted: true, via: "device" });
    const outsider = await sealTestEvent(p, 0, mallory.memberId, mallory.keys.sign, { n: 2 });
    expect(await gate.check(outsider.envelope, NOW)).toEqual({
      accepted: false,
      reason: "signer is not in the manifest",
    });
  });

  it("rejects a key that was in the manifest but has since been removed", async () => {
    const ana = await newMember();
    const bob = await newMember();
    const p = await newProject(ana, [bob]);
    const gate = await RelayGate.create(p.project, p.genesis);
    const before = await sealTestEvent(p, 0, bob.memberId, bob.keys.sign, { n: 1 });
    expect((await gate.check(before.envelope, NOW)).accepted).toBe(true);
    await gate.update(await next(p.genesis, ana, { devices: [ana.deviceId] }));
    const after = await sealTestEvent(p, 0, bob.memberId, bob.keys.sign, { n: 2 });
    expect(await gate.check(after.envelope, NOW)).toEqual({
      accepted: false,
      reason: "signer is not in the manifest",
    });
  });

  it("rejects a forged signature, another project, and a manifest that does not chain", async () => {
    const p = await newProject();
    const gate = await RelayGate.create(p.project, p.genesis);
    const good = await sealTestEvent(p, 0, p.admin.memberId, p.admin.keys.sign, { n: 1 });
    // Change the first character: its six bits are all data, so the bytes always change.
    // (Replacing the last two with "AA" did nothing when they already were "AA".)
    const { ciphertext } = good.envelope;
    const forged = {
      ...good.envelope,
      ciphertext: `${ciphertext.startsWith("A") ? "B" : "A"}${ciphertext.slice(1)}`,
    };
    expect(await gate.check(forged, NOW)).toEqual({
      accepted: false,
      reason: "signature does not verify",
    });
    expect(await gate.check({ nonsense: true }, NOW)).toEqual({
      accepted: false,
      reason: "malformed",
    });
    const other = await newProject(p.admin);
    const elsewhere = await sealTestEvent(other, 0, p.admin.memberId, p.admin.keys.sign, { n: 1 });
    expect(await gate.check(elsewhere.envelope, NOW)).toEqual({
      accepted: false,
      reason: "another project",
    });
    const mallory = await newMember();
    const takeover = await createProject(
      { admins: [mallory.deviceId], devices: [mallory.deviceId], invites: [] },
      mallory.keys.sign,
    );
    await expect(gate.update(takeover.genesis)).rejects.toBeInstanceOf(CryptoVerifyError);
    expect(gate.manifest).toEqual(p.genesis);
  });

  it("keeps a key record only for its accepted envelope, from a manifest device", async () => {
    const p = await newProject();
    const gate = await RelayGate.create(p.project, p.genesis);
    const good = await sealTestEvent(p, 0, p.admin.memberId, p.admin.keys.sign, { n: 1 });
    expect(await gate.checkKeyRecord(good.keyRecord, good.envelope)).toBe(true);
    const other = await sealTestEvent(p, 0, p.admin.memberId, p.admin.keys.sign, { n: 2 });
    expect(await gate.checkKeyRecord(good.keyRecord, other.envelope)).toBe(false);
    const mallory = await newMember();
    const theirs = await sealTestEvent(p, 0, mallory.memberId, mallory.keys.sign, { n: 1 });
    expect(await gate.checkKeyRecord(theirs.keyRecord, theirs.envelope)).toBe(false);
    expect(
      await gate.checkKeyRecord({ ...good.keyRecord, sig: theirs.keyRecord.sig }, good.envelope),
    ).toBe(false);
    expect(await gate.checkKeyRecord(null, good.envelope)).toBe(false);
  });

  it("resumes only from a chain that verifies", async () => {
    const ana = await newMember();
    const bob = await newMember();
    const p = await newProject(ana, [bob]);
    const v2 = await next(p.genesis, ana, { devices: [ana.deviceId] });
    const spent = [{ key: await randomKey(), expiresAt: NOW, envelope: await randomKey() }];
    const gate = await RelayGate.resume(p.project, [p.genesis, v2], spent);
    expect(gate.manifest).toEqual(v2);
    expect(gate.spentInvites).toEqual(spent);

    // Storage that plants its own device in an unsigned manifest is caught.
    const mallory = await newMember();
    const planted = {
      ...v2,
      devices: [ana.deviceId, mallory.deviceId].sort(),
      sig: v2.sig,
    };
    await expect(RelayGate.resume(p.project, [p.genesis, planted], [])).rejects.toThrow(
      "signature does not verify",
    );
    // So is a chain that starts from another project's genesis, or skips a link.
    const other = await newProject(mallory);
    await expect(RelayGate.resume(p.project, [other.genesis], [])).rejects.toBeInstanceOf(
      CryptoVerifyError,
    );
    const v3 = await next(v2, ana, {});
    await expect(RelayGate.resume(p.project, [p.genesis, v3], [])).rejects.toBeInstanceOf(
      CryptoVerifyError,
    );
    await expect(RelayGate.resume(p.project, [], [])).rejects.toBeInstanceOf(CryptoFormatError);
  });
});

describe("invites", () => {
  async function setUp(ttlMs?: number) {
    const p = await newProject();
    const members = [{ member: p.admin.memberId, devices: [p.admin.deviceId] }];
    const invite = await createInvite({
      site: SITE,
      project: p.project,
      epoch: 0,
      projectKey: p.keys.get(0) as Uint8Array,
      members,
      now: NOW,
      ...(ttlMs === undefined ? {} : { ttlMs }),
    });
    const gate = await RelayGate.create(p.project, p.genesis);
    await gate.update(await next(p.genesis, p.admin, { invites: [invite.manifestEntry] }));
    p.registry.addInvite(invite.manifestEntry.key, 0);
    return { p, members, invite, gate };
  }

  /** The new device's side: read the link, fetch and open the bundle, make keys, sign MemberAdded. */
  async function join(p: TestProject, link: string, bundle: unknown, now: number) {
    const { project, secret } = await parseInviteLink(link);
    const contents = await openInviteBundle({ bundle, secret, project, now });
    const keys = await generateDeviceKeys();
    const memberId = await memberIdOf(keys.sign.publicKey);
    const deviceId = await deviceIdOf(keys.sign.publicKey);
    const sealed = await sealTestEvent(
      { ...p, keys: new Map([[contents.epoch, contents.projectKey]]) },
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
    expect(url.pathname).toBe("/app/");
    expect(url.search).toBe("");
    expect(url.hash.startsWith(`#join=${p.project}.`)).toBe(true);
    const { secret } = await parseInviteLink(invite.link);
    expect(invite.bundle.id).toBe(await inviteBundleId(secret));
    expect(invite.manifestEntry).toEqual({
      key: invite.manifestEntry.key,
      epoch: 0,
      expiresAt: NOW + DEFAULT_INVITE_TTL_MS,
      bundle: invite.bundle.id,
    });
  });

  it("lets a new device join with no member online, once", async () => {
    const { p, invite, gate, members } = await setUp();
    const first = await join(p, invite.link, invite.bundle, NOW + 1);
    expect(first.contents.members).toEqual(members);
    expect(first.contents.projectKey).toEqual(p.keys.get(0));
    expect(first.contents.keyId).toBe(first.sealed.envelope.keyId);
    expect(await gate.check(first.sealed.envelope, NOW + 1)).toEqual({
      accepted: true,
      via: "invite",
      invite: invite.manifestEntry.key,
      bundle: invite.bundle.id,
    });
    // Existing members can read the join event, signed by the invite key.
    const opened = await openTestEvent(p, first.sealed.envelope, first.sealed.keyRecord);
    expect(opened.author).toBe(first.memberId);
    expect(opened.via).toBe("invite");

    const second = await join(p, invite.link, invite.bundle, NOW + 2);
    expect(await gate.check(second.sealed.envelope, NOW + 2)).toEqual({
      accepted: false,
      reason: "invite already used",
    });
    expect(gate.spentInvites).toEqual([
      {
        key: invite.manifestEntry.key,
        expiresAt: invite.manifestEntry.expiresAt,
        envelope: await envelopeHash(first.sealed.envelope),
      },
    ]);

    // A relay restarted with its spent list still refuses the invite, even
    // if a later manifest still lists it.
    const v2 = gate.manifest;
    const v3 = await next(v2, p.admin, {});
    const restarted = await RelayGate.resume(p.project, [p.genesis, v2, v3], gate.spentInvites);
    expect((await restarted.check(second.sealed.envelope, NOW + 3)).accepted).toBe(false);
  });

  it("spends an invite once when two envelopes arrive together, and not on a bad signature", async () => {
    const { p, invite, gate } = await setUp();
    const a = await join(p, invite.link, invite.bundle, NOW + 1);
    const b = await join(p, invite.link, invite.bundle, NOW + 1);
    const forged = { ...a.sealed.envelope, sig: b.sealed.envelope.sig };
    expect(await gate.check(forged, NOW + 1)).toEqual({
      accepted: false,
      reason: "signature does not verify",
    });
    expect(gate.spentInvites).toEqual([]);
    const results = await Promise.all([
      gate.check(a.sealed.envelope, NOW + 1),
      gate.check(b.sealed.envelope, NOW + 1),
    ]);
    expect(results.filter((result) => result.accepted)).toHaveLength(1);
    expect(results.filter((result) => !result.accepted)).toEqual([
      { accepted: false, reason: "invite already used" },
    ]);
  });

  it("refuses an invite envelope sealed in another epoch", async () => {
    const { p, invite, gate } = await setUp();
    const { secret } = await parseInviteLink(invite.link);
    const contents = await openInviteBundle({
      bundle: invite.bundle,
      secret,
      project: p.project,
      now: NOW,
    });
    p.keys.set(1, contents.projectKey);
    const wrongEpoch = await sealTestEvent(
      p,
      1,
      (await newMember()).memberId,
      contents.inviteKeys,
      {
        n: 1,
      },
    );
    expect(await gate.check(wrongEpoch.envelope, NOW + 1)).toEqual({
      accepted: false,
      reason: "invite is for another epoch",
    });
  });

  it("keeps an invite key's record only for the one envelope it was spent on", async () => {
    const { p, invite, gate } = await setUp();
    const first = await join(p, invite.link, invite.bundle, NOW + 1);
    // Before the envelope is accepted, the invite key's record is refused.
    expect(await gate.checkKeyRecord(first.sealed.keyRecord, first.sealed.envelope)).toBe(false);
    expect((await gate.check(first.sealed.envelope, NOW + 1)).accepted).toBe(true);
    expect(await gate.checkKeyRecord(first.sealed.keyRecord, first.sealed.envelope)).toBe(true);
    // Another envelope from the same invite key, refused by check, gets no record either.
    const second = await join(p, invite.link, invite.bundle, NOW + 2);
    expect(await gate.checkKeyRecord(second.sealed.keyRecord, second.sealed.envelope)).toBe(false);
  });

  it("tells the relay which bundle to delete, so a used or expired link reads nothing", async () => {
    const ttlMs = 1000;
    const { p, invite, gate } = await setUp(ttlMs);
    const bundles = new Map([[invite.bundle.id, invite.bundle]]);
    const fetchBundle = (id: string) => bundles.get(id) ?? null;
    const { secret } = await parseInviteLink(invite.link);
    const id = await inviteBundleId(secret);

    const first = await join(p, invite.link, fetchBundle(id), NOW + 1);
    const result = await gate.check(first.sealed.envelope, NOW + 1);
    if (!result.accepted || result.via !== "invite") {
      throw new Error("expected the join to be accepted through the invite");
    }
    bundles.delete(result.bundle);
    expect(gate.closedInvites(NOW + 1)).toEqual([invite.manifestEntry]);
    await expect(join(p, invite.link, fetchBundle(id), NOW + 2)).rejects.toThrow(
      "invite bundle must be an object",
    );

    const unused = await setUp(ttlMs);
    expect(unused.gate.closedInvites(NOW + ttlMs - 1)).toEqual([]);
    expect(unused.gate.closedInvites(NOW + ttlMs)).toEqual([unused.invite.manifestEntry]);
  });

  it("forgets spent invites once they have expired and left the manifest", async () => {
    const ttlMs = 1000;
    const { p, invite, gate } = await setUp(ttlMs);
    const first = await join(p, invite.link, invite.bundle, NOW + 1);
    await gate.check(first.sealed.envelope, NOW + 1);
    gate.pruneSpentInvites(NOW + ttlMs);
    expect(gate.spentInvites).toHaveLength(1);
    await gate.update(await next(gate.manifest, p.admin, { invites: [] }));
    gate.pruneSpentInvites(NOW + ttlMs - 1);
    expect(gate.spentInvites).toHaveLength(1);
    gate.pruneSpentInvites(NOW + ttlMs);
    expect(gate.spentInvites).toEqual([]);
  });

  it("refuses an expired invite, in the bundle and at the relay", async () => {
    const ttlMs = 1000;
    const { p, invite, gate } = await setUp(ttlMs);
    await expect(join(p, invite.link, invite.bundle, NOW + ttlMs)).rejects.toThrow(
      "invite expired",
    );
    const late = await join(p, invite.link, invite.bundle, NOW + ttlMs - 1);
    expect(await gate.check(late.sealed.envelope, NOW + ttlMs)).toEqual({
      accepted: false,
      reason: "invite expired",
    });
  });

  it("refuses a wrong secret, another project, a garbage bundle, or a bad link", async () => {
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
    ).rejects.toThrow("invite bundle does not decrypt");
    await expect(
      openInviteBundle({
        bundle: { ...invite.bundle, ciphertext: "AAAA" },
        secret,
        project: p.project,
        now: NOW,
      }),
    ).rejects.toThrow("invite bundle does not decrypt");
    await expect(parseInviteLink(`${SITE}/?join=x.y`)).rejects.toThrow("no join fragment");
    await expect(parseInviteLink(`${SITE}/#join=onlyproject`)).rejects.toThrow(
      "must be <projectId>.<inviteSecret>",
    );
  });

  it("accepts HTTPS or local HTTP origins, and refuses anything after the host and port", async () => {
    const p = await newProject();
    const make = (site: string) =>
      createInvite({
        site,
        project: p.project,
        epoch: 0,
        projectKey: p.keys.get(0) as Uint8Array,
        members: [],
        now: NOW,
      });
    await expect(make("http://commons.example")).rejects.toThrow("site must be an https:// origin");
    expect(new URL((await make("http://localhost:5173")).link).origin).toBe(
      "http://localhost:5173",
    );
    expect(new URL((await make("http://[::1]:8080")).link).origin).toBe("http://[::1]:8080");
    // A path or query is refused, not dropped: the site must be exactly an origin.
    await expect(make("https://commons.example/some/path?x=1")).rejects.toThrow(
      "site must be an https:// origin",
    );
    const plain = await make("https://commons.example/");
    expect(plain.link.startsWith("https://commons.example/app/#join=")).toBe(true);
  });
});

describe("removing a member and rotating keys", () => {
  /** Removes `removed` from `p`'s first manifest by rotating, signed by `signer`. */
  async function remove(p: TestProject, keep: TestMember[], signer: TestMember) {
    return rotateProjectKey({
      previous: p.genesis,
      contents: {
        admins: p.genesis.admins.filter((admin) => keep.some((m) => m.deviceId === admin)),
        devices: keep.map((member) => member.deviceId),
        invites: [],
      },
      recipients: keep.map((member) => ({
        device: member.deviceId,
        boxPublicKey: member.keys.box.publicKey,
      })),
      signer: signer.keys.sign,
    });
  }

  it("a removed member cannot decrypt events of the new epoch; the others can", async () => {
    const ana = await newMember();
    const bob = await newMember();
    const cy = await newMember();
    const p = await newProject(ana, [bob, cy]);
    const before = await sealTestEvent(p, 0, ana.memberId, ana.keys.sign, { n: "before" });

    const { manifest, rotation, projectKey } = await remove(p, [ana, bob], ana);
    expect(manifest.epoch).toBe(1);
    expect(manifest.keyId).toBe(rotation.keyId);
    expect(rotation.manifest).toBe(await manifestHash(manifest));
    const gate = await RelayGate.create(p.project, p.genesis);
    await gate.update(manifest);
    p.keys.set(1, projectKey);
    p.registry.removeDevice(cy.deviceId, 1);
    const after = await sealTestEvent(p, 1, ana.memberId, ana.keys.sign, { n: "after" });
    expect(after.envelope.keyId).toBe(rotation.keyId);

    const context = { previous: p.genesis, manifest };
    const bobsKey = await openRotatedProjectKey({
      rotation,
      ...context,
      device: bob.deviceId,
      boxKeys: bob.keys.box,
    });
    expect(bobsKey).toEqual(projectKey);
    const opened = await openTestEvent(p, after.envelope, after.keyRecord);
    expect(opened.eventBytes).toEqual(after.eventBytes);

    await expect(
      openRotatedProjectKey({ rotation, ...context, device: cy.deviceId, boxKeys: cy.keys.box }),
    ).rejects.toThrow("no key was sealed to this device");
    // Cy keeps the old epoch key: old events still open, new ones do not.
    const cyView = { ...p, keys: new Map([[0, p.keys.get(0) as Uint8Array]]) };
    await expect(openTestEvent(cyView, before.envelope, before.keyRecord)).resolves.toBeDefined();
    await expect(openTestEvent(cyView, after.envelope, after.keyRecord)).rejects.toThrow(
      "no project key for this epoch and key ID",
    );
  });

  it("refuses a rotation not signed by an admin of the previous manifest", async () => {
    const ana = await newMember();
    const bob = await newMember();
    const p = await newProject(ana, [bob]);
    // Bob is a member but not an admin; a removed member or outsider is the same.
    const byBob = await remove(p, [ana, bob], bob);
    await expect(
      openRotatedProjectKey({
        rotation: byBob.rotation,
        previous: p.genesis,
        manifest: byBob.manifest,
        device: ana.deviceId,
        boxKeys: ana.keys.box,
      }),
    ).rejects.toThrow("not signed by an admin of the previous one");
  });

  it("refuses a second rotation to the same epoch, even by an admin being removed", async () => {
    const alice = await newMember();
    const mallory = await newMember();
    const { project, genesis } = await createProject(
      {
        admins: [alice.deviceId, mallory.deviceId],
        devices: [alice.deviceId, mallory.deviceId],
        invites: [],
      },
      alice.keys.sign,
    );
    const p = { ...(await newProject(alice)), project, genesis };
    const real = await remove(p, [alice], alice);
    const evil = await remove(p, [alice, mallory], mallory);
    const gate = await RelayGate.create(project, genesis);
    await gate.update(real.manifest);
    // The relay holds one manifest per version, so only the real rotation matches it.
    await expect(gate.update(evil.manifest)).rejects.toBeInstanceOf(CryptoVerifyError);
    const context = { previous: genesis, manifest: gate.manifest };
    await expect(verifyKeyRotation(real.rotation, context)).resolves.toBeDefined();
    await expect(verifyKeyRotation(evil.rotation, context)).rejects.toThrow(
      "not signed by the admin who signed its manifest",
    );
  });

  it("refuses a rotation that does not match its manifest", async () => {
    const ana = await newMember();
    const bob = await newMember();
    const p = await newProject(ana, [bob]);
    const { manifest, rotation } = await remove(p, [ana, bob], ana);
    const context = { previous: p.genesis, manifest };
    const sodium = await getSodium();
    const resign = async (changed: typeof rotation) => ({
      ...changed,
      sig: await toBase64Url(
        sodium.crypto_sign_detached(await rotationDigest(changed), ana.keys.sign.secretKey),
      ),
    });
    await expect(verifyKeyRotation({ ...rotation, epoch: 2 }, context)).rejects.toThrow(
      "does not match the manifest",
    );
    await expect(
      verifyKeyRotation(await resign({ ...rotation, keyId: rotation.manifest }), context),
    ).rejects.toThrow("does not match the manifest");
    const oneBox = { ...rotation, sealedKeys: rotation.sealedKeys.slice(0, 1) };
    await expect(verifyKeyRotation(await resign(oneBox), context)).rejects.toThrow(
      "exactly the manifest's devices",
    );
    // Recipients must be exactly the next manifest's devices.
    await expect(
      rotateProjectKey({
        previous: p.genesis,
        contents: { admins: [ana.deviceId], devices: [ana.deviceId], invites: [] },
        recipients: [{ device: bob.deviceId, boxPublicKey: bob.keys.box.publicKey }],
        signer: ana.keys.sign,
      }),
    ).rejects.toThrow("exactly the next manifest's devices");
  });

  it("refuses a box whose payload names another device, epoch, or key ID", async () => {
    const sodium = await getSodium();
    const ana = await newMember();
    const p = await newProject(ana);
    const { manifest, rotation, projectKey } = await remove(p, [ana], ana);
    const context = { previous: p.genesis, manifest };
    const other = await newMember();
    const payloads = [
      await sealedKeyPayload(p.project, 1, rotation.keyId, other.deviceId, projectKey),
      await sealedKeyPayload(p.project, 2, rotation.keyId, ana.deviceId, projectKey),
      await sealedKeyPayload(p.project, 1, rotation.manifest, ana.deviceId, projectKey),
      // Right labels, but a key that does not hash to the key ID.
      await sealedKeyPayload(p.project, 1, rotation.keyId, ana.deviceId, new Uint8Array(32)),
    ];
    for (const payload of payloads) {
      const sealed = await toBase64Url(sodium.crypto_box_seal(payload, ana.keys.box.publicKey));
      const body = { ...rotation, sealedKeys: [{ device: ana.deviceId, sealed }] };
      const sig = sodium.crypto_sign_detached(await rotationDigest(body), ana.keys.sign.secretKey);
      await expect(
        openRotatedProjectKey({
          rotation: { ...body, sig: await toBase64Url(sig) },
          ...context,
          device: ana.deviceId,
          boxKeys: ana.keys.box,
        }),
      ).rejects.toThrow(/does not match the rotation|does not have the rotation's key ID/);
    }
  });

  it("turns a garbage sealed box from an admin into a verify error", async () => {
    const sodium = await getSodium();
    const ana = await newMember();
    const p = await newProject(ana);
    const { manifest, rotation } = await remove(p, [ana], ana);
    for (const payload of ["not json at all", new Uint8Array([0xff, 0xfe, 0x00, 0x41])]) {
      const sealed = await toBase64Url(sodium.crypto_box_seal(payload, ana.keys.box.publicKey));
      const body = { ...rotation, sealedKeys: [{ device: ana.deviceId, sealed }] };
      const sig = sodium.crypto_sign_detached(await rotationDigest(body), ana.keys.sign.secretKey);
      await expect(
        openRotatedProjectKey({
          rotation: { ...body, sig: await toBase64Url(sig) },
          previous: p.genesis,
          manifest,
          device: ana.deviceId,
          boxKeys: ana.keys.box,
        }),
      ).rejects.toThrow("sealed project key does not open");
    }
  });

  it("keeps the epoch and key ID in ordinary manifests, and refuses a manifest that changes them", async () => {
    const ana = await newMember();
    const p = await newProject(ana);
    const v2 = await next(p.genesis, ana, {});
    expect([v2.epoch, v2.keyId]).toEqual([0, null]);
    const { manifest } = await remove(p, [ana], ana);
    const v3 = await next(manifest, ana, {});
    expect([v3.epoch, v3.keyId]).toEqual([1, manifest.keyId]);
    await expect(verifyManifest({ ...v3, epoch: 2 }, manifest)).rejects.toBeInstanceOf(
      CryptoVerifyError,
    );
  });
});

describe("retraction", () => {
  it("after deleting the key record, the envelope hashes the same and cannot be decrypted", async () => {
    const p = await newProject();
    const sealed = await sealTestEvent(p, 0, p.admin.memberId, p.admin.keys.sign, { s: "oops" });
    const keyRecords = new InMemoryKeyRecordStore(p.project);
    expect(await keyRecords.put(sealed.keyRecord, sealed.envelope)).toBe(true);
    const plaintexts = new Map([[sealed.envelope.eventId, sealed.eventBytes]]);
    const hashBefore = await envelopeHash(sealed.envelope);
    const stored = await parseEnvelope(JSON.parse(JSON.stringify(sealed.envelope)));
    const openStored = async () =>
      openTestEvent(p, stored, await keyRecords.get(stored), {
        isRetracted: (eventId) => keyRecords.isRetracted(eventId),
      });
    await expect(openStored()).resolves.toBeDefined();

    await retractEvent(sealed.envelope.eventId, [
      keyRecords,
      { deleteEvent: (eventId) => void plaintexts.delete(eventId) },
    ]);

    expect(await keyRecords.get(sealed.envelope)).toBeUndefined();
    expect(plaintexts.size).toBe(0);
    expect(await envelopeHash(stored)).toBe(hashBefore);
    await expect(openStored()).rejects.toThrow("event was retracted");
    // Without the tombstone check, there is still nothing to decrypt with.
    await expect(openTestEvent(p, stored, await keyRecords.get(stored))).rejects.toThrow(
      "key record must be an object",
    );
  });

  it("refuses a key record that comes back by sync after the retraction", async () => {
    const p = await newProject();
    const sealed = await sealTestEvent(p, 0, p.admin.memberId, p.admin.keys.sign, { s: "oops" });
    const keyRecords = new InMemoryKeyRecordStore(p.project);
    await keyRecords.put(sealed.keyRecord, sealed.envelope);
    await retractEvent(sealed.envelope.eventId, [keyRecords]);
    expect(await keyRecords.put(sealed.keyRecord, sealed.envelope)).toBe(false);
    expect(await keyRecords.get(sealed.envelope)).toBeUndefined();
    expect(await keyRecords.isRetracted(sealed.envelope.eventId)).toBe(true);
  });

  it("keeps the first valid key record per envelope and refuses one from another device", async () => {
    const sodium = await getSodium();
    const p = await newProject();
    const eventBytes = canonicalBytes({ n: 1 });
    const input = {
      eventBytes,
      eventId: await testEventId(eventBytes),
      project: p.project,
      epoch: 0,
      author: p.admin.memberId,
      signer: p.admin.keys.sign,
      projectKey: p.keys.get(0) as Uint8Array,
    };
    const eventKey = sodium.randombytes_buf(32);
    const nonce = sodium.randombytes_buf(24);
    const first = await sealEnvelopeWith(input, {
      eventKey,
      nonce,
      keyNonce: sodium.randombytes_buf(24),
    });
    // The same envelope (Ed25519 is deterministic) with a second, differently wrapped record.
    const second = await sealEnvelopeWith(input, {
      eventKey,
      nonce,
      keyNonce: sodium.randombytes_buf(24),
    });
    expect(second.envelope).toEqual(first.envelope);
    expect(second.keyRecord).not.toEqual(first.keyRecord);
    const keyRecords = new InMemoryKeyRecordStore(p.project);
    expect(await keyRecords.put(first.keyRecord, first.envelope)).toBe(true);
    expect(await keyRecords.put(second.keyRecord, second.envelope)).toBe(false);
    expect(await keyRecords.get(first.envelope)).toEqual(first.keyRecord);

    // A record signed by another device, for this same event and envelope, is refused.
    const mallory = await newMember();
    const byMallory = await sealEnvelopeWith(
      { ...input, author: mallory.memberId, signer: mallory.keys.sign },
      { eventKey, nonce, keyNonce: sodium.randombytes_buf(24) },
    );
    expect(byMallory.keyRecord.eventId).toBe(first.keyRecord.eventId);
    await expect(keyRecords.put(byMallory.keyRecord, first.envelope)).rejects.toThrow(
      "key record does not match the envelope",
    );
  });

  it("cannot be squatted: a junk envelope reusing a real event ID gets its own slot", async () => {
    const p = await newProject();
    const real = await sealTestEvent(p, 0, p.admin.memberId, p.admin.keys.sign, { n: "real" });
    const stranger = await newMember();
    const junk = await sealEnvelope({
      eventBytes: canonicalBytes({ n: "junk" }),
      eventId: real.envelope.eventId,
      project: p.project,
      epoch: 0,
      author: stranger.memberId,
      signer: stranger.keys.sign,
      projectKey: new Uint8Array(32),
    });
    const keyRecords = new InMemoryKeyRecordStore(p.project);
    // The junk arrives first, and the real record is still stored and opens.
    expect(await keyRecords.put(junk.keyRecord, junk.envelope)).toBe(true);
    expect(await keyRecords.put(real.keyRecord, real.envelope)).toBe(true);
    const opened = await openTestEvent(p, real.envelope, await keyRecords.get(real.envelope));
    expect(opened.eventBytes).toEqual(real.eventBytes);
    // A retraction of the event drops both slots.
    await retractEvent(real.envelope.eventId, [keyRecords]);
    expect(await keyRecords.get(real.envelope)).toBeUndefined();
    expect(await keyRecords.get(junk.envelope)).toBeUndefined();
  });

  it("deletes from every store even if some fail, and reports every failure", async () => {
    const p = await newProject();
    const sealed = await sealTestEvent(p, 0, p.admin.memberId, p.admin.keys.sign, { n: 1 });
    const keyRecords = new InMemoryKeyRecordStore(p.project);
    await keyRecords.put(sealed.keyRecord, sealed.envelope);
    const failing = (message: string) => ({
      deleteEvent: () => {
        throw new Error(message);
      },
    });
    const result = retractEvent(sealed.envelope.eventId, [
      failing("disk full"),
      keyRecords,
      failing("locked"),
    ]);
    await expect(result).rejects.toBeInstanceOf(AggregateError);
    await result.catch((error: AggregateError) => {
      expect(error.errors.map((e: Error) => e.message)).toEqual(["disk full", "locked"]);
    });
    expect(await keyRecords.get(sealed.envelope)).toBeUndefined();
  });
});
