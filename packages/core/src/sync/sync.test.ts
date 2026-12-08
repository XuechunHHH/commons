// Unit tests for the device side of sync: bucket hashes, the protocol's
// parsing and hello signatures, reconnect delays, the checks the intake runs
// before applying an event, and the membership rules for writes made off
// the relay.

import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonical.js";
import { formatHlc, MAX_CLOCK_DRIFT_MS } from "../clock.js";
import { utf8 } from "../crypto/bytes.js";
import {
  newMember,
  newProject,
  type TestMember,
  type TestProject,
} from "../crypto/crypto.test-support.js";
import { proveDeviceKeys } from "../crypto/device-proof.js";
import { DeviceRegistry } from "../crypto/devices.js";
import { sealEnvelope } from "../crypto/envelope.js";
import { createInvite, openInviteBundle, parseInviteLink } from "../crypto/invite.js";
import { deviceIdOf } from "../crypto/keys.js";
import { createNextManifest } from "../crypto/manifest.js";
import { type Event, eventId, parseEvent } from "../events.js";
import { Projector } from "../projector.js";
import { nodeMemoryStore } from "../test-support.js";
import { BucketIndex, bucketHash, bucketOf, differingBuckets } from "./buckets.js";
import { reconnectDelay } from "./client.js";
import { EventIntake, NotSyncableError, sealForSync } from "./intake.js";
import { InviteLedger, inviteWinner, ManifestChain, membershipAuthorizer } from "./membership.js";
import {
  BRIEF_WAIT_MS,
  BRIEFLY_BUSY_MESSAGE,
  MAX_MESSAGE_LENGTH,
  ProtocolError,
  parseClientMessage,
  parseRelayMessage,
  REJECT_MESSAGES,
  rejectMessage,
  signHello,
  UNNAMED_REJECT_MESSAGE,
  verifyHello,
} from "./protocol.js";
import { MemorySyncStore } from "./store.js";

const ID_A = "a".repeat(64);
const ID_B = "b".repeat(64);
const ID_C = "c".repeat(64);
const NOW = Date.UTC(2026, 11, 4, 12);

function fact(project: string, author: string, options: { scope?: string; ms?: number } = {}) {
  return parseEvent({
    v: 1,
    kind: "FactAdded",
    project,
    author,
    hlc: formatHlc({ ms: options.ms ?? NOW, counter: 0, member: author }),
    body: {
      text: "the parser is in src/parse.ts",
      sources: [{ kind: "file", ref: "src/parse.ts" }],
      ...(options.scope === undefined ? {} : { scope: options.scope }),
    },
  });
}

async function setup(now = () => NOW) {
  const admin = await newMember();
  const other = await newMember();
  const project = await newProject(admin, [other]);
  const chain = await ManifestChain.fromChain(project.project, [project.genesis]);
  const projector = await Projector.open(nodeMemoryStore(), {
    project: project.project,
    creator: admin.memberId,
  });
  const store = new MemorySyncStore();
  const intake = new EventIntake({
    project: project.project,
    creator: admin.memberId,
    sink: projector,
    store,
    projectKeyFor: (epoch) => project.keys.get(epoch),
    authorize: membershipAuthorizer(project.registry, chain),
    now,
  });
  return { admin, other, project, chain, projector, store, intake };
}

function seal(project: TestProject, by: TestMember, event: Event) {
  return sealForSync(event, {
    project: project.project,
    epoch: 0,
    projectKey: project.keys.get(0) as Uint8Array,
    signer: by.keys.sign,
  });
}

/** Seals any bytes as `author`, skipping `sealForSync`'s checks, as a misbehaving peer could. */
async function sealRaw(project: TestProject, by: TestMember, author: string, event: unknown) {
  const text = canonicalJson(event as never);
  return sealEnvelope({
    eventBytes: utf8(text),
    eventId: await eventId(event as Event),
    project: project.project,
    epoch: 0,
    author,
    signer: by.keys.sign,
    projectKey: project.keys.get(0) as Uint8Array,
  });
}

