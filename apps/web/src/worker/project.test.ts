import { GraphStoreError } from "@commons/core";
import { describe, expect, it } from "vitest";
import { retryOutdated, WRITE_ATTEMPTS } from "./project";

function failing(times: number, message: string) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    work: async () => {
      calls++;
      if (calls <= times) {
        throw new GraphStoreError(message);
      }
      return "done";
    },
  };
}

describe("retryOutdated", () => {
  it("retries Relate's Outdated conflict until a try succeeds", async () => {
    const run = failing(WRITE_ATTEMPTS - 1, "Neo.TransientError.Transaction.Outdated");
    await expect(retryOutdated(run.work)).resolves.toBe("done");
    expect(run.calls).toBe(WRITE_ATTEMPTS);
  });

  it("gives up after WRITE_ATTEMPTS tries", async () => {
    const run = failing(WRITE_ATTEMPTS, "Neo.TransientError.Transaction.Outdated");
    await expect(retryOutdated(run.work)).rejects.toThrow("Outdated");
    expect(run.calls).toBe(WRITE_ATTEMPTS);
  });

  it("never retries any other error", async () => {
    const run = failing(1, "disk full");
    await expect(retryOutdated(run.work)).rejects.toThrow("disk full");
    expect(run.calls).toBe(1);
  });
});
