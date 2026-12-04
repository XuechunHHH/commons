// Membership rebuilt from real LLD-02 events, opened through openEnvelope
// with the log's own authorize, as a peer does.

import { describe, expect, it } from "vitest";
import type { EventBody, EventKind } from "../events.js";
import { eventId, parseEvent } from "../events.js";
import { makeEvent, TEST_EPOCH_MS } from "../test-support.js";
import { parseDecryptedJson, toBase64Url } from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import { newMember, type TestMember, testEventId } from "./crypto.test-support.js";
import { openEnvelope, type SealedEnvelope, sealEnvelope } from "./envelope.js";
import { createInvite, openInviteBundle, parseInviteLink } from "./invite.js";
import { generateDeviceKeys, generateProjectKey, memberIdOf, type SigningKeyPair } from "./keys.js";
import { createNextManifest, createProject, type RelayManifest } from "./manifest.js";
import { isInviteMemberAdded, MembershipLog, type MembershipRecord } from "./membership-log.js";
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

async function deviceKeysOf(member: TestMember) {
  return {
    sign: member.deviceId,
    box: await toBase64Url(member.keys.box.publicKey),
  };
}

/** A project created by Ana, with her first manifest. */
async function newWorld(): Promise<World> {
  const ana = await newMember();
  const { project, genesis } = await createProject(
    { admins: [ana.deviceId], devices: [ana.deviceId], invites: [] },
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

/** Seals a real event as `author`, signed by `signer`, in `epoch`. */
async function seal<K extends EventKind>(
  world: World,
  kind: K,
  body: EventBody<K>,
  author: string,
  signer: SigningKeyPair,
  epoch = 0,
): Promise<SealedEnvelope> {
  world.clock += 1;
  const event = makeEvent(kind, body, {
    author,
    project: world.project,
    ms: TEST_EPOCH_MS + world.clock,
  });
  return sealEnvelope({
    eventBytes: canonicalBytes(event),
    eventId: await eventId(event),
    project: world.project,
    epoch,
    author,
    signer,
    projectKey: world.keys.get(epoch) as Uint8Array,
  });
}

/** Opens as a peer does, then applies it to the log. Returns the record. */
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
  return { record, outcome: await log.apply(record) };
}

async function bootstrap(world: World) {
  const log = await MembershipLog.create(world.project, world.chain);
  const added = await seal(
    world,
    "MemberAdded",
    { member: world.ana.memberId, name: "Ana", device: await deviceKeysOf(world.ana) },
    world.ana.memberId,
    world.ana.keys.sign,
  );
  expect((await openAndApply(world, log, added)).outcome).toEqual({ applied: true });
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
    deviceId: await toBase64Url(keys.sign.publicKey),
  };
  return { joiner, inviteKeys: contents.inviteKeys };
}