describe("buckets", () => {
  it("names a bucket by author and the first hex digit of the event ID", () => {
    expect(bucketOf("ana", ID_A)).toBe("ana.a");
    expect(() => bucketOf("ana", "not-an-id")).toThrow(TypeError);
  });

  it("hashes a bucket's IDs in any order to the same value", async () => {
    expect(await bucketHash([ID_A, ID_B])).toBe(await bucketHash([ID_B, ID_A]));
    expect(await bucketHash([ID_A])).not.toBe(await bucketHash([ID_B]));
  });

  it("keeps hashes current as events arrive and reports the buckets that differ", async () => {
    const mine = new BucketIndex();
    const theirs = new BucketIndex();
    expect(mine.add("ana", ID_A)).toBe(true);
    expect(mine.add("ana", ID_A)).toBe(false);
    theirs.add("ana", ID_A);
    expect(differingBuckets(await mine.hashes(), await theirs.hashes())).toEqual([]);
    mine.add("bo", ID_B);
    theirs.add("ana", `a${"0".repeat(63)}`);
    expect(differingBuckets(await mine.hashes(), await theirs.hashes())).toEqual(["ana.a", "bo.b"]);
    expect(mine.ids("ana.a")).toEqual([ID_A]);
    expect(mine.size).toBe(2);
  });
});

describe("protocol", () => {
  it("refuses text that is too long, not JSON, or not a known message", () => {
    expect(() => parseClientMessage("x".repeat(MAX_MESSAGE_LENGTH + 1))).toThrow(ProtocolError);
    expect(() => parseClientMessage("{")).toThrow(ProtocolError);
    expect(() => parseClientMessage(JSON.stringify({ type: "list" }))).toThrow(ProtocolError);
    expect(() => parseClientMessage(JSON.stringify({ type: "want", eventIds: ["x"] }))).toThrow(
      ProtocolError,
    );
    expect(() =>
      parseRelayMessage(JSON.stringify({ type: "ack", eventIds: [ID_A], extra: 1 })),
    ).toThrow(ProtocolError);
    expect(parseClientMessage(JSON.stringify({ type: "want", eventIds: [ID_A] }))).toEqual({
      type: "want",
      eventIds: [ID_A],
    });
  });

  it("words a reject by whether it names a change, and by how long the relay asks to wait", () => {
    expect(rejectMessage("malformed", { eventId: ID_A })).toBe(REJECT_MESSAGES.malformed);
    expect(rejectMessage("malformed", { eventId: null })).toBe(UNNAMED_REJECT_MESSAGE);
    expect(rejectMessage("hello refused", { eventId: null })).toBe(
      REJECT_MESSAGES["hello refused"],
    );
    expect(rejectMessage("relay busy", { retryAfterMs: 1_000 })).toBe(BRIEFLY_BUSY_MESSAGE);
    expect(rejectMessage("relay busy", { retryAfterMs: BRIEF_WAIT_MS + 1 })).toBe(
      REJECT_MESSAGES["relay busy"],
    );
    expect(rejectMessage("relay busy")).toBe(REJECT_MESSAGES["relay busy"]);
  });

  it("binds a hello signature to the project and the relay's nonce", async () => {
    const member = await newMember();
    const signed = await signHello("proj", "nonce-1", member.keys.sign);
    expect(await verifyHello("proj", "nonce-1", signed.device, signed.sig)).toBe(true);
    expect(await verifyHello("proj", "nonce-2", signed.device, signed.sig)).toBe(false);
    expect(await verifyHello("other", "nonce-1", signed.device, signed.sig)).toBe(false);
    expect(await verifyHello("proj", "nonce-1", "bad", signed.sig)).toBe(false);
  });
});

describe("reconnect delay", () => {
  it("backs off from 1 second to at most 30, with jitter in the upper half", () => {
    expect(reconnectDelay(0, () => 0)).toBe(500);
    expect(reconnectDelay(0, () => 1)).toBe(1_000);
    expect(reconnectDelay(3, () => 1)).toBe(8_000);
    expect(reconnectDelay(10, () => 1)).toBe(30_000);
    expect(reconnectDelay(100, () => 0)).toBe(15_000);
  });
});

