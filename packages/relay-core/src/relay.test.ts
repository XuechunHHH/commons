// The relay's checks (LLD-04): what it refuses, and why.

import {
  createInvite,
  createNextManifest,
  formatHlc,
  memberIdOf,
  openInviteBundle,
  parseEvent,
  parseInviteLink,
  type RelayManifest,
  type SealedEnvelope,
  type SpentInvite,
} from "@commons/core";
import {
  bucketHash,
  bucketOf,
  CLOSE_CODES,
  MAX_ENVELOPE_LENGTH,
  sealForSync,
  signHello,
} from "@commons/core/sync";
import { beforeEach, describe, expect, it } from "vitest";
import { RelayProject } from "./project.js";
import { MemoryProjectStorage } from "./storage.js";
import {
  factEvent,
  newDevice,
  newTeam,
  type RawClient,
  rawClient,
  sealFor,
  type TestTeam,
} from "./test-support.js";

let team: TestTeam;
let storage: MemoryProjectStorage;
let relay: RelayProject;

async function openRelay(limits = {}): Promise<RelayProject> {
  return RelayProject.open(team.project, storage, { limits });
}

/** A client that sent the first manifest and joined as `who`. */
async function joined(who = team.devices[0]): Promise<RawClient> {
  const client = await rawClient(relay);
  if (relay.manifestVersion === 0) {
    await client.send({ type: "manifest", signed: { ...team.genesis } });
  }
  await client.hello(who);
  expect(client.of("need")).toHaveLength(1);
  return client;
}

function put(client: RawClient, ...sealed: SealedEnvelope[]): Promise<void> {
  return client.send({
    type: "put",
    envelopes: sealed.map((item) => ({ ...item.envelope })),
    keyRecords: sealed.map((item) => ({ ...item.keyRecord })),
  });
}

function rejects(client: RawClient): string[] {
  return client.of("reject").map((message) => message.reason);
}

beforeEach(async () => {
  team = await newTeam();
  storage = new MemoryProjectStorage();
  relay = await openRelay();
});

