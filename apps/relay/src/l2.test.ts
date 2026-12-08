// L2, in one process: the Node relay on 127.0.0.1 and three devices, each
// with its own Relate store, over real WebSockets. Online writes reach the
// other two devices and are counted; then one device goes offline, all
// three write, it reconnects, and every store's dump is identical. Reports
// the 95th percentile of the time from write to arrival on localhost, the
// baseline before the hosted relay is measured.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventId } from "@commons/core";
import { newTeam, type TestTeam, waitFor } from "@commons/relay-core/test-support";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningRelay, startRelay } from "./server.js";
import { percentile, type SyncDevice, syncDevice } from "./test-support.js";

/** LLD-04's target: an accepted change reaches online teammates in under 2 s at p95. */
const TARGET_P95_MS = 2_000;
/** Set COMMONS_STRICT_LATENCY=1 on an unloaded machine to assert the 2 s target in both tests. */
const STRICT = process.env.COMMONS_STRICT_LATENCY === "1";
/**
 * What the burst test asserts. On a shared or loaded machine the localhost
 * numbers mean little, so it fails only past this bound, which still proves
 * delivery is not stuck, and reports the 2 s target.
 */
const BURST_P95_MS = STRICT ? TARGET_P95_MS : 10_000;
/** How long one change sent alone may take to arrive before the test fails. */
const ISOLATED_WAIT_MS = 5_000;
/** What the one-at-a-time test asserts: twice the target, under its per-change wait. */
const ISOLATED_P95_MS = STRICT ? TARGET_P95_MS : 2 * TARGET_P95_MS;
function reportTarget(what: string, p95: number): void {
  const verdict = p95 < TARGET_P95_MS ? "within" : "OVER";
  console.log(`${what}: p95 ${p95.toFixed(1)} ms, ${verdict} the ${TARGET_P95_MS} ms target`);
}

const ONLINE_WRITES_PER_DEVICE = 30;
const OFFLINE_WRITES_PER_DEVICE = 10;
const ISOLATED_WRITES = 60;

let dir: string;
let relay: RunningRelay;
let team: TestTeam;
let devices: SyncDevice[];

async function inSync(): Promise<boolean> {
  const relayProject = await relay.project(team.project);
  const expected = await relayProject?.bucketHashes();
  for (const device of devices) {
    const hashes = await device.client.bucketHashes();
    if (JSON.stringify(hashes) !== JSON.stringify(expected)) {
      return false;
    }
    if (device.client.status.outbox > 0) {
      return false;
    }
  }
  return true;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "commons-relay-l2-"));
  relay = await startRelay({ port: 0, dataDir: dir });
  team = await newTeam();
  devices = [];
  for (const who of team.devices) {
    devices.push(await syncDevice(team, who, { relayUrl: relay.url }));
  }
  for (const device of devices) {
    await device.client.start();
  }
  await waitFor(() => devices.every((d) => d.client.status.state === "live"), 10_000, "live");
});

afterAll(async () => {
  for (const device of devices ?? []) {
    device.client.stop();
  }
  await relay?.close();
  await rm(dir, { recursive: true, force: true });
});

describe("L2: relay and three devices", () => {
  it("delivers online writes to every other device, and reports the p95 latency", async () => {
    const written = new Map<string, number>();
    for (let round = 0; round < ONLINE_WRITES_PER_DEVICE; round += 1) {
      for (const device of devices) {
        const event = await device.write(`online ${device.who.name} ${round}`);
        written.set(await eventId(event), performance.now());
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const expected = written.size * (devices.length - 1);
    const delivered = () => devices.reduce((sum, d) => sum + d.arrivals.size, 0);
    await waitFor(() => delivered() === expected, 20_000, "online delivery");

    const latencies: number[] = [];
    for (const device of devices) {
      for (const [id, arrivedAt] of device.arrivals) {
        const writtenAt = written.get(id);
        if (writtenAt !== undefined) {
          latencies.push(arrivedAt - writtenAt);
        }
      }
    }
    const acks = devices.flatMap((d) => d.client.status.ackTimes);
    const p50 = percentile(latencies, 50);
    const p95 = percentile(latencies, 95);
    const ackP95 = percentile(acks, 95);
    console.log(
      `L2 localhost latency over ${latencies.length} deliveries: ` +
        `p50 ${p50.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${Math.max(...latencies).toFixed(1)} ms; ` +
        `ack p95 ${ackP95.toFixed(1)} ms over ${acks.length} writes`,
    );
    expect(latencies).toHaveLength(expected);
    reportTarget("L2 burst delivery", p95);
    expect(p95).toBeLessThan(BURST_P95_MS);
    await waitFor(inSync, 10_000, "sync after the online phase");
  });

  it("measures one change at a time, from write to arrival on both other devices", async () => {
    const latencies: number[] = [];
    for (let i = 0; i < ISOLATED_WRITES; i += 1) {
      const writer = devices[i % devices.length] as SyncDevice;
      const others = devices.filter((d) => d !== writer);
      const started = performance.now();
      const id = await eventId(await writer.write(`isolated ${i}`));
      await waitFor(
        () => others.every((d) => d.arrivals.has(id)),
        ISOLATED_WAIT_MS,
        "isolated delivery",
      );
      for (const other of others) {
        latencies.push((other.arrivals.get(id) as number) - started);
      }
    }
    const p95 = percentile(latencies, 95);
    console.log(
      `L2 localhost latency, one change at a time, over ${latencies.length} deliveries: ` +
        `p50 ${percentile(latencies, 50).toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, ` +
        `max ${Math.max(...latencies).toFixed(1)} ms`,
    );
    reportTarget("L2 one change at a time", p95);
    expect(p95).toBeLessThan(ISOLATED_P95_MS);
  });

  it("catches an offline device up, sends what it wrote offline, and ends with identical dumps", async () => {
    const offline = devices[2] as SyncDevice;
    offline.client.pause();
    expect(offline.client.status.state).toBe("paused");
    for (let i = 0; i < OFFLINE_WRITES_PER_DEVICE; i += 1) {
      for (const device of devices) {
        await device.write(`while ${offline.who.name} was away: ${device.who.name} ${i}`);
      }
    }
    expect(offline.client.status.outbox).toBe(OFFLINE_WRITES_PER_DEVICE);
    await offline.client.resume();
    await waitFor(inSync, 20_000, "sync after reconnect");

    const dumps = await Promise.all(devices.map((d) => d.projector.dump()));
    expect(dumps[1]).toBe(dumps[0]);
    expect(dumps[2]).toBe(dumps[0]);
    const facts = await devices[0]?.projector.facts();
    expect(facts).toHaveLength(
      devices.length * (ONLINE_WRITES_PER_DEVICE + OFFLINE_WRITES_PER_DEVICE) + ISOLATED_WRITES,
    );
  });

  it("checks sync with one hash per bucket: a device already in sync gets an empty need", async () => {
    const device = devices[1] as SyncDevice;
    device.client.pause();
    await device.client.resume();
    await waitFor(() => device.client.status.state === "live", 5_000, "live again");
    expect(await inSync()).toBe(true);
  });
});
