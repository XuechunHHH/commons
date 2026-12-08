// The alarm's wake logic: expiry, cleanup, and the fallback wake when
// anything throws, opening the project included.

import { describe, expect, it } from "vitest";
import { FALLBACK_WAKE_MS, runWake, type WakeTarget } from "./wake.js";

const NOW = 1_000_000;

function target(overrides: Partial<WakeTarget> = {}): WakeTarget {
  return {
    isExpired: () => false,
    expire: async () => undefined,
    cleanup: async () => undefined,
    nextWakeAt: (now) => now + 5_000,
    ...overrides,
  };
}

describe("the Worker's wake", () => {
  it("sets the project's next wake after cleanup", async () => {
    const alarms: number[] = [];
    expect(
      await runWake(
        async () => target(),
        async (at) => void alarms.push(at),
        () => NOW,
      ),
    ).toBe("woken");
    expect(alarms).toEqual([NOW + 5_000]);
  });

  it("deletes an expired project and sets no next wake", async () => {
    const alarms: number[] = [];
    let expired = false;
    const result = await runWake(
      async () =>
        target({
          isExpired: () => true,
          expire: async () => {
            expired = true;
          },
        }),
      async (at) => void alarms.push(at),
      () => NOW,
    );
    expect(result).toBe("expired");
    expect(expired).toBe(true);
    expect(alarms).toEqual([]);
  });

  it("sets a fallback wake when opening the project throws", async () => {
    const alarms: number[] = [];
    const result = await runWake(
      async () => {
        throw new Error("the stored manifest chain does not verify");
      },
      async (at) => void alarms.push(at),
      () => NOW,
    );
    expect(result).toBe("failed");
    expect(alarms).toEqual([NOW + FALLBACK_WAKE_MS]);
  });

  it("sets a fallback wake when the cleanup throws", async () => {
    const alarms: number[] = [];
    const result = await runWake(
      async () =>
        target({
          cleanup: async () => {
            throw new Error("storage error");
          },
        }),
      async (at) => void alarms.push(at),
      () => NOW,
    );
    expect(result).toBe("failed");
    expect(alarms).toEqual([NOW + FALLBACK_WAKE_MS]);
  });
});