describe("joining", () => {
  it("sends a challenge, then a need after a signed hello", async () => {
    const client = await rawClient(relay);
    expect(client.of("challenge")[0]?.manifestVersion).toBe(0);
    await client.send({ type: "manifest", signed: { ...team.genesis } });
    expect(relay.manifestVersion).toBe(1);
    await client.hello(team.devices[1]);
    expect(client.of("need")[0]).toEqual({ type: "need", buckets: [], via: "device" });
  });

  it("refuses a hello from a key outside the manifest", async () => {
    await joined();
    const client = await rawClient(relay);
    await client.hello(team.outsider);
    expect(rejects(client)).toEqual(["hello refused"]);
    expect(client.of("need")).toHaveLength(0);
  });

  it("refuses a hello whose signature is for another challenge", async () => {
    await joined();
    const first = await rawClient(relay);
    const second = await rawClient(relay);
    const nonce = first.of("challenge")[0]?.nonce as string;
    const signed = await signHello(team.project, nonce, team.devices[1].keys.sign);
    await second.send({
      type: "hello",
      project: team.project,
      manifestVersion: 1,
      buckets: {},
      ...signed,
    });
    expect(rejects(second)).toEqual(["hello refused"]);
  });

  it("refuses a hello for a project the relay has never seen", async () => {
    const client = await rawClient(relay);
    await client.hello(team.devices[0]);
    expect(rejects(client)).toEqual(["unknown project"]);
  });

  it("refuses everything but manifests and invites before hello", async () => {
    const client = await rawClient(relay);
    await client.send({ type: "manifest", signed: { ...team.genesis } });
    await put(client, await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "x")));
    expect(rejects(client)).toEqual(["not joined"]);
    expect(relay.eventCount).toBe(0);
  });

  it("uses a project slot only for a first manifest that verified and was stored", async () => {
    let created = 0;
    const cap = 1;
    relay = await RelayProject.open(team.project, storage, {
      reserveProject: () => {
        if (created >= cap) {
          return false;
        }
        created += 1;
        return true;
      },
    });
    const client = await rawClient(relay);
    const other = await newTeam();
    for (let i = 0; i < 5; i += 1) {
      await client.send({ type: "manifest", signed: { ...other.genesis, project: team.project } });
    }
    expect(created).toBe(0);
    await client.send({ type: "manifest", signed: { ...team.genesis } });
    expect(created).toBe(1);
    expect(relay.manifestVersion).toBe(1);
    // Past the cap, a new project is refused with its own reason.
    const full = await RelayProject.open(other.project, new MemoryProjectStorage(), {
      reserveProject: () => false,
    });
    const late = await rawClient(full);
    await late.send({ type: "manifest", signed: { ...other.genesis } });
    expect(rejects(late)).toEqual(["relay project limit reached"]);
  });

  it("refuses with a retry time once a relay-wide budget is spent, before queueing", async () => {
    let messages = 2;
    relay = await RelayProject.open(team.project, storage, {
      budget: {
        takeMessage: () => (messages-- > 0 ? true : 60_000),
        takeEnvelopes: () => true,
      },
    });
    const ana = await joined();
    await ana.send({ type: "want", eventIds: [] });
    expect(ana.of("reject").at(-1)).toEqual({
      type: "reject",
      eventId: null,
      reason: "relay busy",
      retryAfterMs: 60_000,
    });
    expect(ana.closed).toBeUndefined();
  });

  it("refuses messages beyond the queue bound instead of holding them", async () => {
    relay = await openRelay({ maxQueuedPerSession: 2 });
    const ana = await joined();
    const sends = [];
    for (let i = 0; i < 10; i += 1) {
      sends.push(ana.send({ type: "want", eventIds: [] }));
    }
    await Promise.all(sends);
    expect(rejects(ana).filter((r) => r === "rate limited").length).toBeGreaterThanOrEqual(8);
  });

  it("never lets silent connections lock members out past the hello timeout", async () => {
    let now = Date.now();
    relay = await RelayProject.open(team.project, storage, {
      limits: { maxUnjoinedPerProject: 4, maxConnectionsPerProject: 3 },
      now: () => now,
    });
    await joined();
    // Past the places, a new connection is refused, and none is closed for it.
    const silent: RawClient[] = [];
    for (let i = 0; i < 4; i += 1) {
      silent.push(await rawClient(relay));
    }
    await expect(rawClient(relay)).rejects.toThrow("refused");
    expect(silent.filter((c) => c.closed === undefined)).toHaveLength(4);
    // Once the silent ones time out, members join again.
    now += relay.limits.helloTimeoutMs;
    const bo = await rawClient(relay);
    expect(silent.filter((c) => c.closed === undefined)).toHaveLength(0);
    await bo.hello(team.devices[1]);
    expect(bo.of("need")).toHaveLength(1);
    const cy = await rawClient(relay);
    await cy.hello(team.devices[2]);
    expect(cy.of("need")).toHaveLength(1);
    // The joined limit is checked at hello: a fourth member device is refused.
    const extra = await rawClient(relay);
    await extra.hello(team.devices[0]);
    expect(rejects(extra)).toEqual(["too many connections"]);
  });

  it("closes a restored silent connection that is past the hello timeout", async () => {
    const now = Date.now();
    const closed: number[] = [];
    const restored = relay.restore(
      { send: () => undefined, close: (code) => closed.push(code) },
      { nonce: "n" },
      now - relay.limits.helloTimeoutMs,
    );
    expect(restored).toBeUndefined();
    expect(closed).toEqual([CLOSE_CODES.helloTimeout]);
  });

  it("refuses a first manifest whose project ID is not its own hash", async () => {
    const other = await newTeam();
    const client = await rawClient(relay);
    await client.send({ type: "manifest", signed: { ...other.genesis, project: team.project } });
    expect(rejects(client)).toEqual(["manifest refused"]);
    expect(relay.manifestVersion).toBe(0);
  });
});

