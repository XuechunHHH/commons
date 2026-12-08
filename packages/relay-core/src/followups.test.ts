// Relay behavior from the LLD-04 review follow-ups: catch-up of a device
// behind on manifests, the hello timeout, what an invite session may not
// do, strikes on the project rate limit, the cost of want, and deleting
// expired invites' bundles.

import {
  createInvite,
  createNextManifest,
  envelopeHash,
  eventId,
  eventIdText,
  openInviteBundle,
  parseInviteLink,
  type RelayManifest,
  type SealedEnvelope,
  sealEnvelope,
} from "@commons/core";
import {
  CLOSE_CODES,
  type ClientMessage,
  encodeMessage,
  MAX_HELLO_LENGTH,
  parseRelayMessage,
  REJECT_MESSAGES,
  REJECT_REASONS,
  type RelayMessage,
} from "@commons/core/sync";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LIMITS } from "./limits.js";
import { RelayProject, UNJOINED_QUEUED_LENGTH } from "./project.js";
import { MemoryProjectStorage } from "./storage.js";
import {
  factEvent,
  failSecondUploadWrite,
  newDevice,
  newTeam,
  type RawClient,
  rawClient,
  sealFor,
  type TestDevice,
  type TestTeam,
} from "./test-support.js";

let team: TestTeam;
let storage: MemoryProjectStorage;

beforeEach(async () => {
  team = await newTeam();
  storage = new MemoryProjectStorage();
});

async function joined(relay: RelayProject, who: TestDevice = team.devices[0]): Promise<RawClient> {
  const client = await rawClient(relay);
  if (relay.manifestVersion === 0) {
    await client.send({ type: "manifest", signed: { ...team.genesis } });
  }
  await client.hello(who);
  expect(client.of("need")).toHaveLength(1);
  return client;
}

/** A message of exactly `length` characters that the relay queues, then refuses as malformed. */
function filler(length: number): string {
  const head = '{"type":"want","eventIds":[],"pad":"';
  return `${head}${"x".repeat(length - head.length - 2)}"}`;
}

/** Holds the project's queue: the first read of each listed event waits until released. */
function holding(inner: MemoryProjectStorage) {
  const held: (() => void)[] = [];
  const holdOnce = new Set<string>();
  const slow = new Proxy(inner, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") {
        return value;
      }
      if (key !== "getEnvelope") {
        return value.bind(target);
      }
      return async (...args: unknown[]) => {
        if (holdOnce.delete(args[0] as string)) {
          await new Promise<void>((resolve) => held.push(resolve));
        }
        return value.apply(target, args);
      };
    },
  });
  return { slow, held, holdOnce };
}

/** Connects without the raw client's checks: what a connection the relay may refuse receives. */
async function refusedConnection(relay: RelayProject) {
  const received: RelayMessage[] = [];
  const result = { received, closed: undefined as { code: number; reason: string } | undefined };
  await relay.connect({
    send: (text) => received.push(parseRelayMessage(text)),
    close: (code, reason) => {
      result.closed = { code, reason };
    },
  });
  return result;
}

function rejects(client: RawClient): string[] {
  return client.of("reject").map((message) => message.reason);
}

async function next(previous: RelayManifest, invites: RelayManifest["invites"] = []) {
  return createNextManifest(
    previous,
    { admins: [team.devices[0].device], devices: team.devices.map((d) => d.device), invites },
    team.devices[0].keys.sign,
  );
}

