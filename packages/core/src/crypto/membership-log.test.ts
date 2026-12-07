// Membership rebuilt from real LLD-02 events. Most tests open each event
// through openEnvelope with the log's own authorize, as a peer does; the
// `apply` tests build records directly, so each refusal is reached in the
// log itself and not only at openEnvelope.

import { describe, expect, it } from "vitest";
import type { EventBody, EventKind } from "../events.js";
import { eventId, parseEvent } from "../events.js";
import { makeEvent, TEST_EPOCH_MS } from "../test-support.js";
import { CryptoFormatError, CryptoVerifyError, parseDecryptedJson, toBase64Url } from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import { newMember, type TestMember, testEventId } from "./crypto.test-support.js";
import { type ProvenDeviceKeys, proveDeviceKeys } from "./device-proof.js";
import { openEnvelope, type SealedEnvelope, type SignerKind, sealEnvelope } from "./envelope.js";
import { createInvite, openInviteBundle, parseInviteLink } from "./invite.js";
import {
  type DeviceKeys,
  deviceIdOf,
  generateDeviceKeys,
  generateProjectKey,
  memberIdOf,
  type SigningKeyPair,
} from "./keys.js";
import { createNextManifest, createProject, type RelayManifest } from "./manifest.js";
import {
  isInviteMemberAdded,
  MembershipLog,
  type MembershipRecord,
  rotationRefusal,
} from "./membership-log.js";
import { rotateProjectKey } from "./rotation.js";

const SITE = "https://commons.example";

interface World {
  project: string;
  chain: RelayManifest[];
  keys: Map<number, Uint8Array>;
  ana: TestMember;
  records: MembershipRecord[];
  clock: number;
}

/** A project created by Ana, whose first manifest lists Ana and `others`. */
async function newWorld(others: TestMember[] = [], admins: TestMember[] = []): Promise<World> {
  const ana = await newMember();
  const { project, genesis } = await createProject(
    {
      admins: [ana, ...admins].map((member) => member.deviceId),
      devices: [ana, ...admins, ...others].map((member) => member.deviceId),
      invites: [],
    },
    ana.keys.sign,
  );
  return {
    project,
    chain: [genesis],
    keys: new Map([[0, await generateProjectKey()]]),
    ana,
    records: [],
    clock: 0,
  };
}

function proof(world: World, member: string, keys: DeviceKeys): Promise<ProvenDeviceKeys> {
  return proveDeviceKeys(world.project, member, keys);
}

/** A real event, as `author`, with the next clock. */
function event<K extends EventKind>(world: World, kind: K, body: EventBody<K>, author: string) {
  world.clock += 1;
  return makeEvent(kind, body, { author, project: world.project, ms: TEST_EPOCH_MS + world.clock });
}

/** Seals a real event as `author`, signed by `signer`, in `epoch`. */
async function seal<K extends EventKind>(
  world: World,
  kind: K,
  body: EventBody<K>,
  author: string,
  signer: SigningKeyPair,
  epoch = 0,
): Promise<SealedEnvelope> {
  const made = event(world, kind, body, author);
  return sealEnvelope({
    eventBytes: canonicalBytes(made),
    eventId: await eventId(made),
    project: world.project,
    epoch,
    author,
    signer,
    projectKey: world.keys.get(epoch) as Uint8Array,
  });
}

/** Opens as a peer does, then applies it to the log. */
async function openAndApply(world: World, log: MembershipLog, sealed: SealedEnvelope) {
  const opened = await openEnvelope({
    envelope: sealed.envelope,
    keyRecord: sealed.keyRecord,
    project: world.project,
    projectKeyFor: (epoch) => world.keys.get(epoch),
    isAuthorDevice: (author, device, epoch) => log.authorize(author, device, epoch),
    isMemberAdded: isInviteMemberAdded,
    eventIdOf: testEventId,
    isRetracted: () => false,
  });
  const record: MembershipRecord = {
    id: opened.eventId,
    event: parseEvent(parseDecryptedJson(opened.eventBytes, "event")),
    device: opened.device,
    epoch: opened.epoch,
    via: opened.via,
  };
  world.records.push(record);
  // Peers apply what openEnvelope returned; applyOpened parses it the same way.
  return { record, outcome: await log.applyOpened(opened) };
}