describe("envelope checks", () => {
  it("accepts a signed envelope, acknowledges it, and forwards it to the other devices", async () => {
    const ana = await joined(team.devices[0]);
    const bo = await joined(team.devices[1]);
    const sealed = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "hi"));
    await put(ana, sealed);
    expect(ana.of("ack")).toEqual([{ type: "ack", eventIds: [sealed.envelope.eventId] }]);
    const forwarded = bo.of("put");
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.envelopes[0]).toEqual(sealed.envelope);
    expect(forwarded[0]?.keyRecords[0]).toEqual(sealed.keyRecord);
    expect(ana.of("put")).toHaveLength(0);
  });

  it("refuses an unsigned envelope", async () => {
    const ana = await joined();
    const sealed = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "x"));
    const unsigned = { ...sealed.envelope, sig: "A".repeat(86) };
    await ana.send({ type: "put", envelopes: [unsigned], keyRecords: [] });
    expect(rejects(ana)).toEqual(["signature does not verify"]);
    const { sig: _sig, ...noSig } = sealed.envelope;
    await ana.send({ type: "put", envelopes: [noSig], keyRecords: [] });
    expect(rejects(ana)).toEqual(["signature does not verify", "malformed"]);
    expect(relay.eventCount).toBe(0);
  });

  it("refuses an envelope signed by a key outside the manifest", async () => {
    const ana = await joined();
    const event = factEvent(team, team.outsider, "not a member");
    await put(ana, await sealFor(team, team.outsider, event));
    expect(rejects(ana)).toEqual(["signer is not in the manifest"]);
    expect(relay.eventCount).toBe(0);
  });

  it("refuses an envelope larger than 64 KB", async () => {
    const ana = await joined();
    const event = factEvent(team, team.devices[0], "x".repeat(9_000));
    const sealed = await sealFor(team, team.devices[0], event);
    const big = { ...sealed.envelope, padding: "p".repeat(MAX_ENVELOPE_LENGTH) };
    await ana.send({ type: "put", envelopes: [big], keyRecords: [] });
    expect(rejects(ana)).toEqual(["envelope too large"]);
  });

  it("acknowledges the same envelope twice but refuses another envelope with a stored event ID", async () => {
    const ana = await joined();
    const event = factEvent(team, team.devices[0], "once");
    const first = await sealFor(team, team.devices[0], event);
    await put(ana, first);
    await put(ana, first);
    expect(ana.of("ack")).toHaveLength(2);
    const second = await sealFor(team, team.devices[0], event);
    await put(ana, second);
    expect(rejects(ana)).toEqual(["event already stored"]);
    expect(relay.eventCount).toBe(1);
  });

  it("never acknowledges an envelope without a valid key record", async () => {
    const ana = await joined();
    const bo = await joined(team.devices[1]);
    const event = factEvent(team, team.devices[0], "mine");
    const sealed = await sealFor(team, team.devices[0], event);
    const forged = await sealFor(team, team.devices[1], event);
    // A record by another device, a record with a broken signature, and none at all.
    const broken = { ...sealed.keyRecord, sig: "A".repeat(86) };
    for (const keyRecords of [[{ ...forged.keyRecord }], [broken], []]) {
      await ana.send({ type: "put", envelopes: [{ ...sealed.envelope }], keyRecords });
    }
    expect(rejects(ana)).toEqual([
      "key record refused",
      "key record refused",
      "key record refused",
    ]);
    expect(ana.of("ack")).toHaveLength(0);
    expect(bo.of("put")).toHaveLength(0);
    expect(relay.eventCount).toBe(0);
    await put(ana, sealed);
    expect(ana.of("ack")).toHaveLength(1);
    expect(bo.of("put")[0]?.keyRecords).toEqual([sealed.keyRecord]);
  });

  it("refuses envelopes once the project's storage is full", async () => {
    relay = await openRelay({ maxProjectBytes: 3_000 });
    const ana = await joined();
    for (let i = 0; i < 3; i += 1) {
      await put(
        ana,
        await sealFor(team, team.devices[0], factEvent(team, team.devices[0], `f${i}`)),
      );
    }
    expect(rejects(ana)).toContain("project storage full");
  });

  it("rate-limits a flood, then closes the connection", async () => {
    relay = await openRelay({ connectionBurst: 10, connectionPerSecond: 1, maxStrikes: 5 });
    const ana = await joined();
    for (let i = 0; i < 40 && ana.closed === undefined; i += 1) {
      await ana.send({ type: "want", eventIds: [] });
    }
    expect(rejects(ana)).toContain("rate limited");
    expect(ana.closed?.code).toBe(CLOSE_CODES.policy);
  });

  it("rate-limits envelopes per project across connections", async () => {
    relay = await openRelay({ projectBurst: 3, projectPerSecond: 0.001 });
    const ana = await joined();
    const bo = await joined(team.devices[1]);
    const batch = [];
    for (let i = 0; i < 3; i += 1) {
      batch.push(await sealFor(team, team.devices[0], factEvent(team, team.devices[0], `a${i}`)));
    }
    await put(ana, ...batch);
    await put(bo, await sealFor(team, team.devices[1], factEvent(team, team.devices[1], "b")));
    expect(ana.of("ack")[0]?.eventIds).toHaveLength(3);
    // Shared traffic is not bo's fault: "relay busy" with a time to try again.
    expect(rejects(bo)).toEqual(["relay busy"]);
    expect(bo.of("reject")[0]?.retryAfterMs).toBeGreaterThan(0);
    expect(bo.closed).toBeUndefined();
  });

  it("refuses a malformed message", async () => {
    const ana = await joined();
    await ana.send("not json");
    await ana.send(JSON.stringify({ type: "put", envelopes: "nope", keyRecords: [] }));
    await ana.send(JSON.stringify({ type: "list-projects" }));
    expect(rejects(ana)).toEqual(["malformed", "malformed", "malformed"]);
  });
});