describe("relay follow-ups", () => {
  it("sends a device that is behind every manifest after its version, from memory", async () => {
    const relay = await RelayProject.open(team.project, storage);
    const ana = await joined(relay);
    const second = await next(team.genesis);
    await ana.send({ type: "manifest", signed: { ...second } });
    let loads = 0;
    const load = storage.load.bind(storage);
    storage.load = async () => {
      loads += 1;
      return load();
    };
    const bo = await rawClient(relay);
    await bo.hello(team.devices[1], {}, 1);
    expect(bo.of("manifest").map((m) => m.signed)).toEqual([second]);
    expect(loads).toBe(0);
  });

  it("closes a connection that sent no hello", async () => {
    const relay = await RelayProject.open(team.project, storage);
    const silent = await rawClient(relay);
    relay.closeUnjoined(silent.session);
    expect(silent.closed?.code).toBe(CLOSE_CODES.helloTimeout);
    expect(relay.connections).toBe(0);
  });

  it("lets an invite session do nothing but its own MemberAdded", async () => {
    const relay = await RelayProject.open(team.project, storage);
    const ana = await joined(relay);
    const invite = await createInvite({
      site: "https://commons.example",
      project: team.project,
      epoch: 0,
      projectKey: team.projectKey,
      members: [],
      now: Date.now(),
    });
    await ana.send({
      type: "manifest",
      signed: { ...(await next(team.genesis, [invite.manifestEntry])) },
    });
    const inviteDevice = { ...(await newDevice("invite")), device: invite.manifestEntry.key };
    const joiner = await rawClient(relay);
    // The hello is signed by the invite's key, which only the bundle holds; use the
    // relay's view of it: a session whose state says "invite".
    joiner.session.state = {
      nonce: joiner.session.state.nonce,
      device: inviteDevice.device,
      via: "invite",
    };
    await joiner.send({ type: "retract", eventIds: ["a".repeat(64)] });
    await joiner.send({ type: "invite.put", bundle: { ...invite.bundle } });
    const foreign = await sealFor(
      team,
      team.devices[1],
      factEvent(team, team.devices[1], "not mine"),
    );
    await joiner.send({
      type: "put",
      envelopes: [{ ...foreign.envelope }],
      keyRecords: [{ ...foreign.keyRecord }],
    });
    expect(rejects(joiner)).toEqual([
      "invite key may not do this",
      "invite key may not do this",
      "invite key may not do this",
    ]);
  });

  it("answers a shared project rate limit with relay busy, and never closes the connection for it", async () => {
    const relay = await RelayProject.open(team.project, storage, {
      limits: { projectBurst: 1, projectPerSecond: 0.001, maxStrikes: 3 },
    });
    const ana = await joined(relay);
    for (let i = 0; i < 6; i += 1) {
      const sealed = await sealFor(
        team,
        team.devices[0],
        factEvent(team, team.devices[0], `f${i}`),
      );
      await ana.send({
        type: "put",
        envelopes: [{ ...sealed.envelope }],
        keyRecords: [{ ...sealed.keyRecord }],
      });
    }
    expect(ana.closed).toBeUndefined();
    const busy = ana.of("reject").filter((r) => r.reason === "relay busy");
    expect(busy).toHaveLength(5);
    expect(busy.every((r) => (r.retryAfterMs ?? 0) > 0)).toBe(true);
  });

  it("charges want per envelope, beyond what the device's catch-up was granted", async () => {
    const relay = await RelayProject.open(team.project, storage, {
      limits: { servedBurst: 2, servedPerSecond: 0.001 },
    });
    const ana = await joined(relay);
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const sealed = await sealFor(
        team,
        team.devices[0],
        factEvent(team, team.devices[0], `w${i}`),
      );
      ids.push(sealed.envelope.eventId);
      await ana.send({
        type: "put",
        envelopes: [{ ...sealed.envelope }],
        keyRecords: [{ ...sealed.keyRecord }],
      });
    }
    // A device that joins now is granted the 4 envelopes of its catch-up, once.
    const bo = await joined(relay, team.devices[1]);
    await bo.send({ type: "want", eventIds: ids });
    expect(bo.of("put").flatMap((p) => p.envelopes)).toHaveLength(4);
    // Then the burst of 2 is left: two more, and the next want is refused whole.
    await bo.send({ type: "want", eventIds: ids.slice(0, 2) });
    expect(bo.of("put").flatMap((p) => p.envelopes)).toHaveLength(6);
    await bo.send({ type: "want", eventIds: ids.slice(0, 1) });
    expect(rejects(bo)).toEqual(["rate limited"]);
  });

  it("deletes an expired invite's bundle at the next hourly activity, with no new manifest", async () => {
    let now = Date.now();
    const relay = await RelayProject.open(team.project, storage, { now: () => now });
    const ana = await joined(relay);
    const invite = await createInvite({
      site: "https://commons.example",
      project: team.project,
      epoch: 0,
      projectKey: team.projectKey,
      members: [],
      now,
      ttlMs: 60_000,
    });
    await ana.send({
      type: "manifest",
      signed: { ...(await next(team.genesis, [invite.manifestEntry])) },
    });
    await ana.send({ type: "invite.put", bundle: { ...invite.bundle } });
    expect(await storage.getBundle(invite.bundle.id)).toBeDefined();
    now += relay.limits.touchEveryMs;
    await ana.send({ type: "want", eventIds: [] });
    expect(await storage.getBundle(invite.bundle.id)).toBeUndefined();
  });

  it("asks to wake when the next open invite expires, and otherwise at the idle expiry", async () => {
    const now = Date.now();
    const wakes: number[] = [];
    const store = Object.assign(storage, {
      scheduleWake: async (at: number) => {
        wakes.push(at);
      },
    });
    const relay = await RelayProject.open(team.project, store, { now: () => now });
    const ana = await joined(relay);
    expect(relay.nextWakeAt(now)).toBe(now + relay.limits.idleExpiryMs);
    const invite = await createInvite({
      site: "https://commons.example",
      project: team.project,
      epoch: 0,
      projectKey: team.projectKey,
      members: [],
      now,
      ttlMs: 60_000,
    });
    await ana.send({
      type: "manifest",
      signed: { ...(await next(team.genesis, [invite.manifestEntry])) },
    });
    expect(relay.nextWakeAt(now)).toBe(invite.manifestEntry.expiresAt);
    expect(wakes.at(-1)).toBe(invite.manifestEntry.expiresAt);
  });

  it("refuses a new author past the author cap, and still takes known authors", async () => {
    const relay = await RelayProject.open(team.project, storage, {
      limits: { maxAuthorsPerProject: 1 },
    });
    const ana = await joined(relay);
    const first = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "a"));
    await ana.send({
      type: "put",
      envelopes: [{ ...first.envelope }],
      keyRecords: [{ ...first.keyRecord }],
    });
    const bo = await joined(relay, team.devices[1]);
    const second = await sealFor(team, team.devices[1], factEvent(team, team.devices[1], "b"));
    await bo.send({
      type: "put",
      envelopes: [{ ...second.envelope }],
      keyRecords: [{ ...second.keyRecord }],
    });
    expect(rejects(bo)).toEqual(["project storage full"]);
    const again = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "a2"));
    await ana.send({
      type: "put",
      envelopes: [{ ...again.envelope }],
      keyRecords: [{ ...again.keyRecord }],
    });
    expect(ana.of("ack")).toHaveLength(2);
  });

  it("takes a hello as large as the protocol allows, but keeps each silent connection to one hello's worth of a small share", async () => {
    const relay = await RelayProject.open(team.project, storage);
    await joined(relay);
    // A hello of a project at the author cap: 4,096 buckets, about 385,000 characters.
    const buckets: Record<string, string> = {};
    const hash = "h".repeat(43);
    for (let a = 0; a < 256; a += 1) {
      const author = `m${a.toString().padStart(42, "0")}`;
      for (const digit of "0123456789abcdef") {
        buckets[`${author}.${digit}`] = hash;
      }
    }
    const big = await rawClient(relay);
    await big.hello(team.devices[1], buckets);
    expect(big.of("need")).toHaveLength(1);
    // The largest honest hello fits in one connection's part.
    expect(
      encodeMessage({
        type: "hello",
        project: team.project,
        device: "d".repeat(43),
        manifestVersion: 1,
        buckets,
        sig: "s".repeat(86),
      }).length,
    ).toBeLessThan(MAX_HELLO_LENGTH);
    // As many connections as the share holds full parts each queue one, and none waits.
    const floods = [];
    for (let i = 0; i < UNJOINED_QUEUED_LENGTH / MAX_HELLO_LENGTH; i += 1) {
      floods.push(await rawClient(relay));
    }
    await Promise.all(floods.map((client) => client.send(filler(MAX_HELLO_LENGTH))));
    expect(floods.flatMap((client) => rejects(client))).not.toContain("relay busy");
    expect(floods.flatMap((client) => rejects(client))).not.toContain("not joined");
    // One connection may not hold more than one hello's worth.
    const greedy = await rawClient(relay);
    await Promise.all([greedy.send(filler(MAX_HELLO_LENGTH)), greedy.send(filler(1_000))]);
    expect(rejects(greedy)).toContain("not joined");
  });

  it("refuses a new connection while the places before hello are full, and closes none of them", async () => {
    const relay = await RelayProject.open(team.project, storage);
    await joined(relay);
    const bo = await rawClient(relay);
    const silent = [];
    for (let i = 1; i < DEFAULT_LIMITS.maxUnjoinedPerProject; i += 1) {
      silent.push(await rawClient(relay));
    }
    const refused = await refusedConnection(relay);
    expect(refused.received).toEqual([
      expect.objectContaining({ type: "reject", reason: "relay busy", retryAfterMs: 1_000 }),
    ]);
    expect(refused.closed?.code).toBe(CLOSE_CODES.tryAgainLater);
    expect([bo, ...silent].filter((client) => client.closed !== undefined)).toEqual([]);
    // The device that already had its challenge still joins.
    await bo.hello(team.devices[1]);
    expect(bo.of("need")).toHaveLength(1);
    expect((await refusedConnection(relay)).received).toEqual([
      expect.objectContaining({ type: "challenge" }),
    ]);
  });

  it("refuses a new connection while the share before hello has no room for one more hello", async () => {
    const { slow, held, holdOnce } = holding(storage);
    const relay = await RelayProject.open(team.project, slow);
    const ana = await joined(relay);
    const sealed = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "a"));
    holdOnce.add(sealed.envelope.eventId);
    void ana.send({
      type: "put",
      envelopes: [{ ...sealed.envelope }],
      keyRecords: [{ ...sealed.keyRecord }],
    });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const queued: RawClient[] = [];
    for (let i = 0; i < UNJOINED_QUEUED_LENGTH / MAX_HELLO_LENGTH; i += 1) {
      const client = await rawClient(relay);
      void client.send(filler(MAX_HELLO_LENGTH));
      queued.push(client);
    }
    // Places remain, but the share is full.
    expect(queued.length).toBeLessThan(DEFAULT_LIMITS.maxUnjoinedPerProject);
    expect((await refusedConnection(relay)).received).toEqual([
      expect.objectContaining({ type: "reject", reason: "relay busy" }),
    ]);
    held.shift()?.();
    await vi.waitFor(() =>
      expect(queued.every((client) => client.session.queued === 0)).toBe(true),
    );
    expect((await refusedConnection(relay)).received).toEqual([
      expect.objectContaining({ type: "challenge" }),
    ]);
  });

  it("refuses limits whose queue cannot hold the share before hello", async () => {
    await expect(
      RelayProject.open(team.project, storage, { limits: { maxQueuedLength: 1_000 } }),
    ).rejects.toThrow(RangeError);
  });

  it("strikes a connection that keeps sending into a full share before its hello", async () => {
    const { slow, held, holdOnce } = holding(storage);
    const relay = await RelayProject.open(team.project, slow);
    const ana = await joined(relay);
    const [first, second] = [
      await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "first")),
      await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "second")),
    ];
    const put = (sealed: SealedEnvelope) => {
      holdOnce.add(sealed.envelope.eventId);
      void ana.send({
        type: "put",
        envelopes: [{ ...sealed.envelope }],
        keyRecords: [{ ...sealed.keyRecord }],
      });
    };
    put(first);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    // A connection queues its hello and, behind another put, a full part.
    // Once its hello is handled, that part still waits in the share, but the
    // connection no longer counts toward the connections without a hello.
    const early = await rawClient(relay);
    void early.hello(team.devices[1]);
    await vi.waitFor(() => expect(early.session.queued).toBe(1));
    put(second);
    // Newer connections arrive while the share still has room for each.
    const late = [];
    for (let i = 0; i < UNJOINED_QUEUED_LENGTH / MAX_HELLO_LENGTH; i += 1) {
      late.push(await rawClient(relay));
    }
    void early.send(filler(MAX_HELLO_LENGTH - early.session.queuedLength));
    held.shift()?.();
    await vi.waitFor(() => expect(early.session.joined).toBe(true));
    await vi.waitFor(() => expect(held).toHaveLength(1));
    // So the share fills before the last of them gets its part.
    for (const client of late) {
      void client.send(filler(MAX_HELLO_LENGTH));
    }
    const last = late[late.length - 1] as RawClient;
    expect(rejects(last)).toEqual(["relay busy"]);
    expect(last.session.strikes).toBe(0);
    void last.send(filler(MAX_HELLO_LENGTH));
    expect(rejects(last)).toEqual(["relay busy", "relay busy"]);
    expect(last.session.strikes).toBe(1);
    expect(late.slice(0, -1).map((client) => client.session.strikes)).toEqual([0, 0, 0]);
    held.shift()?.();
  });

  it("refuses an invite envelope that claims a listed device's ID, without spending the invite", async () => {
    const relay = await RelayProject.open(team.project, storage);
    const ana = await joined(relay);
    const now = Date.now();
    const invite = await createInvite({
      site: "https://commons.example",
      project: team.project,
      epoch: 0,
      projectKey: team.projectKey,
      members: [],
      now,
    });
    await ana.send({
      type: "manifest",
      signed: { ...(await next(team.genesis, [invite.manifestEntry])) },
    });
    const contents = await openInviteBundle({
      bundle: invite.bundle,
      ...(await parseInviteLink(invite.link)),
      now,
    });
    const holder = {
      ...team.devices[0],
      keys: { ...team.devices[0].keys, sign: contents.inviteKeys },
    };
    const joiner = await rawClient(relay);
    await joiner.hello({ ...holder, device: invite.manifestEntry.key });
    // The holder names cy's member ID as the new member's.
    const claim = factEvent(team, team.devices[2], "i am cy");
    const sealed = await sealEnvelope({
      eventBytes: new TextEncoder().encode(eventIdText(claim)),
      eventId: await eventId(claim),
      project: team.project,
      epoch: 0,
      author: team.devices[2].member,
      signer: contents.inviteKeys,
      projectKey: team.projectKey,
    });
    await joiner.send({
      type: "put",
      envelopes: [{ ...sealed.envelope }],
      keyRecords: [{ ...sealed.keyRecord }],
    });
    expect(rejects(joiner)).toEqual(["invite key may not do this"]);
    expect((await storage.load()).spentInvites).toEqual([]);
  });

  it("sends a removed key manifests only up to the one that dropped it", async () => {
    const relay = await RelayProject.open(team.project, storage);
    const ana = await joined(relay);
    const dropCy = await createNextManifest(
      team.genesis,
      {
        admins: [team.devices[0].device],
        devices: [team.devices[0].device, team.devices[1].device],
        invites: [],
      },
      team.devices[0].keys.sign,
    );
    await ana.send({ type: "manifest", signed: { ...dropCy } });
    const later = await createNextManifest(
      dropCy,
      {
        admins: [team.devices[0].device],
        devices: [team.devices[0].device, team.devices[1].device, (await newDevice("dee")).device],
        invites: [],
      },
      team.devices[0].keys.sign,
    );
    await ana.send({ type: "manifest", signed: { ...later } });
    expect(relay.manifestVersion).toBe(3);
    const cy = await rawClient(relay);
    await cy.hello(team.devices[2], {}, 1);
    expect(cy.of("manifest").map((m) => m.signed)).toEqual([dropCy]);
    expect(rejects(cy)).toEqual(["hello refused"]);
    expect(cy.closed?.code).toBe(CLOSE_CODES.removed);
    // Claiming an older version gets no more than up to the drop either.
    const again = await rawClient(relay);
    await again.hello(team.devices[2], {}, 0);
    expect(again.of("manifest").map((m) => m.signed)).toEqual([team.genesis, dropCy]);
  });

  it("does not offer stored envelopes under unvouched authors on open, except a spent invite's", async () => {
    const relay = await RelayProject.open(team.project, storage);
    const ana = await joined(relay);
    const honest = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "real"));
    await ana.send({
      type: "put",
      envelopes: [{ ...honest.envelope }],
      keyRecords: [{ ...honest.keyRecord }],
    });
    // Envelopes stored before authors were checked: one under a made-up
    // author, and one that a spent invite let in.
    const madeUp = await sealEnvelope({
      eventBytes: new TextEncoder().encode("{}"),
      eventId: "a".repeat(64),
      project: team.project,
      epoch: 0,
      author: "made-up-author",
      signer: team.devices[1].keys.sign,
      projectKey: team.projectKey,
    });
    const joiner = await sealEnvelope({
      eventBytes: new TextEncoder().encode("{}"),
      eventId: "b".repeat(64),
      project: team.project,
      epoch: 0,
      author: "new-member",
      signer: team.devices[1].keys.sign,
      projectKey: team.projectKey,
    });
    await storage.putEnvelope(
      { envelope: madeUp.envelope, hash: await envelopeHash(madeUp.envelope) },
      1,
    );
    const joinerHash = await envelopeHash(joiner.envelope);
    await storage.putEnvelope({ envelope: joiner.envelope, hash: joinerHash }, 1);
    await storage.writeSpentInvites([
      { key: team.devices[1].device, expiresAt: Date.now() + 60_000, envelope: joinerHash },
    ]);
    const reopened = await RelayProject.open(team.project, storage);
    expect(reopened.eventCount).toBe(2);
    const hashes = await reopened.bucketHashes();
    expect(Object.keys(hashes).some((bucket) => bucket.startsWith("made-up-author."))).toBe(false);
    expect(Object.keys(hashes).some((bucket) => bucket.startsWith("new-member."))).toBe(true);
  });

  it("takes a chain of more than 8 manifests before a hello", async () => {
    const relay = await RelayProject.open(team.project, storage);
    const chain: RelayManifest[] = [team.genesis];
    for (let i = 0; i < 11; i += 1) {
      chain.push(await next(chain[chain.length - 1] as RelayManifest));
    }
    // A device putting the chain back on a relay that expired the project.
    const device = await rawClient(relay);
    const sends = chain.map((manifest) =>
      device.send({ type: "manifest", signed: { ...manifest } }),
    );
    await Promise.all(sends);
    await device.hello(team.devices[0], {}, chain.length);
    expect(relay.manifestVersion).toBe(12);
    expect(device.of("need")).toHaveLength(1);
  });

  it("refuses a message that passed the cap as a manifest but parses as another type", async () => {
    const relay = await RelayProject.open(team.project, storage);
    const client = await rawClient(relay);
    await client.send({ type: "manifest", signed: { ...team.genesis } });
    const disguised = `{"type":"manifest","type":"invite.get","id":"${"a".repeat(43)}"}`;
    for (let i = 0; i < 3; i += 1) {
      await client.send(disguised);
    }
    expect(rejects(client)).toEqual(["malformed", "malformed", "malformed"]);
  });

  it("stores the key record before the envelope, so a torn upload leaves no envelope without one", async () => {
    const relay = await RelayProject.open(team.project, failSecondUploadWrite(storage));
    const ana = await joined(relay);
    const sealed = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "a"));
    const put: ClientMessage = {
      type: "put",
      envelopes: [{ ...sealed.envelope }],
      keyRecords: [{ ...sealed.keyRecord }],
    };
    await ana.send(put);
    expect(rejects(ana)).toEqual(["relay error"]);
    expect(await storage.getEnvelope(sealed.envelope.eventId)).toBeUndefined();
    const reopened = await RelayProject.open(team.project, storage);
    expect(reopened.eventCount).toBe(0);
    // The device's next upload stores both, replacing the record left behind.
    const again = await joined(reopened);
    await again.send(put);
    expect(again.of("ack")).toHaveLength(1);
    const stored = await storage.getEnvelope(sealed.envelope.eventId);
    expect(await storage.getKeyRecord(stored?.hash as string)).toEqual(sealed.keyRecord);
  });

  it("has a message the app can show for every reject reason", () => {
    for (const reason of REJECT_REASONS) {
      expect(REJECT_MESSAGES[reason].length).toBeGreaterThan(10);
    }
  });
});
