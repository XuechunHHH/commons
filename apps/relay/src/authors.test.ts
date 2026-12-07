// Authors are bound to the devices that sign for them. The attack: one
// member's device puts envelopes under 257 made-up author IDs, 16 buckets
// each. A relay that stores them answers every later device with a `need`
// longer than MAX_BUCKETS, which clients refuse to parse, so no device can
// sync the project again. The relay must refuse made-up authors, and a
// device must refuse an envelope its signer may not write.

import {
  createNextManifest,
  type Event,
  eventId,
  eventIdText,
  formatHlc,
  generateDeviceKeys,
  memberIdOf,
  parseEvent,
  proveDeviceKeys,
  sealEnvelope,
} from "@commons/core";
import { BUCKETS_PER_AUTHOR, MAX_BUCKETS, sealForSync } from "@commons/core/sync";
import { MemoryProjectStorage, RelayProject } from "@commons/relay-core";
import {
  factEvent,
  memoryLink,
  newDevice,
  newTeam,
  rawClient,
  sealFor,
  type TestDevice,
  type TestTeam,
  waitFor,
} from "@commons/relay-core/test-support";
import { describe, expect, it } from "vitest";
import { type SyncDevice, syncDevice } from "./test-support.js";

let counter = 0;

function memberEvent(team: TestTeam, who: TestDevice, kind: string, body: unknown): Event {
  counter += 1;
  return parseEvent({
    v: 1,
    kind,
    project: team.project,
    author: who.member,
    hlc: formatHlc({ ms: Date.now(), counter, member: who.member }),
    body,
  });
}

async function publishEvent(team: TestTeam, device: SyncDevice, value: Event): Promise<void> {
  const sealed = await sealForSync(value, {
    project: team.project,
    epoch: 0,
    projectKey: team.projectKey,
    signer: device.who.keys.sign,
  });
  await device.client.publish(value, sealed);
}

/** ana, bo, and cy rebuild membership from the log, and each announced its own device. */
async function membersOnRelay() {
  const team = await newTeam();
  const relay = await RelayProject.open(team.project, new MemoryProjectStorage());
  const link = memoryLink(relay);
  const devices: SyncDevice[] = [];
  for (const who of team.devices) {
    devices.push(
      await syncDevice(team, who, {
        relayUrl: "ws://memory.invalid",
        socket: link.factory,
        fromLog: true,
      }),
    );
  }
  for (const device of devices) {
    await device.client.start();
  }
  await waitFor(() => devices.every((d) => d.client.status.state === "live"), 5_000, "live");
  for (const device of devices) {
    await publishEvent(
      team,
      device,
      memberEvent(team, device.who, "MemberAdded", {
        member: device.who.member,
        name: device.who.name,
        device: await proveDeviceKeys(team.project, device.who.member, device.who.keys),
      }),
    );
  }
  const [ana, bo, cy] = devices as [SyncDevice, SyncDevice, SyncDevice];
  await waitFor(
    () => team.devices.every((d) => cy.membership?.log.registry.memberOf(d.device) === d.member),
    5_000,
    "cy registered every member",
  );
  return { team, relay, link, ana, bo, cy };
}

const MADE_UP_AUTHORS = MAX_BUCKETS / BUCKETS_PER_AUTHOR + 1;
const HEX = "0123456789abcdef";
const UTF8 = new TextEncoder();

