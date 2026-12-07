// The web app's SyncStore keeps deferred retractions in its state file, so a
// retraction that arrived before its target still decides that target after
// a reload.

import {
  createProject,
  deviceIdOf,
  formatHlc,
  generateDeviceKeys,
  generateProjectKey,
  memberIdOf,
  parseEvent,
} from "@commons/core";
import { memoryStorage } from "@commons/core/storage";
import { sealForSync } from "@commons/core/sync";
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
    expect(await reopened.deferredRetractionCount("ana")).toBe(2);
    expect(await reopened.deferredRetractionCount("bo")).toBe(1);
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

describe("SnapshotSyncStore put", () => {
  it("stores nothing when its second write fails, so sync asks again", async () => {
    const device = await generateDeviceKeys();
    const author = await memberIdOf(device.sign.publicKey);
    const id = await deviceIdOf(device.sign.publicKey);
    const { project } = await createProject(
      { admins: [id], devices: [id], invites: [] },
      device.sign,
    );
    const event = parseEvent({
      v: 1,
      kind: "TaskCreated",
      project,
      author,
      hlc: formatHlc({ ms: Date.UTC(2026, 11, 7), counter: 0, member: author }),
      body: { title: "Parser" },
    });
    const sealed = await sealForSync(event, {
      project,
      epoch: 0,
      projectKey: await generateProjectKey(),
      signer: device.sign,
    });
    const storage = memoryStorage();
    const put = storage.put.bind(storage);
    let writes = 0;
    Object.assign(storage, {
      put: async (key: string, bytes: Uint8Array) => {
        writes += 1;
        if (writes === 2) {
          throw new Error("quota");
        }
        return put(key, bytes);
      },
    });
    const store = await SnapshotSyncStore.open(storage, memoryFile());
    const item = { envelope: sealed.envelope, keyRecord: sealed.keyRecord };
    await expect(store.put(item)).rejects.toThrow("quota");
    expect(await store.get(sealed.envelope.eventId)).toBeUndefined();
    // Sync sends it again, and it is stored whole.
    expect(await store.put(item)).toBe(true);
    expect((await store.get(sealed.envelope.eventId))?.keyRecord).toBeDefined();
  });
});
