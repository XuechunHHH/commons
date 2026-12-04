// A fresh device catches up on a project with many authors under the
// relay's default limits, and a retraction made while paused reaches the
// relay on reconnect.

import { createProject, DeviceRegistry, eventId, generateProjectKey } from "@commons/core";
import { MemoryProjectStorage, RelayProject } from "@commons/relay-core";
import {
  factEvent,
  memoryLink,
  newDevice,
  newTeam,
  rawClient,
  sealFor,
  type TestTeam,
  waitFor,
} from "@commons/relay-core/test-support";
import { describe, expect, it } from "vitest";
import { syncDevice } from "./test-support.js";

const AUTHORS = 32;
const EVENTS_PER_AUTHOR = 24;

describe("catch-up and retraction", () => {
  it(`catches a fresh device up on ${AUTHORS} authors with the default limits`, async () => {
    const devices = [];
    for (let i = 0; i < AUTHORS + 1; i += 1) {
      devices.push(await newDevice(`m${i}`));
    }
    const [admin] = devices as [(typeof devices)[number]];
    const { project, genesis } = await createProject(
      { admins: [admin.device], devices: devices.map((d) => d.device), invites: [] },
      admin.keys.sign,
    );
    const registry = new DeviceRegistry();
    for (const device of devices) {
      registry.addDevice(device.member, device.device, 0);
    }
    const team = {
      project,
      genesis,
      projectKey: await generateProjectKey(),
      devices: [devices[0], devices[1], devices[2]],
      outsider: await newDevice("eve"),
      registry,
    } as TestTeam;
    const storage = new MemoryProjectStorage();
    const relay = await RelayProject.open(project, storage);
    const writers = devices.slice(0, AUTHORS);
    for (const writer of writers) {
      const client = await rawClient(relay);
      if (relay.manifestVersion === 0) {
        await client.send({ type: "manifest", signed: { ...genesis } });
      }
      await client.hello(writer);
      const sealed = [];
      for (let i = 0; i < EVENTS_PER_AUTHOR; i += 1) {
        sealed.push(await sealFor(team, writer, factEvent(team, writer, `${writer.name} ${i}`)));
      }
      await client.send({
        type: "put",
        envelopes: sealed.map((item) => ({ ...item.envelope })),
        keyRecords: sealed.map((item) => ({ ...item.keyRecord })),
      });
      expect(client.of("ack")[0]?.eventIds).toHaveLength(EVENTS_PER_AUTHOR);
      relay.disconnect(client.session);
    }
    expect(relay.eventCount).toBe(AUTHORS * EVENTS_PER_AUTHOR);

    const link = memoryLink(relay);
    const fresh = await syncDevice(team, devices[AUTHORS] as (typeof devices)[number], {
      relayUrl: "ws://memory.invalid",
      socket: link.factory,
    });
    const client = fresh.client;
    await client.start();
    await waitFor(
      async () => fresh.arrivals.size === AUTHORS * EVENTS_PER_AUTHOR,
      20_000,
      "catch-up",
    );
    expect(client.status.reconnects).toBe(0);
    expect(JSON.stringify(await client.bucketHashes())).toBe(
      JSON.stringify(await relay.bucketHashes()),
    );
    client.stop();
  });

  it("sends a retraction made while paused once the device reconnects", async () => {
    const team = await newTeam();
    const storage = new MemoryProjectStorage();
    const relay = await RelayProject.open(team.project, storage);
    const link = memoryLink(relay);
    const ana = await syncDevice(team, team.devices[0], {
      relayUrl: "ws://memory.invalid",
      socket: link.factory,
    });
    await ana.client.start();
    await waitFor(() => ana.client.status.state === "live", 5_000, "live");
    const event = await ana.write("a secret pasted by mistake");
    await waitFor(() => ana.client.status.outbox === 0, 5_000, "ack");
    const id = await eventId(event);
    const stored = await storage.getEnvelope(id);
    expect(await storage.getKeyRecord(stored?.hash as string)).toBeDefined();

    ana.client.pause();
    await ana.client.retract(id);
    expect(await ana.store.pendingRetracts()).toEqual([id]);
    expect(await storage.isRetracted(id)).toBe(false);
    await ana.client.resume();
    await waitFor(async () => (await ana.store.pendingRetracts()).length === 0, 5_000, "retract");
    expect(await storage.isRetracted(id)).toBe(true);
    expect(await storage.getKeyRecord(stored?.hash as string)).toBeUndefined();
    // The relay's answer is not an envelope ack, so no ack time is recorded for it.
    expect(ana.client.status.ackTimes).toHaveLength(1);
    ana.client.stop();
  });
});