describe("catching up", () => {
  it("names the buckets that differ and lists their event IDs", async () => {
    const ana = await joined();
    const sealed = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "a"));
    await put(ana, sealed);
    const bo = await rawClient(relay);
    const bucket = bucketOf(sealed.envelope.author, sealed.envelope.eventId);
    await bo.hello(team.devices[1]);
    expect(bo.of("need")[0]?.buckets).toEqual([bucket]);
    expect(bo.of("ids")[0]).toEqual({ type: "ids", bucket, eventIds: [sealed.envelope.eventId] });
    await bo.send({ type: "want", eventIds: [sealed.envelope.eventId] });
    expect(bo.of("put")[0]?.envelopes[0]).toEqual(sealed.envelope);

    // A device already in sync costs one hash per bucket and gets an empty need.
    const cy = await rawClient(relay);
    await cy.hello(team.devices[2], { [bucket]: await bucketHash([sealed.envelope.eventId]) });
    expect(cy.of("need")[0]?.buckets).toEqual([]);
    expect(cy.of("ids")).toHaveLength(0);
  });

  it("asks for the event IDs it lacks", async () => {
    const ana = await joined();
    await ana.send({
      type: "ids",
      bucket: `${team.devices[0].member}.a`,
      eventIds: ["a".repeat(64)],
    });
    expect(ana.of("want")[0]).toEqual({ type: "want", eventIds: ["a".repeat(64)] });
  });
});

