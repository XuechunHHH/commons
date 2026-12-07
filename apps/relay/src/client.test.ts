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
import {
  CLOSE_CODES,
  NotSyncableError,
  type RelayMessage,
  type SocketFactory,
} from "@commons/core/sync";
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

/** Wraps a socket factory to record every message the client sends, with when. */
function sending(factory: SocketFactory): {
  factory: SocketFactory;
  sent: { at: number; message: { type: string; envelopes?: { eventId?: string }[] } }[];
} {
  const sent: { at: number; message: { type: string; envelopes?: { eventId?: string }[] } }[] = [];
  return {
    sent,
    factory: (url) => {
      const socket = factory(url);
      const send = socket.send.bind(socket);
      socket.send = (data: string) => {
        sent.push({ at: Date.now(), message: JSON.parse(data) });
        send(data);
      };
      return socket;
    },
  };
}

/** The IDs of envelopes a recorded put carried. */
function putIds(entry: {
  message: { type: string; envelopes?: { eventId?: string }[] };
}): string[] {
  return entry.message.type === "put"
    ? (entry.message.envelopes ?? []).map((e) => String(e.eventId))
    : [];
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
    // It stays removed through pause and resume.
    cy.client.pause();
    await cy.client.resume();
    expect(cy.client.status.state).toBe("removed");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(cy.client.status.reconnects).toBe(0);
    ana.client.stop();
  });

  it("sends a large offline outbox at the relay's pace, without being closed", async () => {
    const { team, relay, device } = await setup({ projectBurst: 150, projectPerSecond: 300 });
    const ana = await device(team.devices[0]);
    for (let i = 0; i < 400; i += 1) {
      await ana.write(`offline ${i}`);
    }
    const recorder = recording(memoryLink(relay).factory);
    const sender = await device(team.devices[0], { socket: recorder.factory });
    for (const id of await ana.store.outbox()) {
      const item = await ana.store.get(id);
      if (item !== undefined) {
        await sender.store.put(item);
        await sender.store.addToOutbox(id);
      }
    }
    await live(sender);
    await waitFor(() => sender.client.status.outbox === 0, 20_000, "the whole outbox acknowledged");
    expect(relay.eventCount).toBe(400);
    expect(sender.client.status.reconnects).toBe(0);
    sender.client.stop();
  });

  it("sends a manifest again when the relay dropped it as busy, on a fresh connection", async () => {
    const team = await newTeam();
    let dropNext = false;
    const relay = await RelayProject.open(team.project, new MemoryProjectStorage(), {
      budget: {
        takeMessage: () => {
          if (dropNext) {
            dropNext = false;
            return 50;
          }
          return true;
        },
        takeEnvelopes: () => true,
      },
    });
    const link = memoryLink(relay);
    const ana = await syncDevice(team, team.devices[0], {
      relayUrl: "ws://memory.invalid",
      socket: link.factory,
    });
    const bo = await syncDevice(team, team.devices[1], {
      relayUrl: "ws://memory.invalid",
      socket: link.factory,
    });
    await live(ana);
    await live(bo);
    dropNext = true;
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
    await waitFor(() => relay.manifestVersion === 2, 5_000, "the dropped manifest sent again");
    await waitFor(async () => (await bo.store.manifests()).length === 2, 5_000, "a peer has it");
    ana.client.stop();
    bo.client.stop();
  });

  it("catches a device up fully when the relay drops several messages as busy", async () => {
    const team = await newTeam();
    let count = 0;
    let armed = false;
    const relay = await RelayProject.open(team.project, new MemoryProjectStorage(), {
      limits: { projectBurst: 10_000 },
      budget: {
        // Once armed, messages 5 to 11 are refused, in the middle of the catch-up.
        takeMessage: () => {
          if (!armed) {
            return true;
          }
          count += 1;
          return count >= 5 && count <= 11 ? 100 : true;
        },
        takeEnvelopes: () => true,
      },
    });
    const writer = await rawClient(relay);
    await writer.send({ type: "manifest", signed: { ...team.genesis } });
    await writer.hello(team.devices[0]);
    for (let batch = 0; batch < 15; batch += 1) {
      const sealed = [];
      for (let i = 0; i < 100; i += 1) {
        sealed.push(
          await sealFor(team, team.devices[0], factEvent(team, team.devices[0], `e${batch}-${i}`)),
        );
      }
      await writer.send({
        type: "put",
        envelopes: sealed.map((item) => ({ ...item.envelope })),
        keyRecords: sealed.map((item) => ({ ...item.keyRecord })),
      });
    }
    expect(relay.eventCount).toBe(1_500);
    armed = true;
    const link = memoryLink(relay);
    const fresh = await syncDevice(team, team.devices[1], {
      relayUrl: "ws://memory.invalid",
      socket: link.factory,
    });
    await fresh.client.start();
    await waitFor(() => fresh.arrivals.size === 1_500, 20_000, "every event");
    fresh.client.stop();
  });

  it("sends nothing from the outbox while the relay asked for a wait, even when acks arrive", async () => {
    const team = await newTeam();
    let busyOnce = true;
    const relay = await RelayProject.open(team.project, new MemoryProjectStorage(), {
      budget: {
        takeMessage: () => true,
        takeEnvelopes: () => {
          if (busyOnce) {
            busyOnce = false;
            return 500;
          }
          return true;
        },
      },
    });
    const link = memoryLink(relay);
    const out = sending(link.factory);
    const ana = await syncDevice(team, team.devices[0], {
      relayUrl: "ws://memory.invalid",
      socket: out.factory,
    });
    await live(ana);
    const first = await eventId(await ana.write("refused as busy"));
    const refusedAt = Date.now();
    // A second write is acknowledged at once, which used to flush the first early.
    await ana.write("taken");
    await waitFor(() => ana.client.status.outbox === 0, 5_000, "both acknowledged");
    const resend = out.sent.filter((entry) => putIds(entry).includes(first))[1];
    expect(resend).toBeDefined();
    expect((resend?.at ?? 0) - refusedAt).toBeGreaterThanOrEqual(450);
    ana.client.stop();
  });

  it("sends the next write when a permanent refusal frees the window", async () => {
    const { team, device, link } = await setup({ maxEnvelopeLength: 3_000 });
    // Leave only the outbox path: the relay's catch-up `want` is dropped, so
    // nothing but the window sends these writes.
    const noWants: SocketFactory = (url) => {
      const socket = link.factory(url);
      let handler: ((event: { data: unknown }) => void) | null = null;
      Object.defineProperty(socket, "onmessage", {
        get: () => handler,
        set: (next) => {
          handler =
            next === null
              ? null
              : (event: { data: unknown }) => {
                  if ((JSON.parse(String(event.data)) as { type: string }).type !== "want") {
                    next(event);
                  }
                };
        },
      });
      return socket;
    };
    const ana = await device(team.devices[0], { outboxWindow: 1, socket: noWants });
    // Written offline: a change too large for this relay, then a small one.
    await ana.write("x".repeat(4_000));
    await ana.write("small");
    expect(ana.client.status.outbox).toBe(2);
    await live(ana);
    await waitFor(() => ana.client.status.outbox === 0, 5_000, "the small write acknowledged");
    expect(ana.client.status.ackTimes).toHaveLength(1);
    ana.client.stop();
  });

  it("measures the ack time from the first send, across a resend", async () => {
    const team = await newTeam();
    let busyOnce = true;
    const relay = await RelayProject.open(team.project, new MemoryProjectStorage(), {
      budget: {
        takeMessage: () => true,
        takeEnvelopes: () => {
          if (busyOnce) {
            busyOnce = false;
            return 400;
          }
          return true;
        },
      },
    });
    const ana = await syncDevice(team, team.devices[0], {
      relayUrl: "ws://memory.invalid",
      socket: memoryLink(relay).factory,
    });
    await live(ana);
    await ana.write("waits once");
    await waitFor(() => ana.client.status.outbox === 0, 5_000, "acknowledged");
    expect(ana.client.status.ackTimes[0]).toBeGreaterThanOrEqual(350);
    ana.client.stop();
  });

  it("tells a device removed while offline that it was removed, when it comes back", async () => {
    const { team, device } = await setup();
    let removed = 0;
    const ana = await device(team.devices[0]);
    const cy = await device(team.devices[2], { onRemoved: () => (removed += 1) });
    await live(ana);
    await live(cy);
    cy.client.pause();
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
    await cy.client.resume();
    await waitFor(() => cy.client.status.state === "removed", 5_000, "removed on reconnect");
    expect(removed).toBe(1);
    ana.client.stop();
  });

  it("does not trust a bare 4003 that no verified manifest backs", async () => {
    const { team, link, device } = await setup();
    let removed = 0;
    let first = true;
    // A relay that closes the first connection with 4003 for no reason.
    const lying: SocketFactory = (url) => {
      const socket = link.factory(url);
      if (first) {
        first = false;
        setTimeout(() => {
          const close = socket.onclose;
          socket.onclose = null;
          socket.close();
          close?.({ code: CLOSE_CODES.removed });
        }, 30);
      }
      return socket;
    };
    const bo = await device(team.devices[1], { socket: lying, onRemoved: () => (removed += 1) });
    await bo.client.start();
    await waitFor(() => bo.client.status.reconnects >= 1, 5_000, "a reconnect");
    await waitFor(() => bo.client.status.state === "live", 5_000, "live again");
    expect(removed).toBe(0);
    bo.client.stop();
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

  it("asks again for an envelope Commons failed on, instead of refusing it for a day", async () => {
    const { team, device } = await setup();
    const failed: (string | null)[] = [];
    const ana = await device(team.devices[0], {
      sinkFailures: 1,
      onError: (_error, id) => failed.push(id),
    });
    const bo = await device(team.devices[1]);
    await live(ana);
    await live(bo);
    const id = await eventId(await bo.write("taken in on the second try"));
    await waitFor(() => failed.length === 1, 5_000, "failed once");
    expect(failed).toEqual([id]);
    expect(await ana.store.refusals()).toEqual([]);
    expect(await ana.store.get(id)).toBeUndefined();
    // The next exchange finds the bucket differs and asks for it again.
    ana.client.pause();
    await ana.client.resume();
    await waitFor(async () => (await ana.projector.facts()).length === 1, 5_000, "applied");
    expect(await ana.store.refusals()).toEqual([]);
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
