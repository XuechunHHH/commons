// The file sync store keeps everything across a reopen, removes a retracted
// key record from disk, and keeps the invite ledger.

import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Envelope, KeyRecord } from "@commons/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { temporaryHome } from "../test-support.js";
import { FileSyncStore, type PersistentInviteLedger } from "./file-store.js";

// The store checks nothing in an envelope but its event ID.
function envelope(id: string): Envelope {
  return { eventId: id, author: "ana", device: "d" } as unknown as Envelope;
}

function keyRecord(id: string): KeyRecord {
  return { eventId: id, wrapped: `secret-of-${id}` } as unknown as KeyRecord;
}

let dir: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  const made = await temporaryHome();
  cleanup = made.cleanup;
  dir = join(made.home.root, "sync");
});

afterEach(() => cleanup());

describe("FileSyncStore", () => {
  it("keeps envelopes, key records, the outbox, held events, and manifests across a reopen", async () => {
    const store = await FileSyncStore.open(dir);
    expect(await store.put({ envelope: envelope("a"), keyRecord: keyRecord("a") })).toBe(true);
    expect(await store.put({ envelope: envelope("a") })).toBe(false);
    await store.put({ envelope: envelope("b") });
    expect(await store.putKeyRecord("b", keyRecord("b"))).toBe(true);
    expect(await store.putKeyRecord("b", keyRecord("b"))).toBe(false);
    await store.addToOutbox("a");
    await store.hold("b");
    await store.appendManifest({ version: 1 });
    await store.appendManifest({ version: 2 });

    const reopened = await FileSyncStore.open(dir);
    expect(await reopened.get("a")).toEqual({ envelope: envelope("a"), keyRecord: keyRecord("a") });
    expect(await reopened.get("b")).toEqual({ envelope: envelope("b"), keyRecord: keyRecord("b") });
    expect(await reopened.outbox()).toEqual(["a"]);
    expect(await reopened.held()).toEqual(["b"]);
    expect(await reopened.manifests()).toEqual([{ version: 1 }, { version: 2 }]);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, "envelopes.jsonl"))).mode & 0o777).toBe(0o600);
  });

  it("removes a retracted key record from disk, and refuses it when it comes back", async () => {
    const store = await FileSyncStore.open(dir);
    await store.put({ envelope: envelope("a"), keyRecord: keyRecord("a") });
    await store.retract("a");
    expect(await store.get("a")).toEqual({ envelope: envelope("a") });
    expect(await readFile(join(dir, "envelopes.jsonl"), "utf8")).not.toContain("secret-of-a");
    expect(await store.putKeyRecord("a", keyRecord("a"))).toBe(false);

    const reopened = await FileSyncStore.open(dir);
    expect(await reopened.isRetracted("a")).toBe(true);
    expect(await reopened.pendingRetracts()).toEqual(["a"]);
    expect(await reopened.get("a")).toEqual({ envelope: envelope("a") });
    await reopened.removePendingRetract("a");
    expect(await (await FileSyncStore.open(dir)).pendingRetracts()).toEqual([]);
  });

  it("keeps the invite ledger, so the lowest event ID still wins after a restart", async () => {
    const store = await FileSyncStore.open(dir);
    const ledger = (await store.ledger()) as PersistentInviteLedger;
    ledger.record("invite-key", "b-event", 2);
    ledger.record("invite-key", "a-event", 3);
    // Core's record() is synchronous, so its writes are not awaited; wait for them here.
    await ledger.flushed();
    const again = await (await FileSyncStore.open(dir)).ledger();
    // The epoch of the first spend is kept too.
    expect(again.spentIn("invite-key")).toBe(2);
    expect(again.spend("invite-key")).toEqual({
      invite: "invite-key",
      winner: "a-event",
      losers: ["b-event"],
    });
  });
});