describe("manifests", () => {
  async function nextWithout(removed: string): Promise<RelayManifest> {
    return createNextManifest(
      team.genesis,
      {
        admins: [team.devices[0].device],
        devices: team.devices.map((d) => d.device).filter((d) => d !== removed),
        invites: [],
      },
      team.devices[0].keys.sign,
    );
  }

  it("closes the connection of a device the next manifest removes, and refuses its envelopes", async () => {
    const ana = await joined();
    const cy = await joined(team.devices[2]);
    const next = await nextWithout(team.devices[2].device);
    await ana.send({ type: "manifest", signed: { ...next } });
    expect(relay.manifestVersion).toBe(2);
    expect(cy.closed?.code).toBe(CLOSE_CODES.removed);
    const event = factEvent(team, team.devices[2], "after removal");
    await put(ana, await sealFor(team, team.devices[2], event));
    expect(rejects(ana)).toEqual(["signer is not in the manifest"]);
  });

  it("counts manifests toward the project's storage", async () => {
    relay = await openRelay({ maxProjectBytes: JSON.stringify(team.genesis).length + 10 });
    const ana = await joined();
    await ana.send({
      type: "manifest",
      signed: { ...(await nextWithout(team.devices[2].device)) },
    });
    expect(rejects(ana)).toEqual(["project storage full"]);
    expect(relay.manifestVersion).toBe(1);
  });

  it("refuses a manifest signed by a non-admin, and asks for the gap when one is skipped", async () => {
    const ana = await joined();
    const forged = await createNextManifest(
      team.genesis,
      { admins: [team.devices[1].device], devices: [team.devices[1].device], invites: [] },
      team.devices[1].keys.sign,
    );
    await ana.send({ type: "manifest", signed: { ...forged } });
    expect(rejects(ana)).toEqual(["manifest refused"]);
    const second = await nextWithout(team.devices[2].device);
    const third = await createNextManifest(
      second,
      { admins: [team.devices[0].device], devices: [team.devices[0].device], invites: [] },
      team.devices[0].keys.sign,
    );
    await ana.send({ type: "manifest", signed: { ...third } });
    expect(ana.of("reject").at(-1)).toEqual({
      type: "reject",
      eventId: null,
      reason: "manifest gap",
      manifestVersion: 1,
    });
  });

  it("resumes from storage and refuses to open a tampered chain", async () => {
    const ana = await joined();
    await ana.send({
      type: "manifest",
      signed: { ...(await nextWithout(team.devices[2].device)) },
    });
    const resumed = await RelayProject.open(team.project, storage);
    expect(resumed.manifestVersion).toBe(2);
    const snapshot = await storage.load();
    const tampered = new MemoryProjectStorage();
    await tampered.appendManifest(1, snapshot.manifests[0] as RelayManifest);
    const forged = { ...(snapshot.manifests[1] as RelayManifest), devices: [team.outsider.device] };
    await tampered.appendManifest(2, forged as RelayManifest);
    await expect(RelayProject.open(team.project, tampered)).rejects.toThrow();
  });
});

describe("invites", () => {
  it("lets an invite key sign one MemberAdded, spends it durably first, and deletes its bundle", async () => {
    const ana = await joined();
    const now = Date.now();
    const invite = await createInvite({
      site: "https://commons.example",
      project: team.project,
      epoch: 0,
      projectKey: team.projectKey,
      members: [],
      now,
    });
    const next = await createNextManifest(
      team.genesis,
      {
        admins: [team.devices[0].device],
        devices: team.devices.map((d) => d.device),
        invites: [invite.manifestEntry],
      },
      team.devices[0].keys.sign,
    );
    await ana.send({ type: "manifest", signed: { ...next } });
    await ana.send({ type: "invite.put", bundle: { ...invite.bundle } });
    expect(ana.of("invite")).toHaveLength(1);

    // The joiner fetches the bundle before it can say hello.
    const joiner = await rawClient(relay);
    await joiner.send({ type: "invite.get", id: invite.bundle.id });
    const fetched = joiner.of("invite")[0]?.bundle;
    const link = await parseInviteLink(invite.link);
    const contents = await openInviteBundle({ bundle: fetched, ...link, now });
    const inviteDevice = {
      name: "invite",
      keys: { sign: contents.inviteKeys, box: team.devices[0].keys.box },
      member: "",
      device: invite.manifestEntry.key,
    };
    await joiner.hello(inviteDevice);
    expect(joiner.of("need")[0]?.via).toBe("invite");

    // Record the order of the durable writes.
    const order: string[] = [];
    const writeSpent = storage.writeSpentInvites.bind(storage);
    const putEnvelope = storage.putEnvelope.bind(storage);
    storage.writeSpentInvites = async (spent: readonly SpentInvite[]) => {
      order.push("spent");
      return writeSpent(spent);
    };
    storage.putEnvelope = async (item, length) => {
      order.push("envelope");
      return putEnvelope(item, length);
    };

    const joinerDevice = await newDevice("dee");
    const memberAdded = (name: string) =>
      parseEvent({
        v: 1,
        kind: "MemberAdded",
        project: team.project,
        author: joinerDevice.member,
        hlc: formatHlc({ ms: now, counter: name.length, member: joinerDevice.member }),
        body: { member: joinerDevice.member, name },
      });
    const sealInvite = (name: string) =>
      sealForSync(memberAdded(name), {
        project: team.project,
        epoch: 0,
        projectKey: team.projectKey,
        signer: contents.inviteKeys,
      });
    await put(joiner, await sealInvite("Dee"));
    expect(joiner.of("ack")).toHaveLength(1);
    expect(order).toEqual(["spent", "envelope"]);
    expect(await storage.getBundle(invite.bundle.id)).toBeUndefined();
    expect((await storage.load()).spentInvites.map((s) => s.key)).toEqual([
      invite.manifestEntry.key,
    ]);

    await put(joiner, await sealInvite("Dee again"));
    expect(rejects(joiner)).toEqual(["invite already used"]);

    // A fresh fetch of the bundle now finds nothing.
    await joiner.send({ type: "invite.get", id: invite.bundle.id });
    expect(joiner.of("invite").at(-1)?.bundle).toBeNull();

    // The spent invite stays spent after a restart.
    const resumed = await RelayProject.open(team.project, storage);
    const again = await rawClient(resumed);
    await again.hello(inviteDevice);
    expect(rejects(again)).toEqual(["hello refused"]);
    expect(await memberIdOf(contents.inviteKeys.publicKey)).not.toBe(joinerDevice.member);
  });

  it("refuses a bundle no open invite names", async () => {
    const ana = await joined();
    await ana.send({
      type: "invite.put",
      bundle: { v: 1, id: "B".repeat(43), nonce: "n", ciphertext: "c" },
    });
    expect(rejects(ana)).toEqual(["bundle refused"]);
  });
});