/** A record built directly, as if openEnvelope had reported this signer. */
async function record<K extends EventKind>(
  world: World,
  kind: K,
  body: EventBody<K>,
  author: string,
  signer: { device: string; epoch?: number; via?: SignerKind },
): Promise<MembershipRecord> {
  const made = event(world, kind, body, author);
  return {
    id: await eventId(made),
    event: made,
    device: signer.device,
    epoch: signer.epoch ?? 0,
    via: signer.via ?? "device",
  };
}

/** Ana's own MemberAdded, signed by her listed device. */
async function addSelf(world: World, log: MembershipLog, member: TestMember, name = "Ana") {
  const added = await seal(
    world,
    "MemberAdded",
    { member: member.memberId, name, device: await proof(world, member.memberId, member.keys) },
    member.memberId,
    member.keys.sign,
  );
  return openAndApply(world, log, added);
}

async function bootstrap(world: World) {
  const log = await MembershipLog.create(world.project, world.chain);
  expect((await addSelf(world, log, world.ana)).outcome).toEqual({ applied: true });
  return log;
}

/** Ana invites someone; returns the joiner's side after opening the bundle. */
async function invite(world: World, log: MembershipLog) {
  const created = await createInvite({
    site: SITE,
    project: world.project,
    epoch: 0,
    projectKey: world.keys.get(0) as Uint8Array,
    members: [],
    now: 0,
  });
  const previous = world.chain[world.chain.length - 1] as RelayManifest;
  const next = await createNextManifest(
    previous,
    { admins: previous.admins, devices: previous.devices, invites: [created.manifestEntry] },
    world.ana.keys.sign,
  );
  world.chain.push(next);
  await log.appendManifest(next);
  const { project, secret } = await parseInviteLink(created.link);
  const contents = await openInviteBundle({ bundle: created.bundle, secret, project, now: 1 });
  const keys = await generateDeviceKeys();
  const joiner: TestMember = {
    keys,
    memberId: await memberIdOf(keys.sign.publicKey),
    deviceId: await deviceIdOf(keys.sign.publicKey),
  };
  return { joiner, inviteKeys: contents.inviteKeys };
}

async function join(world: World, log: MembershipLog) {
  const { joiner, inviteKeys } = await invite(world, log);
  const sealed = await seal(
    world,
    "MemberAdded",
    {
      member: joiner.memberId,
      name: "Bob",
      device: await proof(world, joiner.memberId, joiner.keys),
      invite: await deviceIdOf(inviteKeys.publicKey),
    },
    joiner.memberId,
    inviteKeys,
  );
  const result = await openAndApply(world, log, sealed);
  return { joiner, inviteKeys, ...result };
}

/** Rotates to the next epoch keeping `keep`, and appends the manifest as the relay does. */
async function rotate(world: World, log: MembershipLog, keep: TestMember[], signer: TestMember) {
  const previous = world.chain[world.chain.length - 1] as RelayManifest;
  const rotated = await rotateProjectKey({
    previous,
    contents: {
      admins: previous.admins.filter((admin) => keep.some((m) => m.deviceId === admin)),
      devices: keep.map((member) => member.deviceId),
      invites: [],
    },
    recipients: keep.map((member) => ({
      device: member.deviceId,
      boxPublicKey: member.keys.box.publicKey,
    })),
    signer: signer.keys.sign,
  });
  world.keys.set(rotated.manifest.epoch, rotated.projectKey);
  return rotated;
}

function keyRotatedBody(rotated: Awaited<ReturnType<typeof rotate>>) {
  return {
    epoch: rotated.manifest.epoch,
    keyId: rotated.rotation.keyId,
    rotation: { ...rotated.rotation },
    manifest: { ...rotated.manifest },
  };
}