describe("intake", () => {
  it("applies a verified event and stores its envelope", async () => {
    const { admin, project, projector, store, intake } = await setup();
    const event = fact(project.project, admin.memberId, { scope: "project" });
    const sealed = await seal(project, admin, event);
    const outcomes = await intake.receive([sealed]);
    expect(outcomes).toEqual([{ eventId: sealed.envelope.eventId, status: "applied" }]);
    expect(await projector.facts()).toHaveLength(1);
    expect((await store.get(sealed.envelope.eventId))?.keyRecord).toEqual(sealed.keyRecord);
    expect(await intake.receive([sealed])).toEqual([
      { eventId: sealed.envelope.eventId, status: "duplicate" },
    ]);
  });

  it("never seals or applies a private fact", async () => {
    const { admin, project, projector, intake } = await setup();
    const privateFact = fact(project.project, admin.memberId);
    await expect(seal(project, admin, privateFact)).rejects.toThrow(NotSyncableError);
    const sealed = await sealRaw(project, admin, admin.memberId, privateFact);
    const [outcome] = await intake.receive([sealed]);
    expect(outcome).toMatchObject({ status: "refused", reason: "private facts are never synced" });
    expect(await projector.facts()).toHaveLength(0);
  });

  it("refuses an event that names another author than its envelope", async () => {
    const { admin, other, project, projector, intake } = await setup();
    const event = fact(project.project, other.memberId, { scope: "project" });
    const sealed = await sealRaw(project, admin, admin.memberId, event);
    const [outcome] = await intake.receive([sealed]);
    expect(outcome).toMatchObject({
      status: "refused",
      reason: "event does not match its envelope",
    });
    expect(await projector.facts()).toHaveLength(0);
  });

  it("refuses a MemberAdded that names an invite its device signed instead", async () => {
    const { other, project, projector, intake } = await setup();
    const invite = (await newMember()).deviceId;
    const event = parseEvent({
      v: 1,
      kind: "MemberAdded",
      project: project.project,
      author: other.memberId,
      hlc: formatHlc({ ms: NOW, counter: 0, member: other.memberId }),
      body: {
        member: other.memberId,
        name: "Bo",
        device: await proveDeviceKeys(project.project, other.memberId, other.keys),
        invite,
      },
    });
    const sealed = await seal(project, other, event);
    const [outcome] = await intake.receive([sealed]);
    expect(outcome).toMatchObject({
      status: "refused",
      reason: "names an invite that did not sign it",
    });
    expect(
      (await projector.members()).find((m) => m.id === other.memberId)?.name ?? null,
    ).toBeNull();
  });

  it("refuses an envelope whose signature or key record does not verify", async () => {
    const { admin, project, store, intake } = await setup();
    const event = fact(project.project, admin.memberId, { scope: "project" });
    const sealed = await seal(project, admin, event);
    const forged = {
      envelope: { ...sealed.envelope, sig: "A".repeat(86) },
      keyRecord: sealed.keyRecord,
    };
    expect((await intake.receive([forged]))[0]?.status).toBe("refused");
    expect(await store.get(sealed.envelope.eventId)).toBeUndefined();
    expect((await intake.receive([{ envelope: sealed.envelope }]))[0]?.reason).toBe(
      "no key record",
    );
  });

  it("holds an event of an unknown kind whose clock is too far ahead", async () => {
    let now = NOW;
    const { admin, project, store, intake } = await setup(() => now);
    const ahead = NOW + MAX_CLOCK_DRIFT_MS + 60_000;
    const future = {
      v: 1,
      kind: "SomethingNewer",
      project: project.project,
      author: admin.memberId,
      hlc: formatHlc({ ms: ahead, counter: 0, member: admin.memberId }),
      body: { anything: true },
    };
    const sealed = await sealRaw(project, admin, admin.memberId, future);
    expect((await intake.receive([sealed]))[0]?.status).toBe("held");
    expect(await store.held()).toEqual([sealed.envelope.eventId]);
    now = ahead;
    expect((await intake.retryHeld())[0]?.status).toBe("applied");
  });

  it("holds an event whose clock is too far ahead, and applies it once the clock is plausible", async () => {
    let now = NOW;
    const { admin, project, projector, store, intake } = await setup(() => now);
    const ahead = NOW + MAX_CLOCK_DRIFT_MS + 60_000;
    const event = fact(project.project, admin.memberId, { scope: "project", ms: ahead });
    const sealed = await seal(project, admin, event);
    expect((await intake.receive([sealed]))[0]?.status).toBe("held");
    expect(await store.held()).toEqual([sealed.envelope.eventId]);
    expect(await projector.facts()).toHaveLength(0);
    expect((await intake.retryHeld())[0]?.status).toBe("held");
    now = ahead;
    expect((await intake.retryHeld())[0]?.status).toBe("applied");
    expect(await store.held()).toEqual([]);
    expect(await projector.facts()).toHaveLength(1);
  });

  it("deletes a key record only for a retraction that names the target's kind", async () => {
    const { admin, project, store, intake } = await setup();
    const event = (kind: string, body: unknown, counter: number) =>
      parseEvent({
        v: 1,
        kind,
        project: project.project,
        author: admin.memberId,
        hlc: formatHlc({ ms: NOW, counter, member: admin.memberId }),
        body,
      });
    const task = event("TaskCreated", { title: "Parser" }, 0);
    const sealedTask = await seal(project, admin, task);
    await intake.receive([sealedTask]);
    const id = sealedTask.envelope.eventId;
    const retraction = (targetKind: string, counter: number) =>
      event("Retracted", { target: id, targetKind, reason: "wrong" }, counter);
    await intake.receive([await seal(project, admin, retraction("FactAdded", 1))]);
    expect((await store.get(id))?.keyRecord).toBeDefined();
    await intake.receive([await seal(project, admin, retraction("TaskCreated", 2))]);
    expect((await store.get(id))?.keyRecord).toBeUndefined();
  });

  it("keeps a retracted event's envelope for sync but never opens it", async () => {
    const { admin, project, projector, store, intake } = await setup();
    const sealed = await seal(
      project,
      admin,
      fact(project.project, admin.memberId, { scope: "project" }),
    );
    await store.retract(sealed.envelope.eventId);
    expect((await intake.receive([sealed]))[0]).toMatchObject({
      status: "stored",
      reason: "retracted",
    });
    expect((await store.get(sealed.envelope.eventId))?.keyRecord).toBeUndefined();
    expect(await projector.facts()).toHaveLength(0);
  });
});