describe("retraction and expiry", () => {
  it("deletes a key record on retract and refuses it when it comes back", async () => {
    const ana = await joined();
    const sealed = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "secret"));
    await put(ana, sealed);
    await ana.send({ type: "retract", eventIds: [sealed.envelope.eventId] });
    const stored = await storage.getEnvelope(sealed.envelope.eventId);
    expect(await storage.getKeyRecord(stored?.hash as string)).toBeUndefined();
    await put(ana, sealed);
    expect(await storage.getKeyRecord(stored?.hash as string)).toBeUndefined();
    const bo = await joined(team.devices[1]);
    await bo.send({ type: "want", eventIds: [sealed.envelope.eventId] });
    expect(bo.of("put")[0]?.keyRecords).toEqual([]);
  });

  it("retracts only stored envelopes the session's own device signed, and answers with retracted", async () => {
    const ana = await joined();
    const bo = await joined(team.devices[1]);
    const anas = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "a"));
    await put(ana, anas);
    const unknown = "e".repeat(64);
    await bo.send({ type: "retract", eventIds: [anas.envelope.eventId, unknown] });
    expect(bo.of("retracted")).toEqual([{ type: "retracted", eventIds: [] }]);
    expect(await storage.isRetracted(anas.envelope.eventId)).toBe(false);
    expect(await storage.isRetracted(unknown)).toBe(false);
    await ana.send({ type: "retract", eventIds: [anas.envelope.eventId, unknown] });
    expect(ana.of("retracted")).toEqual([{ type: "retracted", eventIds: [anas.envelope.eventId] }]);
    expect(await storage.isRetracted(unknown)).toBe(false);
  });

  it("expires a project idle for 30 days", async () => {
    let now = Date.now();
    relay = await RelayProject.open(team.project, storage, { now: () => now });
    const ana = await joined();
    await put(ana, await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "a")));
    expect(relay.isExpired(now + relay.limits.idleExpiryMs - 1)).toBe(false);
    now += relay.limits.idleExpiryMs;
    expect(relay.isExpired(now)).toBe(true);
    await relay.expire();
    expect(ana.closed?.code).toBe(CLOSE_CODES.expired);
    expect((await storage.load()).manifests).toEqual([]);
  });
});