describe("MembershipLog", () => {
  it("lets the creator's listed device sign for her and records her box key", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    expect(log.registry.memberOf(world.ana.deviceId)).toBe(world.ana.memberId);
    expect(log.boxKeyOf(world.ana.deviceId)).toBe(await toBase64Url(world.ana.keys.box.publicKey));
    const other = await newMember();
    expect(await log.authorize(other.memberId, world.ana.deviceId, 0)).toBe(false);
  });

  it("admits a member through an invite, once", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const { joiner, inviteKeys, record: joined, outcome } = await join(world, log);
    expect(joined.via).toBe("invite");
    expect(outcome).toEqual({ applied: true });
    expect(await log.authorize(joiner.memberId, joiner.deviceId, 0)).toBe("device");
    // Applying the same record again changes nothing and still reports it applied.
    expect(await log.apply(joined)).toEqual({ applied: true });
    // The invite is spent: a second MemberAdded from it does not open.
    const second = await generateDeviceKeys();
    const secondMember = await memberIdOf(second.sign.publicKey);
    const again = await seal(
      world,
      "MemberAdded",
      {
        member: secondMember,
        name: "Cy",
        device: await proof(world, secondMember, second),
        invite: await deviceIdOf(inviteKeys.publicKey),
      },
      secondMember,
      inviteKeys,
    );
    await expect(openAndApply(world, log, again)).rejects.toThrow("may not sign for its author");
  });

  it("refuses an invite MemberAdded that names someone else, an existing member, or the invite key", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const { inviteKeys } = await invite(world, log);
    const forAna = await seal(
      world,
      "MemberAdded",
      {
        member: world.ana.memberId,
        name: "Ana",
        device: await proof(world, world.ana.memberId, world.ana.keys),
        invite: await deviceIdOf(inviteKeys.publicKey),
      },
      world.ana.memberId,
      inviteKeys,
    );
    await expect(openAndApply(world, log, forAna)).rejects.toThrow("may not sign for its author");
    // The invite key as the joiner's own device: refused at open and in the log.
    const inviteDevice = { sign: inviteKeys, box: (await generateDeviceKeys()).box };
    const inviteMember = await memberIdOf(inviteKeys.publicKey);
    const asDevice = {
      member: inviteMember,
      name: "Eve",
      device: await proof(world, inviteMember, inviteDevice),
      invite: await deviceIdOf(inviteKeys.publicKey),
    };
    const sealed = await seal(world, "MemberAdded", asDevice, inviteMember, inviteKeys);
    await expect(openAndApply(world, log, sealed)).rejects.toThrow(
      "an invite key may sign only a MemberAdded for its author",
    );
    const direct = await record(world, "MemberAdded", asDevice, inviteMember, {
      device: await deviceIdOf(inviteKeys.publicKey),
      via: "invite",
    });
    expect(await log.apply(direct)).toEqual({
      applied: false,
      reason: "an invite key cannot become a device",
    });
  });

  it("adds a device signed by a current device of the member, with the new device's proof", async () => {
    const world = await newWorld();
    const log = await MembershipLog.create(world.project, world.chain);
    const laptop = await generateDeviceKeys();
    // Ana's listed device signs before her own MemberAdded: it is registered here.
    const added = await seal(
      world,
      "DeviceAdded",
      { member: world.ana.memberId, device: await proof(world, world.ana.memberId, laptop) },
      world.ana.memberId,
      world.ana.keys.sign,
    );
    expect((await openAndApply(world, log, added)).outcome).toEqual({ applied: true });
    const laptopId = await deviceIdOf(laptop.sign.publicKey);
    expect(log.registry.memberOf(world.ana.deviceId)).toBe(world.ana.memberId);
    expect(log.boxKeyOf(laptopId)).toBe(await toBase64Url(laptop.box.publicKey));
    expect(await log.authorize(world.ana.memberId, laptopId, 0)).toBe("device");
  });

  it("refuses to let a member claim another member's device", async () => {
    const cy = await newMember();
    const world = await newWorld([cy]);
    const log = await bootstrap(world);
    const { joiner: mallory } = await join(world, log);
    // Mallory names Cy's listed key with her own box key. She cannot sign
    // Cy's proof, so a proof by her own key is what she can send.
    const forged = {
      sign: cy.deviceId,
      box: await toBase64Url(mallory.keys.box.publicKey),
      proof: (await proof(world, mallory.memberId, mallory.keys)).proof,
    };
    const claim = await seal(
      world,
      "DeviceAdded",
      { member: mallory.memberId, device: forged },
      mallory.memberId,
      mallory.keys.sign,
    );
    expect((await openAndApply(world, log, claim)).outcome).toEqual({
      applied: false,
      reason: "the device's proof of holding its key does not verify",
    });
    expect((await addSelf(world, log, cy, "Cy")).outcome).toEqual({ applied: true });
    expect(log.boxKeyOf(cy.deviceId)).toBe(await toBase64Url(cy.keys.box.publicKey));
    // A rebuild of the same records gives the same result and does not throw.
    const rebuilt = await MembershipLog.rebuild(world.project, world.chain, world.records);
    expect(await rebuilt.authorize(cy.memberId, cy.deviceId, 0)).toBe("device");
  });

  it("turns two claims of one device into a refusal, not a throw", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const shared = await generateDeviceKeys();
    const sharedId = await deviceIdOf(shared.sign.publicKey);
    const { joiner } = await join(world, log);
    // Only the key's holder can prove it; here the holder proves it for two members.
    const forAna = await record(
      world,
      "DeviceAdded",
      { member: world.ana.memberId, device: await proof(world, world.ana.memberId, shared) },
      world.ana.memberId,
      { device: world.ana.deviceId },
    );
    const forBob = await record(
      world,
      "DeviceAdded",
      { member: joiner.memberId, device: await proof(world, joiner.memberId, shared) },
      joiner.memberId,
      { device: joiner.deviceId },
    );
    expect(await log.apply(forAna)).toEqual({ applied: true });
    expect(await log.apply(forBob)).toEqual({
      applied: false,
      reason: "device already belongs to another member",
    });
    expect(log.registry.memberOf(sharedId)).toBe(world.ana.memberId);
  });

  it("removes a manifest-listed device by rotation alone", async () => {
    const bob = await newMember();
    const world = await newWorld([bob]);
    const log = await bootstrap(world);
    expect((await addSelf(world, log, bob, "Bob")).outcome).toEqual({ applied: true });
    const rotated = await rotate(world, log, [world.ana], world.ana);
    world.chain.push(rotated.manifest);
    await log.appendManifest(rotated.manifest);
    expect(await log.authorize(bob.memberId, bob.deviceId, 0)).toBe("device");
    expect(await log.authorize(bob.memberId, bob.deviceId, 1)).toBe(false);
    const keyRotated = await seal(
      world,
      "KeyRotated",
      keyRotatedBody(rotated),
      world.ana.memberId,
      world.ana.keys.sign,
    );
    expect((await openAndApply(world, log, keyRotated)).outcome).toEqual({ applied: true });
    expect(log.keyIdFor(1)).toBe(rotated.rotation.keyId);
  });

  it("removes an invite joiner's device with a DeviceRemoved sealed in the new epoch", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const { joiner } = await join(world, log);
    const rotated = await rotate(world, log, [world.ana], world.ana);
    world.chain.push(rotated.manifest);
    await log.appendManifest(rotated.manifest);
    const removed = await seal(
      world,
      "DeviceRemoved",
      { member: joiner.memberId, device: joiner.deviceId, fromEpoch: 1 },
      world.ana.memberId,
      world.ana.keys.sign,
      1,
    );
    expect((await openAndApply(world, log, removed)).outcome).toEqual({ applied: true });
    expect(await log.authorize(joiner.memberId, joiner.deviceId, 0)).toBe("device");
    expect(await log.authorize(joiner.memberId, joiner.deviceId, 1)).toBe(false);
    const late = await seal(
      world,
      "FactAdded",
      { text: "still here", sources: [{ kind: "other", ref: "me" }] },
      joiner.memberId,
      joiner.keys.sign,
      1,
    );
    await expect(openAndApply(world, log, late)).rejects.toThrow(
      "may not sign for its author in this epoch",
    );
  });

  it("does not let a removed admin remove the admin who removed her", async () => {
    const carl = await newMember();
    const world = await newWorld([], [carl]);
    const log = await bootstrap(world);
    expect((await addSelf(world, log, carl, "Carl")).outcome).toEqual({ applied: true });
    // Carl rotates to epoch 1 without Ana.
    const rotated = await rotate(world, log, [carl], carl);
    world.chain.push(rotated.manifest);
    await log.appendManifest(rotated.manifest);
    // Ana still holds the epoch-0 key, so she seals her removal of Carl in epoch 0.
    const backdated = await seal(
      world,
      "DeviceRemoved",
      { member: carl.memberId, device: carl.deviceId, fromEpoch: 1 },
      world.ana.memberId,
      world.ana.keys.sign,
      0,
    );
    expect((await openAndApply(world, log, backdated)).outcome).toEqual({
      applied: false,
      reason: "a DeviceRemoved must be sealed in the epoch it takes effect from",
    });
    expect(await log.authorize(carl.memberId, carl.deviceId, 1)).toBe("device");
    // And in epoch 1 she cannot sign at all.
    await expect(
      seal(
        world,
        "DeviceRemoved",
        { member: carl.memberId, device: carl.deviceId, fromEpoch: 1 },
        world.ana.memberId,
        world.ana.keys.sign,
        1,
      ).then((sealed) => openAndApply(world, log, sealed)),
    ).rejects.toThrow("may not sign for its author in this epoch");
  });

  it("checks who removes a device and whose device it is", async () => {
    const bob = await newMember();
    const world = await newWorld([bob]);
    const log = await bootstrap(world);
    expect((await addSelf(world, log, bob, "Bob")).outcome).toEqual({ applied: true });
    const rotated = await rotate(world, log, [world.ana, bob], world.ana);
    world.chain.push(rotated.manifest);
    await log.appendManifest(rotated.manifest);
    const at1 = { epoch: 1 };
    // Bob, not an admin, removes Ana's device: refused.
    const byBob = await record(
      world,
      "DeviceRemoved",
      { member: world.ana.memberId, device: world.ana.deviceId, fromEpoch: 1 },
      bob.memberId,
      { device: bob.deviceId, ...at1 },
    );
    expect(await log.apply(byBob)).toEqual({
      applied: false,
      reason: "only the member or an admin removes a device",
    });
    // Ana names Bob's device under her own member ID: refused.
    const wrongMember = await record(
      world,
      "DeviceRemoved",
      { member: world.ana.memberId, device: bob.deviceId, fromEpoch: 1 },
      world.ana.memberId,
      { device: world.ana.deviceId, ...at1 },
    );
    expect(await log.apply(wrongMember)).toEqual({
      applied: false,
      reason: "the device does not belong to that member",
    });
    // Bob names a device nobody added yet: only an admin may.
    const stranger = await generateDeviceKeys();
    const strangerId = await deviceIdOf(stranger.sign.publicKey);
    const pendingByBob = await record(
      world,
      "DeviceRemoved",
      { member: bob.memberId, device: strangerId, fromEpoch: 1 },
      bob.memberId,
      { device: bob.deviceId, ...at1 },
    );
    expect(await log.apply(pendingByBob)).toEqual({
      applied: false,
      reason: "only an admin removes a device that is not yet added",
    });
    // Bob removes his own device: applied.
    const self = await record(
      world,
      "DeviceRemoved",
      { member: bob.memberId, device: bob.deviceId, fromEpoch: 1 },
      bob.memberId,
      { device: bob.deviceId, ...at1 },
    );
    expect(await log.apply(self)).toEqual({ applied: true });
    expect(await log.authorize(bob.memberId, bob.deviceId, 1)).toBe(false);
  });

  it("keeps an admin's removal of a device that is listed but not yet added", async () => {
    const cy = await newMember();
    const world = await newWorld([cy]);
    const log = await bootstrap(world);
    const rotated = await rotate(world, log, [world.ana, cy], world.ana);
    world.chain.push(rotated.manifest);
    await log.appendManifest(rotated.manifest);
    // Cy is listed in epoch 1 and could sign from her hash, until an admin removes her.
    expect(await log.authorize(cy.memberId, cy.deviceId, 1)).toBe("device");
    const removal = await record(
      world,
      "DeviceRemoved",
      { member: cy.memberId, device: cy.deviceId, fromEpoch: 1 },
      world.ana.memberId,
      { device: world.ana.deviceId, epoch: 1 },
    );
    expect(await log.apply(removal)).toEqual({ applied: true });
    expect(await log.authorize(cy.memberId, cy.deviceId, 1)).toBe(false);
  });

  it("counts a KeyRotated only once the relay's chain holds its manifest", async () => {
    const dan = await newMember();
    const world = await newWorld([], [dan]);
    const log = await bootstrap(world);
    expect((await addSelf(world, log, dan, "Dan")).outcome).toEqual({ applied: true });
    // Dan races his own rotation, dropping Ana, to a peer that is behind the relay.
    const dans = await rotate(world, log, [dan], dan);
    const forked = await record(world, "KeyRotated", keyRotatedBody(dans), dan.memberId, {
      device: dan.deviceId,
    });
    expect(await log.apply(forked)).toEqual({
      applied: false,
      reason: "the relay's chain does not hold the rotation's manifest yet",
    });
    expect(log.manifest.epoch).toBe(0);
    // The relay accepted Ana's rotation, which drops Dan.
    const anas = await rotate(world, log, [world.ana], world.ana);
    await log.appendManifest(anas.manifest);
    const real = await record(world, "KeyRotated", keyRotatedBody(anas), world.ana.memberId, {
      device: world.ana.deviceId,
    });
    expect(await log.apply(real)).toEqual({ applied: true });
    expect(log.keyIdFor(1)).toBe(anas.rotation.keyId);
    expect(await log.apply(forked)).toEqual({
      applied: false,
      reason: "the relay's chain does not hold the rotation's manifest yet",
    });
    expect(await log.authorize(dan.memberId, dan.deviceId, 1)).toBe(false);
  });

  it("refuses a KeyRotated whose rotation does not match the chain's manifest", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const rotated = await rotate(world, log, [world.ana], world.ana);
    await log.appendManifest(rotated.manifest);
    const tampered = keyRotatedBody(rotated);
    const forged = await record(
      world,
      "KeyRotated",
      { ...tampered, rotation: { ...tampered.rotation, sig: rotated.manifest.sig } },
      world.ana.memberId,
      { device: world.ana.deviceId },
    );
    expect(await log.apply(forged)).toEqual({
      applied: false,
      reason: "the rotation's signature does not verify",
    });
    // Each failed check of the rotation has its own reason.
    const otherWorld = await newWorld();
    const cases: [Record<string, unknown>, string][] = [
      [{ project: otherWorld.project }, "the rotation is for another project"],
      [
        { signer: (await newMember()).deviceId },
        "the rotation is not signed by the admin who signed its manifest",
      ],
      [{ sealedKeys: [] }, "the rotation does not seal the key to exactly the manifest's devices"],
      [
        { manifest: rotated.manifest.keyId },
        "the rotation does not match the manifest that rotates to its epoch",
      ],
      [{ sig: 7 }, "the rotation is malformed"],
    ];
    for (const [change, reason] of cases) {
      const bad = await record(
        world,
        "KeyRotated",
        { ...tampered, rotation: { ...tampered.rotation, ...change } },
        world.ana.memberId,
        { device: world.ana.deviceId },
      );
      expect(await log.apply(bad), reason).toEqual({ applied: false, reason });
    }
  });

  it("refuses a peer's bad rotation, and throws a bug in this code", () => {
    expect(rotationRefusal(new CryptoVerifyError("chain broke"))).toBe(
      "the rotation's manifest does not verify",
    );
    expect(rotationRefusal(new CryptoFormatError("bad"))).toBe("the rotation is malformed");
    // A bug in this code is thrown, not taken for a peer's bad rotation.
    expect(() => rotationRefusal(new TypeError("boom"))).toThrow(TypeError);
  });

  it("gives callers a frozen registry view with no way to change it", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const view = log.registry as unknown as Record<string, unknown>;
    expect(Object.isFrozen(view)).toBe(true);
    expect(view.addDevice).toBeUndefined();
    expect(view.spendInvite).toBeUndefined();
    expect(() => {
      view.memberOf = () => "mallory";
    }).toThrow(TypeError);
    expect(log.registry.memberOf(world.ana.deviceId)).toBe(world.ana.memberId);
  });

  it("refuses MemberAdded records that break each rule, in the log itself", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const bob = await generateDeviceKeys();
    const bobId = await memberIdOf(bob.sign.publicKey);
    const bobDevice = await deviceIdOf(bob.sign.publicKey);
    const device = await proof(world, bobId, bob);
    const cases: Array<[MembershipRecord, string]> = [
      [
        await record(world, "MemberAdded", { member: bobId, name: "Bob" }, bobId, {
          device: bobDevice,
        }),
        "MemberAdded has no device keys",
      ],
      [
        await record(
          world,
          "MemberAdded",
          { member: bobId, name: "Bob", device },
          world.ana.memberId,
          {
            device: bobDevice,
          },
        ),
        "MemberAdded must be written by the member it adds",
      ],
      [
        await record(
          world,
          "MemberAdded",
          { member: world.ana.memberId, name: "Ana", device },
          world.ana.memberId,
          { device: bobDevice },
        ),
        "member ID is not the hash of the device's signing key",
      ],
      [
        await record(
          world,
          "MemberAdded",
          { member: bobId, name: "Bob", device: { ...device, box: device.sign } },
          bobId,
          { device: bobDevice },
        ),
        "the device's proof of holding its key does not verify",
      ],
      // Signed by Bob's device, which no manifest lists.
      [
        await record(world, "MemberAdded", { member: bobId, name: "Bob", device }, bobId, {
          device: bobDevice,
        }),
        "MemberAdded is signed by neither an invite nor its own listed device",
      ],
      // Claimed to be invite-signed, by a key that is no invite.
      [
        await record(world, "MemberAdded", { member: bobId, name: "Bob", device }, bobId, {
          device: world.ana.deviceId,
          via: "invite",
        }),
        "invite is spent, for another epoch, or not an invite",
      ],
    ];
    for (const [bad, reason] of cases) {
      expect(await log.apply(bad), reason).toEqual({ applied: false, reason });
    }
    expect(log.registry.memberOf(bobDevice)).toBeUndefined();
  });

  it("refuses records for another project, of other kinds, or with a bad epoch", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const other = await newWorld();
    const foreign = await record(
      other,
      "MemberAdded",
      {
        member: other.ana.memberId,
        name: "Ana",
        device: await proof(other, other.ana.memberId, other.ana.keys),
      },
      other.ana.memberId,
      { device: other.ana.deviceId },
    );
    expect(await log.apply(foreign)).toEqual({
      applied: false,
      reason: "event is for another project",
    });
    const fact = await record(
      world,
      "FactAdded",
      { text: "x", sources: [{ kind: "other", ref: "y" }] },
      world.ana.memberId,
      { device: world.ana.deviceId },
    );
    expect(await log.apply(fact)).toEqual({ applied: false, reason: "not a membership event" });
    expect(await log.apply({ ...fact, epoch: -1 })).toEqual({
      applied: false,
      reason: "not a membership event",
    });
    const removal = await record(
      world,
      "DeviceRemoved",
      { member: world.ana.memberId, device: world.ana.deviceId, fromEpoch: 1 },
      world.ana.memberId,
      { device: world.ana.deviceId },
    );
    expect(await log.apply({ ...removal, epoch: -1 })).toEqual({
      applied: false,
      reason: "the record's epoch is not a non-negative integer",
    });
  });

  it("requires a derived project ID at project-level entry points, not for single events", async () => {
    const world = await newWorld();
    await expect(MembershipLog.create("billing-rewrite", world.chain)).rejects.toThrow(
      "project must be a derived project ID",
    );
    await expect(
      createInvite({
        site: SITE,
        project: "billing-rewrite",
        epoch: 0,
        projectKey: world.keys.get(0) as Uint8Array,
        members: [],
        now: 0,
      }),
    ).rejects.toThrow("project must be a derived project ID");
    // Sealing one event works for any project ID of LLD-02's shape.
    const made = makeEvent("WorkItemOpened", { title: "x" });
    await expect(
      sealEnvelope({
        eventBytes: canonicalBytes(made),
        eventId: await eventId(made),
        project: made.project,
        epoch: 0,
        author: made.author,
        signer: world.ana.keys.sign,
        projectKey: world.keys.get(0) as Uint8Array,
      }),
    ).resolves.toBeDefined();
  });

  it("refuses a deeply nested event from applyOpened as unparsable, not a stack overflow", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const deep = `{"rotation":${"[".repeat(200_000)}${"]".repeat(200_000)}}`;
    const outcome = await log.applyOpened({
      eventBytes: new TextEncoder().encode(deep),
      eventId: "0".repeat(64),
      author: world.ana.memberId,
      device: world.ana.deviceId,
      epoch: 0,
      keyId: (await newMember()).deviceId,
      via: "device",
    });
    expect(outcome).toEqual({ applied: false, reason: "the event does not parse" });
  });

  it("refuses a manifest chain that starts with another project", async () => {
    const world = await newWorld();
    const other = await newWorld();
    await expect(MembershipLog.create(world.project, other.chain)).rejects.toThrow(
      "manifest is for another project",
    );
  });

  it("rebuilds in event order, so a device added after an invite join survives reordering", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const { joiner } = await join(world, log);
    const laptop = await generateDeviceKeys();
    const laptopId = await deviceIdOf(laptop.sign.publicKey);
    // The joiner's DeviceAdded only opens after the join registers his device.
    const added = await seal(
      world,
      "DeviceAdded",
      { member: joiner.memberId, device: await proof(world, joiner.memberId, laptop) },
      joiner.memberId,
      joiner.keys.sign,
    );
    expect((await openAndApply(world, log, added)).outcome).toEqual({ applied: true });
    // Stored in reverse, the rebuild still applies the join first.
    const rebuilt = await MembershipLog.rebuild(
      world.project,
      world.chain,
      [...world.records].reverse(),
    );
    expect(await rebuilt.authorize(joiner.memberId, laptopId, 0)).toBe("device");
    expect(rebuilt.boxKeyOf(laptopId)).toBe(log.boxKeyOf(laptopId));
    // The invite is spent after the rebuild too.
    const inviteKey = (world.chain[1] as RelayManifest).invites[0]?.key as string;
    const someone = await memberIdOf((await generateDeviceKeys()).sign.publicKey);
    expect(rebuilt.registry.authorize(someone, inviteKey, 0)).toBe(false);
  });
});

