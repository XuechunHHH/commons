// The sync client against an in-process relay: what the LLD-04 review
// follow-ups changed. An in-sync device costs one hash per bucket, ack times
// leave out paused time, a full project is reported once and not resent in a
// loop, a removed device stops, refused envelopes count in the bucket hashes,
// publish refuses what must not sync, held events are retried on a timer,
// and a relay that lost a manifest gets it back.

import {
  createNextManifest,
  eventId,
  eventIdText,
  formatHlc,
  MAX_CLOCK_DRIFT_MS,
  parseEvent,
  sealEnvelope,
} from "@commons/core";
import { NotSyncableError, type RelayMessage, type SocketFactory } from "@commons/core/sync";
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
import { type SyncDevice, type SyncDeviceOptions, syncDevice } from "./test-support.js";

const UTF8 = new TextEncoder();

/** Wraps a socket factory to record every message the relay sends. */
function recording(factory: SocketFactory): { factory: SocketFactory; seen: RelayMessage[] } {
  const seen: RelayMessage[] = [];
  return {
    seen,
    factory: (url) => {
      const socket = factory(url);
      let handler: ((event: { data: unknown }) => void) | null = null;
      Object.defineProperty(socket, "onmessage", {
        get: () => handler,
        set: (next) => {
          handler =
            next === null
              ? null
              : (event: { data: unknown }) => {
                  seen.push(JSON.parse(String(event.data)) as RelayMessage);
                  next(event);
                };
        },
      });
      return socket;
    },
  };
}

async function setup(limits = {}) {
  const team = await newTeam();
  const storage = new MemoryProjectStorage();
  const relay = await RelayProject.open(team.project, storage, { limits });
  const link = memoryLink(relay);
  const device = (who: TestTeam["devices"][number], extra: Partial<SyncDeviceOptions> = {}) =>
    syncDevice(team, who, { relayUrl: "ws://memory.invalid", socket: link.factory, ...extra });
  return { team, storage, relay, link, device };
}

async function live(device: SyncDevice): Promise<void> {
  await device.client.start();
  await waitFor(() => device.client.status.state === "live", 5_000, "live");
}

