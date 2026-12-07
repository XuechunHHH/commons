// The web app's SyncStore keeps deferred retractions in its state file, so a
// retraction that arrived before its target still decides that target after
// a reload.

import { memoryStorage } from "@commons/core/storage";
import { describe, expect, it } from "vitest";
import { SnapshotSyncStore, type StateFile, SyncStateError } from "./syncStore";

function memoryFile(): StateFile & { text: string | undefined } {
  const file = {
    text: undefined as string | undefined,
    read: async () => file.text,
    write: async (text: string) => {
      file.text = text;
    },
  };
  return file;
}

describe("SnapshotSyncStore deferred retractions", () => {
  it("keeps them across a reopen, and clears only the target asked for", async () => {
    const storage = memoryStorage();
    const file = memoryFile();
    const store = await SnapshotSyncStore.open(storage, file);
    await store.deferRetraction("target-a", { kind: "FactAdded", author: "ana" });
    await store.deferRetraction("target-a", { kind: "DecisionMade", author: "bo" });
    await store.deferRetraction("target-b", { kind: "FactAdded", author: "ana" });

    const reopened = await SnapshotSyncStore.open(storage, file);
    expect(await reopened.deferredRetractions("target-a")).toEqual([
      { kind: "FactAdded", author: "ana" },
      { kind: "DecisionMade", author: "bo" },
    ]);
    await reopened.clearDeferredRetractions("target-a");

    const again = await SnapshotSyncStore.open(storage, file);
    expect(await again.deferredRetractions("target-a")).toEqual([]);
    expect(await again.deferredRetractions("target-b")).toEqual([
      { kind: "FactAdded", author: "ana" },
    ]);
  });

  it("opens a state file written before deferrals, and refuses a bad one", async () => {
    const file = memoryFile();
    file.text = JSON.stringify({ v: 1, outbox: [], held: [], pendingRetracts: [], manifests: [] });
    const store = await SnapshotSyncStore.open(memoryStorage(), file);
    expect(await store.deferredRetractions("x")).toEqual([]);
    file.text = JSON.stringify({
      v: 1,
      outbox: [],
      held: [],
      pendingRetracts: [],
      manifests: [],
      deferred: [],
    });
    await expect(SnapshotSyncStore.open(memoryStorage(), file)).rejects.toThrow(SyncStateError);
  });
});