describe("isInviteMemberAdded", () => {
  it("accepts only a proven MemberAdded that adds its author, signed by another key", async () => {
    const world = await newWorld();
    const keys = await generateDeviceKeys();
    const member = await memberIdOf(keys.sign.publicKey);
    const device = await proof(world, member, keys);
    const inviteKey = (await newMember()).deviceId;
    const signer = { author: member, device: inviteKey };
    const bytes = (body: EventBody<"MemberAdded">, author = member) =>
      canonicalBytes(makeEvent("MemberAdded", body, { author, project: world.project }));
    expect(
      await isInviteMemberAdded(bytes({ member, name: "Bob", device, invite: inviteKey }), signer),
    ).toBe(true);
    // It must name the invite key that signed it.
    expect(await isInviteMemberAdded(bytes({ member, name: "Bob", device }), signer)).toBe(false);
    expect(await isInviteMemberAdded(bytes({ member, name: "Bob" }), signer)).toBe(false);
    expect(
      await isInviteMemberAdded(
        bytes({ member, name: "Bob", device: { ...device, box: device.sign }, invite: inviteKey }),
        signer,
      ),
    ).toBe(false);
    expect(
      await isInviteMemberAdded(bytes({ member, name: "Bob", device, invite: device.sign }), {
        author: member,
        device: device.sign,
      }),
    ).toBe(false);
    const other = await memberIdOf((await generateDeviceKeys()).sign.publicKey);
    expect(
      await isInviteMemberAdded(
        bytes({ member: other, name: "Eve", device, invite: inviteKey }, other),
        {
          author: other,
          device: inviteKey,
        },
      ),
    ).toBe(false);
    expect(await isInviteMemberAdded(canonicalBytes({ kind: "FactAdded" }), signer)).toBe(false);
  });
});