describe("membership rules for writes made off the relay", () => {
  it("counts an event only if its device was listed by a manifest of its epoch", async () => {
    const { admin, project, chain } = await setup();
    const late = await newMember();
    project.registry.addDevice(late.memberId, late.deviceId, 0);
    const authorize = membershipAuthorizer(project.registry, chain);
    expect(authorize(admin.memberId, admin.deviceId, 0)).toBe("device");
    // The registry allows it, but no manifest of epoch 0 lists the device.
    expect(project.registry.authorize(late.memberId, late.deviceId, 0)).toBe("device");
    expect(authorize(late.memberId, late.deviceId, 0)).toBe(false);
    await chain.append(
      await createNextManifest(
        project.genesis,
        {
          admins: [admin.deviceId],
          devices: [...project.genesis.devices, late.deviceId],
          invites: [],
        },
        admin.keys.sign,
      ),
    );
    expect(authorize(late.memberId, late.deviceId, 0)).toBe("device");
    expect(authorize(late.memberId, late.deviceId, 1)).toBe(false);
  });

  it("lets the lowest event ID win when two peers saw different MemberAdded for one invite", () => {
    expect(inviteWinner([ID_C, ID_A, ID_B])).toBe(ID_A);
    expect(inviteWinner([])).toBeUndefined();
    const ledger = new InviteLedger();
    expect(ledger.record("invite", ID_B).winner).toBe(ID_B);
    const after = ledger.record("invite", ID_A);
    expect(after).toEqual({ invite: "invite", winner: ID_A, losers: [ID_B] });
    expect(ledger.isWinner("invite", ID_B)).toBe(false);
  });

  it("ends with the same members when two peers take two spends of one invite in opposite orders", async () => {
    const admin = await newMember();
    const project = await newProject(admin);
    const created = await createInvite({
      site: "https://commons.example",
      project: project.project,
      epoch: 0,
      projectKey: project.keys.get(0) as Uint8Array,
      members: [],
      now: 0,
    });
    const next = await createNextManifest(
      project.genesis,
      {
        admins: project.genesis.admins,
        devices: project.genesis.devices,
        invites: [created.manifestEntry],
      },
      admin.keys.sign,
    );
    const { project: linked, secret } = await parseInviteLink(created.link);
    const { inviteKeys } = await openInviteBundle({
      bundle: created.bundle,
      secret,
      project: linked,
      now: 1,
    });
    const invite = await deviceIdOf(inviteKeys.publicKey);
    // Two joiners who both used the link before either spend reached the other.
    const spends: { event: Event; sealed: Awaited<ReturnType<typeof sealForSync>> }[] = [];
    for (const name of ["Bo", "Cy"]) {
      const joiner = await newMember();
      const event = parseEvent({
        v: 1,
        kind: "MemberAdded",
        project: project.project,
        author: joiner.memberId,
        hlc: formatHlc({ ms: NOW, counter: 0, member: joiner.memberId }),
        body: {
          member: joiner.memberId,
          name,
          device: await proveDeviceKeys(project.project, joiner.memberId, joiner.keys),
          invite,
        },
      });
      spends.push({
        event,
        sealed: await sealForSync(event, {
          project: project.project,
          epoch: 0,
          projectKey: project.keys.get(0) as Uint8Array,
          signer: inviteKeys,
        }),
      });
    }
    const [low, high] = [...spends].sort((a, b) =>
      a.sealed.envelope.eventId < b.sealed.envelope.eventId ? -1 : 1,
    ) as [(typeof spends)[number], (typeof spends)[number]];
    const peer = async () => {
      const registry = new DeviceRegistry();
      registry.addDevice(admin.memberId, admin.deviceId, 0);
      registry.addInvite(invite, 0);
      const chain = await ManifestChain.fromChain(project.project, [project.genesis, next]);
      const projector = await Projector.open(nodeMemoryStore(), {
        project: project.project,
        creator: admin.memberId,
      });
      const intake = new EventIntake({
        project: project.project,
        creator: admin.memberId,
        sink: projector,
        store: new MemorySyncStore(),
        projectKeyFor: (epoch) => project.keys.get(epoch),
        authorize: membershipAuthorizer(registry, chain),
        now: () => NOW,
      });
      // As MembershipLog does once it admits the first spend it sees.
      const take = async (spend: (typeof spends)[number]) => {
        const outcomes = await intake.receive([spend.sealed]);
        registry.spendInvite(invite);
        return outcomes.map((outcome) => outcome.status);
      };
      return { projector, take };
    };
    const first = await peer();
    expect(await first.take(high)).toEqual(["applied"]);
    expect(await first.take(low)).toEqual(["applied"]);
    const second = await peer();
    expect(await second.take(low)).toEqual(["applied"]);
    expect(await second.take(high)).toEqual(["stored"]);
    expect(await second.projector.dump()).toBe(await first.projector.dump());
    const named = (await first.projector.members()).filter((member) => member.name !== null);
    expect(named.map((member) => member.name)).toEqual([(low.event.body as { name: string }).name]);
  });

  it("grows the verified chain only forward, so a relay cannot roll a device back", async () => {
    const { admin, project, chain } = await setup();
    expect(await chain.append(project.genesis)).toBe(false);
    const next = await createNextManifest(
      project.genesis,
      { admins: [admin.deviceId], devices: [admin.deviceId], invites: [] },
      admin.keys.sign,
    );
    const fork = await createNextManifest(
      project.genesis,
      { admins: [admin.deviceId], devices: project.genesis.devices, invites: [] },
      admin.keys.sign,
    );
    expect(await chain.append(next)).toBe(true);
    await expect(chain.append(fork)).rejects.toThrow(/conflicts/);
    expect(chain.version).toBe(2);
    expect(chain.after(1)).toEqual([next]);
  });
});
