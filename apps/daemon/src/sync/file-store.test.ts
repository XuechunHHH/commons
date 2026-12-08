// The file sync store keeps everything across a reopen, removes a retracted
// key record from disk, and keeps the invite ledger.

import { appendFile, chmod, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Envelope, KeyRecord } from "@commons/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { temporaryHome } from "../test-support.js";
import { FileSyncStore } from "./file-store.js";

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
    for (const file of ["envelopes.jsonl", "state.json", "manifests.json"]) {
      expect((await stat(join(dir, file))).mode & 0o777).toBe(0o600);
    }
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

  // A read-only folder stops neither root nor Windows, so the test needs neither.
  const canMakeReadOnly = process.platform !== "win32" && process.getuid?.() !== 0;

  it.runIf(canMakeReadOnly)(
    "keeps memory as before the retract when saving it fails, so a retry retracts",
    async () => {
      const store = await FileSyncStore.open(dir);
      await store.put({ envelope: envelope("a"), keyRecord: keyRecord("a") });
      // A folder this process cannot write to, as a full or failing disk would be.
      await chmod(dir, 0o500);
      try {
        await expect(store.retract("a")).rejects.toThrow();
      } finally {
        await chmod(dir, 0o700);
      }
      expect(await store.get("a")).toEqual({ envelope: envelope("a"), keyRecord: keyRecord("a") });
      expect(await store.isRetracted("a")).toBe(false);
      expect(await store.pendingRetracts()).toEqual([]);
      await store.retract("a");
      const reopened = await FileSyncStore.open(dir);
      expect(await reopened.isRetracted("a")).toBe(true);
      expect(await reopened.get("a")).toEqual({ envelope: envelope("a") });
    },
  );

  it("keeps the invite ledger, so the lowest event ID still wins after a restart", async () => {
    const store = await FileSyncStore.open(dir);
    const ledger = await store.ledger();
    ledger.record("invite-key", "b-event", 2);
    ledger.record("invite-key", "a-event", 3);
    // Core's record() is synchronous, so its writes are not awaited; wait for them here.
    await ledger.flushed();
    const again = await (await FileSyncStore.open(dir)).ledger();
    expect((await stat(join(dir, "invites.json"))).mode & 0o777).toBe(0o600);
    // The epoch of the first spend is kept too.
    expect(again.spentIn("invite-key")).toBe(2);
    expect(again.spend("invite-key")).toEqual({
      invite: "invite-key",
      winner: "a-event",
      losers: ["b-event"],
    });
  });

  it("opens after a crash tore the last line, and drops a key record a crash left behind", async () => {
    const store = await FileSyncStore.open(dir);
    await store.put({ envelope: envelope("a"), keyRecord: keyRecord("a") });
    await store.put({ envelope: envelope("b"), keyRecord: keyRecord("b") });
    // A retraction whose rewrite of the log never ran, then half an append.
    await store.retract("b");
    await appendFile(
      join(dir, "envelopes.jsonl"),
      `${JSON.stringify({ e: envelope("b"), k: keyRecord("b") })}\n{"e":{"eventId":"c`,
    );
    const reopened = await FileSyncStore.open(dir);
    expect((await reopened.list()).map((item) => item.envelope.eventId).sort()).toEqual(["a", "b"]);
    expect(await reopened.get("b")).toEqual({ envelope: envelope("b") });
    const text = await readFile(join(dir, "envelopes.jsonl"), "utf8");
    expect(text).not.toContain("secret-of-b");
    expect(text).not.toContain('"c');
    // A bad line before the end is damage, not a torn append.
    await appendFile(
      join(dir, "envelopes.jsonl"),
      `not json\n${JSON.stringify({ e: envelope("d") })}\n`,
    );
    await expect(FileSyncStore.open(dir)).rejects.toThrow(SyntaxError);
  });

  it("drops a torn last line alone, and keeps its event ID until it is sealed again", async () => {
    const torn = "a".repeat(64);
    const store = await FileSyncStore.open(dir);
    await store.put({ envelope: envelope("b") });
    expect(store.resealPending).toBeUndefined();
    await appendFile(join(dir, "envelopes.jsonl"), `{"e":{"eventId":"${torn}","auth`);
    const reopened = await FileSyncStore.open(dir);
    expect(reopened.resealPending).toBe(torn);
    expect((await reopened.list()).map((item) => item.envelope.eventId)).toEqual(["b"]);
    // The log is rewritten without the torn line, but the ID survives another
    // restart until sync seals the event again.
    const again = await FileSyncStore.open(dir);
    expect(again.resealPending).toBe(torn);
    await again.resealed();
    expect((await FileSyncStore.open(dir)).resealPending).toBeUndefined();
  });

  it("keeps refused envelopes across a reopen, until they are forgotten", async () => {
    const store = await FileSyncStore.open(dir);
    await store.refuse({ eventId: "a", author: "ana", until: 1_000 });
    await store.refuse({ eventId: "b", author: "bo", until: 2_000 });
    await store.forgetRefusal("a");
    const reopened = await FileSyncStore.open(dir);
    expect(await reopened.refusals()).toEqual([{ eventId: "b", author: "bo", until: 2_000 }]);
  });

  it("counts each author's deferred retractions across a reopen", async () => {
    const store = await FileSyncStore.open(dir);
    await store.deferRetraction("t1", { kind: "FactAdded", author: "ana" });
    await store.deferRetraction("t2", { kind: "TaskCreated", author: "ana" });
    await store.deferRetraction("t2", { kind: "TaskCreated", author: "bo" });
    const reopened = await FileSyncStore.open(dir);
    expect(await reopened.deferredRetractionCount("ana")).toBe(2);
    expect(await reopened.deferredRetractionCount("bo")).toBe(1);
  });
});