describe("authors bound to devices", () => {
  it(`refuses ${MADE_UP_AUTHORS} made-up authors, so a fresh device can still sync`, async () => {
    const team = await newTeam();
    const relay = await RelayProject.open(team.project, new MemoryProjectStorage(), {
      limits: { projectBurst: 100_000, connectionBurst: 100_000 },
    });
    const attacker = await rawClient(relay);
    await attacker.send({ type: "manifest", signed: { ...team.genesis } });
    await attacker.hello(team.devices[1]);
    let accepted = 0;
    for (let a = 0; a < MADE_UP_AUTHORS; a += 1) {
      const author = await memberIdOf((await generateDeviceKeys()).sign.publicKey);
      const batch = [];
      for (const prefix of HEX) {
        // The relay cannot see inside, so any bytes and any event ID will do.
        batch.push(
          await sealEnvelope({
            eventBytes: UTF8.encode(`{"junk":${a}}`),
            eventId: `${prefix}${a.toString(16).padStart(63, "0")}`,
            project: team.project,
            epoch: 0,
            author,
            signer: team.devices[1].keys.sign,
            projectKey: team.projectKey,
          }),
        );
      }
      const before = attacker.of("ack").length;
      await attacker.send({
        type: "put",
        envelopes: batch.map((item) => ({ ...item.envelope })),
        keyRecords: batch.map((item) => ({ ...item.keyRecord })),
      });
      accepted += attacker
        .of("ack")
        .slice(before)
        .reduce((sum, ack) => sum + ack.eventIds.length, 0);
    }
    expect(accepted).toBe(0);

    // An honest write still goes through, and a fresh device catches up.
    const honest = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "real"));
    const ana = await rawClient(relay);
    await ana.hello(team.devices[0]);
    await ana.send({
      type: "put",
      envelopes: [{ ...honest.envelope }],
      keyRecords: [{ ...honest.keyRecord }],
    });
    const link = memoryLink(relay);
    const cy = await syncDevice(team, team.devices[2], {
      relayUrl: "ws://memory.invalid",
      socket: link.factory,
    });
    await cy.client.start();
    await waitFor(() => cy.client.status.state === "live", 10_000, "a fresh device goes live");
    await waitFor(() => cy.arrivals.size === 1, 5_000, "the honest write");
    cy.client.stop();
  });

  it("refuses at the relay a member's device writing as another member", async () => {
    const { team, relay, cy, bo, ana } = await membersOnRelay();
    // bo's device has written as bo, so the relay holds it to bo.
    const forged = factEvent(team, team.devices[0], "says ana");
    const sealed = await sealEnvelope({
      eventBytes: UTF8.encode(eventIdText(forged)),
      eventId: await eventId(forged),
      project: team.project,
      epoch: 0,
      author: team.devices[0].member,
      signer: team.devices[1].keys.sign,
      projectKey: team.projectKey,
    });
    const raw = await rawClient(relay);
    await raw.hello(team.devices[1]);
    await raw.send({
      type: "put",
      envelopes: [{ ...sealed.envelope }],
      keyRecords: [{ ...sealed.keyRecord }],
    });
    expect(raw.of("reject").map((r) => r.reason)).toEqual(["signer is not in the manifest"]);
    expect(raw.of("ack")).toHaveLength(0);
    for (const device of [ana, bo, cy]) {
      device.client.stop();
    }
  });

  it("lets no device claim a new second device's ID before that device writes", async () => {
    const team = await newTeam();
    const relay = await RelayProject.open(team.project, new MemoryProjectStorage());
    const admin = await rawClient(relay);
    await admin.send({ type: "manifest", signed: { ...team.genesis } });
    await admin.hello(team.devices[0]);
    // bo writes as bo, so bo is a real member. cy's device has never written.
    const boFirst = await sealFor(team, team.devices[1], factEvent(team, team.devices[1], "bo"));
    const bo = await rawClient(relay);
    await bo.hello(team.devices[1]);
    await bo.send({
      type: "put",
      envelopes: [{ ...boFirst.envelope }],
      keyRecords: [{ ...boFirst.keyRecord }],
    });
    const second = await newDevice("bo2");
    await admin.send({
      type: "manifest",
      signed: {
        ...(await createNextManifest(
          team.genesis,
          {
            admins: [team.devices[0].device],
            devices: [...team.genesis.devices, second.device],
            invites: [],
          },
          team.devices[0].keys.sign,
        )),
      },
    });
    // cy, unbound, tries to take the ID that bo2's key hashes to.
    const squat = factEvent(team, team.devices[2], "squat");
    const squatted = await sealEnvelope({
      eventBytes: UTF8.encode(eventIdText(squat)),
      eventId: await eventId(squat),
      project: team.project,
      epoch: 0,
      author: await memberIdOf(second.keys.sign.publicKey),
      signer: team.devices[2].keys.sign,
      projectKey: team.projectKey,
    });
    const cy = await rawClient(relay);
    await cy.hello(team.devices[2]);
    await cy.send({
      type: "put",
      envelopes: [{ ...squatted.envelope }],
      keyRecords: [{ ...squatted.keyRecord }],
    });
    expect(cy.of("reject").map((r) => r.reason)).toEqual(["signer is not in the manifest"]);
    // bo2's honest first envelope, as bo, is still taken.
    const honest = factEvent(team, team.devices[1], "from bo's laptop");
    const sealed = await sealEnvelope({
      eventBytes: UTF8.encode(eventIdText(honest)),
      eventId: await eventId(honest),
      project: team.project,
      epoch: 0,
      author: team.devices[1].member,
      signer: second.keys.sign,
      projectKey: team.projectKey,
    });
    const laptop = await rawClient(relay);
    await laptop.hello(second);
    await laptop.send({
      type: "put",
      envelopes: [{ ...sealed.envelope }],
      keyRecords: [{ ...sealed.keyRecord }],
    });
    expect(laptop.of("ack")).toHaveLength(1);
  });

  it("refuses at the device a registered second device's first envelope as another member", async () => {
    const { team, relay, cy, bo, ana } = await membersOnRelay();
    const second = await newDevice("bo2");
    await ana.client.publishManifest(
      await createNextManifest(
        team.genesis,
        {
          admins: [team.devices[0].device],
          devices: [...team.genesis.devices, second.device],
          invites: [],
        },
        team.devices[0].keys.sign,
      ),
    );
    await waitFor(() => relay.manifestVersion === 2, 5_000, "manifest");
    await publishEvent(
      team,
      bo,
      memberEvent(team, team.devices[1], "DeviceAdded", {
        member: team.devices[1].member,
        device: await proveDeviceKeys(team.project, team.devices[1].member, second.keys),
      }),
    );
    await waitFor(
      () => cy.membership?.log.registry.memberOf(second.device) === team.devices[1].member,
      5_000,
      "cy registered bo's second device",
    );
    // The relay cannot read DeviceAdded, so it trusts this device's first
    // envelope; cy knows the device is bo's and refuses it.
    const forged = factEvent(team, team.devices[0], "says ana, from bo's laptop");
    const sealed = await sealEnvelope({
      eventBytes: UTF8.encode(eventIdText(forged)),
      eventId: await eventId(forged),
      project: team.project,
      epoch: 0,
      author: team.devices[0].member,
      signer: second.keys.sign,
      projectKey: team.projectKey,
    });
    const raw = await rawClient(relay);
    await raw.hello(second);
    await raw.send({
      type: "put",
      envelopes: [{ ...sealed.envelope }],
      keyRecords: [{ ...sealed.keyRecord }],
    });
    await waitFor(async () => (await cy.store.refusals()).length === 1, 5_000, "refused");
    expect(await cy.store.held()).toEqual([]);
    expect(cy.arrivals.has(await eventId(forged))).toBe(false);
    // And the relay now holds that device to the author it first wrote as.
    const honest = factEvent(team, team.devices[1], "bo, really");
    const next = await sealEnvelope({
      eventBytes: UTF8.encode(eventIdText(honest)),
      eventId: await eventId(honest),
      project: team.project,
      epoch: 0,
      author: team.devices[1].member,
      signer: second.keys.sign,
      projectKey: team.projectKey,
    });
    await raw.send({
      type: "put",
      envelopes: [{ ...next.envelope }],
      keyRecords: [{ ...next.keyRecord }],
    });
    expect(raw.of("reject").map((r) => r.reason)).toEqual(["signer is not in the manifest"]);
    for (const device of [ana, bo, cy]) {
      device.client.stop();
    }
  });

  it("holds a second device's write that arrives before its DeviceAdded, then applies it", async () => {
    const { team, relay, cy, bo, ana } = await membersOnRelay();
    const second = await newDevice("bo2");
    await ana.client.publishManifest(
      await createNextManifest(
        team.genesis,
        {
          admins: [team.devices[0].device],
          devices: [...team.genesis.devices, second.device],
          invites: [],
        },
        team.devices[0].keys.sign,
      ),
    );
    await waitFor(() => relay.manifestVersion === 2, 5_000, "manifest");
    await waitFor(() => cy.membership?.chain.version === 2, 5_000, "cy's chain");
    // bo's second device writes as bo before bo's DeviceAdded reaches anyone.
    const fact = factEvent(team, team.devices[1], "from bo's laptop");
    const sealed = await sealEnvelope({
      eventBytes: UTF8.encode(eventIdText(fact)),
      eventId: await eventId(fact),
      project: team.project,
      epoch: 0,
      author: team.devices[1].member,
      signer: second.keys.sign,
      projectKey: team.projectKey,
    });
    const raw = await rawClient(relay);
    await raw.hello(second);
    await raw.send({
      type: "put",
      envelopes: [{ ...sealed.envelope }],
      keyRecords: [{ ...sealed.keyRecord }],
    });
    const id = await eventId(fact);
    await waitFor(async () => (await cy.store.held()).includes(id), 5_000, "held");
    expect(await cy.store.refusals()).toEqual([]);
    await publishEvent(
      team,
      bo,
      memberEvent(team, team.devices[1], "DeviceAdded", {
        member: team.devices[1].member,
        device: await proveDeviceKeys(team.project, team.devices[1].member, second.keys),
      }),
    );
    await waitFor(() => cy.arrivals.has(id), 5_000, "applied once the DeviceAdded arrived");
    for (const device of [ana, bo, cy]) {
      device.client.stop();
    }
  });
});
