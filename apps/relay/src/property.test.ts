// Property test (LLD-04): random interleavings of writes, pauses, resumes,
// and dropped connections across three devices all end with identical dumps
// once every device is back online. Devices talk to the relay through an
// in-process link, so a run takes milliseconds.

import { MemoryProjectStorage, RelayProject } from "@commons/relay-core";
import { memoryLink, newTeam, waitFor } from "@commons/relay-core/test-support";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type SyncDevice, syncDevice } from "./test-support.js";

const DEVICES = 3;
const MAX_STEPS = 30;
const RUNS = 12;

const step = fc.oneof(
  { weight: 5, arbitrary: fc.record({ op: fc.constant("write"), device: fc.nat(DEVICES - 1) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("pause"), device: fc.nat(DEVICES - 1) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("resume"), device: fc.nat(DEVICES - 1) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("drop"), device: fc.constant(0) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("network"), device: fc.nat(1) }) },
);
const scenario = fc.array(fc.record({ step, waitMs: fc.nat(3) }), {
  minLength: 1,
  maxLength: MAX_STEPS,
});

describe("sync property", () => {
  it("ends with identical dumps after any interleaving of writes, disconnects, and reconnects", async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async (steps) => {
        const team = await newTeam();
        const relay = await RelayProject.open(team.project, new MemoryProjectStorage());
        const link = memoryLink(relay);
        const devices: SyncDevice[] = [];
        for (const who of team.devices) {
          devices.push(
            await syncDevice(team, who, {
              relayUrl: "ws://memory.invalid",
              socket: link.factory,
              reconnectInitialMs: 2,
              reconnectMaxMs: 20,
            }),
          );
        }
        try {
          for (const device of devices) {
            await device.client.start();
          }
          let written = 0;
          for (const [index, { step: next, waitMs }] of steps.entries()) {
            const device = devices[next.device] as SyncDevice;
            switch (next.op) {
              case "write":
                await device.write(`step ${index}`);
                written += 1;
                break;
              case "pause":
                device.client.pause();
                break;
              case "resume":
                await device.client.resume();
                break;
              case "drop":
                link.dropAll();
                break;
              case "network":
                link.offline(next.device === 0);
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, waitMs));
          }
          link.offline(false);
          for (const device of devices) {
            await device.client.resume();
          }
          const settled = async () => {
            const expected = JSON.stringify(await relay.bucketHashes());
            for (const device of devices) {
              if (device.client.status.outbox > 0) {
                return false;
              }
              if (JSON.stringify(await device.client.bucketHashes()) !== expected) {
                return false;
              }
            }
            return true;
          };
          await waitFor(settled, 10_000, "every device in sync");
          expect(relay.eventCount).toBe(written);
          const dumps = await Promise.all(devices.map((d) => d.projector.dump()));
          expect(new Set(dumps).size).toBe(1);
        } finally {
          for (const device of devices) {
            device.client.stop();
          }
        }
      }),
      { numRuns: RUNS },
    );
  });
});