describe("MembershipLog", () => {
  it("lets the creator's listed device sign for her and records her box key", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    expect(log.registry.memberOf(world.ana.deviceId)).toBe(world.ana.memberId);
    expect(log.boxKeyOf(world.ana.deviceId)).toBe(await toBase64Url(world.ana.keys.box.publicKey));
    // A listed device signs only for the member its key hashes to.
    const other = await newMember();
    expect(await log.authorize(other.memberId, world.ana.deviceId, 0)).toBe(false);
  });

  it("admits a member through an invite, once, only for the joiner's own member ID", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const { joiner, inviteKeys } = await invite(world, log);
    const body = (member: string) => ({
      member,
      name: "Bob",
      device: { sign: joiner.deviceId, box: "" },
    });
    const box = await toBase64Url(joiner.keys.box.publicKey);

    // An invite MemberAdded that names someone else, or an existing member, is refused.
    const forAna = await seal(
      world,
      "MemberAdded",
      { ...body(world.ana.memberId), device: { sign: world.ana.deviceId, box } },
      world.ana.memberId,
      inviteKeys,
    );
    await expect(openAndApply(world, log, forAna)).rejects.toThrow("may not sign for its author");
    const someoneElse = await newMember();
    const mismatched = await seal(
      world,
      "MemberAdded",
      { member: someoneElse.memberId, name: "Eve", device: { sign: joiner.deviceId, box } },
      someoneElse.memberId,
      inviteKeys,
    );
    await expect(openAndApply(world, log, mismatched)).rejects.toThrow(
      "an invite key may sign only a MemberAdded for its author",
    );

    const join = await seal(
      world,
      "MemberAdded",
      { ...body(joiner.memberId), device: { sign: joiner.deviceId, box } },
      joiner.memberId,
      inviteKeys,
    );
    const { record, outcome } = await openAndApply(world, log, join);
    expect(record.via).toBe("invite");
    expect(outcome).toEqual({ applied: true });
    expect(log.registry.memberOf(joiner.deviceId)).toBe(joiner.memberId);
    expect(await log.authorize(joiner.memberId, joiner.deviceId, 0)).toBe("device");

    // The invite is spent: a second MemberAdded from it does not open.
    const second = await generateDeviceKeys();
    const secondMember = await memberIdOf(second.sign.publicKey);
    const again = await seal(
      world,
      "MemberAdded",
      {
        member: secondMember,
        name: "Cy",
        device: {
          sign: await toBase64Url(second.sign.publicKey),
          box: await toBase64Url(second.box.publicKey),
        },
      },
      secondMember,
      inviteKeys,
    );
    await expect(openAndApply(world, log, again)).rejects.toThrow("may not sign for its author");
  });

  it("adds a device signed by a current device of the member, and refuses one signed by another", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const laptop = await generateDeviceKeys();
    const laptopKeys = {
      sign: await toBase64Url(laptop.sign.publicKey),
      box: await toBase64Url(laptop.box.publicKey),
    };
    const added = await seal(
      world,
      "DeviceAdded",
      { member: world.ana.memberId, device: laptopKeys },
      world.ana.memberId,
      world.ana.keys.sign,
    );
    expect((await openAndApply(world, log, added)).outcome).toEqual({ applied: true });
    expect(await log.authorize(world.ana.memberId, laptopKeys.sign, 0)).toBe("device");

    // Mallory cannot add a device for Ana: the envelope does not open.
    const mallory = await newMember();
    const forged = await seal(
      world,
      "DeviceAdded",
      { member: world.ana.memberId, device: laptopKeys },
      world.ana.memberId,
      mallory.keys.sign,
    );
    await expect(openAndApply(world, log, forged)).rejects.toThrow("may not sign for its author");
  });

  it("removes a member's device by rotation, and refuses its writes in the new epoch", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const { joiner, inviteKeys } = await invite(world, log);
    const join = await seal(
      world,
      "MemberAdded",
      {
        member: joiner.memberId,
        name: "Bob",
        device: { sign: joiner.deviceId, box: await toBase64Url(joiner.keys.box.publicKey) },
      },
      joiner.memberId,
      inviteKeys,
    );
    await openAndApply(world, log, join);

    // Ana removes Bob: a rotation to epoch 1 that drops his device, and the
    // DeviceRemoved that records why.
    const previous = world.chain[world.chain.length - 1] as RelayManifest;
    const rotated = await rotateProjectKey({
      previous,
      contents: { admins: [world.ana.deviceId], devices: [world.ana.deviceId], invites: [] },
      recipients: [{ device: world.ana.deviceId, boxPublicKey: world.ana.keys.box.publicKey }],
      signer: world.ana.keys.sign,
    });
    world.chain.push(rotated.manifest);
    const keyRotated = await seal(
      world,
      "KeyRotated",
      {
        epoch: 1,
        keyId: rotated.rotation.keyId,
        rotation: { ...rotated.rotation },
        manifest: { ...rotated.manifest },
      },
      world.ana.memberId,
      world.ana.keys.sign,
    );
    expect((await openAndApply(world, log, keyRotated)).outcome).toEqual({ applied: true });
    expect(log.manifest.epoch).toBe(1);
    expect(log.keyIdFor(1)).toBe(rotated.rotation.keyId);
    world.keys.set(1, rotated.projectKey);
    const removed = await seal(
      world,
      "DeviceRemoved",
      { member: joiner.memberId, device: joiner.deviceId, fromEpoch: 1 },
      world.ana.memberId,
      world.ana.keys.sign,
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

  it("refuses a DeviceRemoved by a member who is neither the device's member nor an admin", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const { joiner, inviteKeys } = await invite(world, log);
    await openAndApply(
      world,
      log,
      await seal(
        world,
        "MemberAdded",
        {
          member: joiner.memberId,
          name: "Bob",
          device: { sign: joiner.deviceId, box: await toBase64Url(joiner.keys.box.publicKey) },
        },
        joiner.memberId,
        inviteKeys,
      ),
    );
    const byBob = await seal(
      world,
      "DeviceRemoved",
      { member: world.ana.memberId, device: world.ana.deviceId, fromEpoch: 1 },
      joiner.memberId,
      joiner.keys.sign,
    );
    expect((await openAndApply(world, log, byBob)).outcome).toEqual({
      applied: false,
      reason: "only the member or an admin removes a device",
    });
    expect(await log.authorize(world.ana.memberId, world.ana.deviceId, 1)).toBe("device");
  });

  it("refuses a MemberAdded without device keys and a KeyRotated outside the chain", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const bare = await seal(
      world,
      "MemberAdded",
      { member: world.ana.memberId, name: "Ana again" },
      world.ana.memberId,
      world.ana.keys.sign,
    );
    expect((await openAndApply(world, log, bare)).outcome).toEqual({
      applied: false,
      reason: "MemberAdded has no device keys",
    });
    // A rotation of another project's chain does not follow this one.
    const other = await newWorld();
    const rotated = await rotateProjectKey({
      previous: other.chain[0] as RelayManifest,
      contents: { admins: [other.ana.deviceId], devices: [other.ana.deviceId], invites: [] },
      recipients: [{ device: other.ana.deviceId, boxPublicKey: other.ana.keys.box.publicKey }],
      signer: other.ana.keys.sign,
    });
    const stray = await seal(
      world,
      "KeyRotated",
      {
        epoch: 1,
        keyId: rotated.rotation.keyId,
        rotation: { ...rotated.rotation },
        manifest: { ...rotated.manifest },
      },
      world.ana.memberId,
      world.ana.keys.sign,
    );
    const { outcome } = await openAndApply(world, log, stray);
    expect(outcome.applied).toBe(false);
    expect(log.manifest.epoch).toBe(0);
  });

  it("rebuilds the same membership from the stored records, in any order", async () => {
    const world = await newWorld();
    const log = await bootstrap(world);
    const { joiner, inviteKeys } = await invite(world, log);
    await openAndApply(
      world,
      log,
      await seal(
        world,
        "MemberAdded",
        {
          member: joiner.memberId,
          name: "Bob",
          device: { sign: joiner.deviceId, box: await toBase64Url(joiner.keys.box.publicKey) },
        },
        joiner.memberId,
        inviteKeys,
      ),
    );
    const rebuilt = await MembershipLog.rebuild(
      world.project,
      world.chain,
      [...world.records].reverse(),
    );
    for (const member of [world.ana, joiner]) {
      expect(await rebuilt.authorize(member.memberId, member.deviceId, 0)).toBe(
        await log.authorize(member.memberId, member.deviceId, 0),
      );
      expect(rebuilt.boxKeyOf(member.deviceId)).toBe(log.boxKeyOf(member.deviceId));
    }
    // The invite stays spent after the rebuild.
    expect(rebuilt.registry.authorize(joiner.memberId, joiner.deviceId, 0)).toBe("device");
  });
});

describe("isInviteMemberAdded", () => {
  it("accepts only a MemberAdded that adds its author, with a member ID that hashes the device key", async () => {
    const world = await newWorld();
    const keys = await generateDeviceKeys();
    const member = await memberIdOf(keys.sign.publicKey);
    const device = {
      sign: await toBase64Url(keys.sign.publicKey),
      box: await toBase64Url(keys.box.publicKey),
    };
    const bytes = (body: EventBody<"MemberAdded">, author = member) =>
      canonicalBytes(makeEvent("MemberAdded", body, { author, project: world.project }));
    expect(
      await isInviteMemberAdded(bytes({ member, name: "Bob", device }), { author: member }),
    ).toBe(true);
    expect(await isInviteMemberAdded(bytes({ member, name: "Bob" }), { author: member })).toBe(
      false,
    );
    const other = await memberIdOf((await generateDeviceKeys()).sign.publicKey);
    expect(
      await isInviteMemberAdded(bytes({ member: other, name: "Eve", device }, other), {
        author: other,
      }),
    ).toBe(false);
    expect(
      await isInviteMemberAdded(canonicalBytes({ kind: "FactAdded" }), { author: member }),
    ).toBe(false);
  });
});