describe("sync client follow-ups", () => {
  it("sends one hash per bucket and gets an empty need when already in sync", async () => {
    const { team, link, device } = await setup();
    const ana = await device(team.devices[0]);
    await live(ana);
    await ana.write("one");
    await ana.write("two");
    await waitFor(() => ana.client.status.outbox === 0, 5_000, "acks");
    ana.client.stop();
    const recorder = recording(link.factory);
    const again = await device(team.devices[0], { socket: recorder.factory });
    for (const item of await ana.store.list()) {
      await again.store.put(item);
    }
    await live(again);
    const need = recorder.seen.find((m) => m.type === "need");
    expect(need).toMatchObject({ type: "need", buckets: [] });
    expect(recorder.seen.filter((m) => m.type === "ids" || m.type === "put")).toEqual([]);
    again.client.stop();
  });

  it("leaves time spent paused out of the acknowledgement time", async () => {
    const { team, device } = await setup();
    const ana = await device(team.devices[0]);
    await live(ana);
    ana.client.pause();
    await ana.write("written while paused");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await ana.client.resume();
    await waitFor(() => ana.client.status.outbox === 0, 5_000, "ack");
    expect(ana.client.status.ackTimes[0]).toBeLessThan(300);
    ana.client.stop();
  });

  it("reports a full project once and does not resend in a loop", async () => {
    const { team, device, relay } = await setup({ maxProjectBytes: 4_000 });
    const rejected: string[] = [];
    const ana = await device(team.devices[0], {
      onReject: (_id, reason) => rejected.push(reason),
    });
    await live(ana);
    for (let i = 0; i < 4; i += 1) {
      await ana.write(`fill ${i}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(rejected).toEqual(["project storage full"]);
    const stored = relay.eventCount;
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(relay.eventCount).toBe(stored);
    expect(ana.client.status.outbox).toBeGreaterThan(0);
    ana.client.stop();
  });

  it("stops for good when the relay says the device was removed", async () => {
    const { team, device } = await setup();
    let removed = 0;
    const ana = await device(team.devices[0]);
    const cy = await device(team.devices[2], { onRemoved: () => (removed += 1) });
    await live(ana);
    await live(cy);
    await ana.client.publishManifest(
      await createNextManifest(
        team.genesis,
        {
          admins: [team.devices[0].device],
          devices: [team.devices[0].device, team.devices[1].device],
          invites: [],
        },
        team.devices[0].keys.sign,
      ),
    );
    await waitFor(() => cy.client.status.state === "removed", 5_000, "removed");
    expect(removed).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cy.client.status.reconnects).toBe(0);
    ana.client.stop();
  });

  it("keeps retrying with a device no manifest lists yet, and joins once an admin adds it", async () => {
    const { team, relay, device } = await setup();
    const ana = await device(team.devices[0]);
    await live(ana);
    const newcomer = await newDevice("dee");
    let removed = 0;
    const dee = await device(newcomer, { onRemoved: () => (removed += 1) });
    await dee.client.start();
    await waitFor(() => dee.client.status.reconnects >= 1, 5_000, "a refused hello and a retry");
    expect(dee.client.status.state).not.toBe("removed");
    await ana.client.publishManifest(
      await createNextManifest(
        team.genesis,
        {
          admins: [team.devices[0].device],
          devices: [...team.genesis.devices, newcomer.device],
          invites: [],
        },
        team.devices[0].keys.sign,
      ),
    );
    await waitFor(() => relay.manifestVersion === 2, 5_000, "manifest");
    await waitFor(() => dee.client.status.state === "live", 5_000, "joined");
    expect(removed).toBe(0);
    ana.client.stop();
    dee.client.stop();
  });

  it("counts a refused envelope in the bucket hashes, so the buckets match the relay's", async () => {
    const { team, relay, device } = await setup();
    const ana = await device(team.devices[0]);
    const bo = await device(team.devices[1]);
    await live(ana);
    await live(bo);
    // A private fact, sealed by hand: the relay cannot see inside, so it stores it.
    const secret = parseEvent({
      v: 1,
      kind: "FactAdded",
      project: team.project,
      author: team.devices[1].member,
      hlc: formatHlc({ ms: Date.now(), counter: 0, member: team.devices[1].member }),
      body: { text: "private", sources: [{ kind: "other", ref: "x" }] },
    });
    const sealed = await sealEnvelope({
      eventBytes: UTF8.encode(eventIdText(secret)),
      eventId: await eventId(secret),
      project: team.project,
      epoch: 0,
      author: team.devices[1].member,
      signer: team.devices[1].keys.sign,
      projectKey: team.projectKey,
    });
    const sender = await rawClient(relay);
    await sender.hello(team.devices[1]);
    await sender.send({
      type: "put",
      envelopes: [{ ...sealed.envelope }],
      keyRecords: [{ ...sealed.keyRecord }],
    });
    await waitFor(async () => (await ana.store.refusals()).length === 1, 5_000, "refusal");
    expect(JSON.stringify(await ana.client.bucketHashes())).toBe(
      JSON.stringify(await relay.bucketHashes()),
    );
    ana.client.stop();
    bo.client.stop();
  });

  it("refuses to publish a private fact or an envelope sealed for another event", async () => {
    const { team, device } = await setup();
    const ana = await device(team.devices[0]);
    const privateFact = parseEvent({
      v: 1,
      kind: "FactAdded",
      project: team.project,
      author: team.devices[0].member,
      hlc: formatHlc({ ms: Date.now(), counter: 1, member: team.devices[0].member }),
      body: { text: "mine", sources: [{ kind: "other", ref: "x" }] },
    });
    const other = factEvent(team, team.devices[0], "other");
    const sealedOther = await sealFor(team, team.devices[0], other);
    await expect(ana.client.publish(privateFact, sealedOther)).rejects.toThrow(NotSyncableError);
    await expect(
      ana.client.publish(factEvent(team, team.devices[0], "this one"), sealedOther),
    ).rejects.toThrow(/another event/);
  });

  it("tries held events again on a timer while connected", async () => {
    let now = Date.now();
    const { team, device } = await setup();
    const ana = await device(team.devices[0]);
    const bo = await device(team.devices[1], { now: () => now, heldRetryMs: 50 });
    await live(ana);
    await live(bo);
    const ahead = Date.now() + MAX_CLOCK_DRIFT_MS + 60_000;
    const event = factEvent(team, team.devices[0], "from the future", ahead);
    await ana.client.publish(event, await sealFor(team, team.devices[0], event));
    const id = await eventId(event);
    await waitFor(async () => (await bo.store.held()).includes(id), 5_000, "held");
    now = ahead;
    await waitFor(() => bo.arrivals.has(id), 5_000, "applied by the timer");
    ana.client.stop();
    bo.client.stop();
  });

  it("gives a relay that lost a manifest the missing one when a device connects", async () => {
    const { team, relay, device } = await setup();
    const second = await createNextManifest(
      team.genesis,
      { admins: [team.devices[0].device], devices: team.genesis.devices, invites: [] },
      team.devices[0].keys.sign,
    );
    const ana = await device(team.devices[0]);
    await ana.client.publishManifest(second);
    expect(relay.manifestVersion).toBe(0);
    await live(ana);
    await waitFor(() => relay.manifestVersion === 2, 5_000, "relay repaired");
    ana.client.stop();
  });
});
