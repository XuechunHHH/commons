import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonical.js";
import { cryptoPrimitives, sealEnvelope } from "../crypto/index.js";
import { eventIdText } from "../events.js";
import { memoryStorage } from "../storage/memory.js";
import { keyRecordKey } from "../storage/storage.js";
import {
  makeEventWithId,
  openTestProjector,
  STORE_BUILDS,
  TEST_CREATOR,
  TEST_EPOCH_MS,
  TEST_PROJECT,
} from "../test-support.js";
import { SnapshotIntegrityError } from "./errors.js";
import {
  EVENT_LOG_VERSION,
  EventLogFormatError,
  EventLogVersionError,
  exportEventLog,
  importEventLog,
  MAX_EVENT_LOG_BYTES,
  readEventLog,
} from "./eventlog.js";
import { fromHex } from "./hash.js";
import { isTombstoned, retractKeyRecord, storeSealed } from "./records.js";
import { newDevice, projectKeys, sampleHistory, sealEvent } from "./test-support.js";

const UTF8 = new TextEncoder();
const DECODE = new TextDecoder();

// A storage holding the sample history, sealed by one device, with the fact retracted.
async function sealedProject() {
  const device = await newDevice();
  const keys = await projectKeys();
  const storage = memoryStorage();
  const events = (await sampleHistory()).flat();
  for (const { event, id } of events) {
    await storeSealed(storage, await sealEvent(event, id, device, keys.current));
  }
  const fact = events[1];
  if (fact === undefined) {
    throw new Error("no fact");
  }
  await retractKeyRecord(storage, fact.id);
  return { device, keys, storage, events, fact };
}

const lines = (bytes: Uint8Array) => DECODE.decode(bytes).trimEnd().split("\n");
const file = (rows: string[]) => UTF8.encode(`${rows.join("\n")}\n`);

describe.each(STORE_BUILDS)("export and import of a .commons file on $name", ({ open }) => {
  it("export then import gives an identical dump", async () => {
    const { device, keys, storage, events, fact } = await sealedProject();
    const live = await openTestProjector(open());
    await live.apply(events.filter((e) => e.id !== fact.id).map((e) => e.event));

    const bytes = await exportEventLog(storage, TEST_PROJECT);
    const imported = await openTestProjector(open());
    const result = await importEventLog({
      bytes,
      project: TEST_PROJECT,
      creator: TEST_CREATOR,
      projectKeyFor: keys.projectKeyFor,
      isAuthorDevice: (_author, d) => (d === device.device ? "device" : false),
      target: imported,
    });
    expect(result.retracted).toEqual([fact.id]);
    expect(await imported.dump()).toBe(await live.dump());
    // A second export of the imported copy gives the same bytes.
    const again = memoryStorage();
    await importEventLog({
      bytes,
      project: TEST_PROJECT,
      creator: TEST_CREATOR,
      projectKeyFor: keys.projectKeyFor,
      isAuthorDevice: (_author, d) => (d === device.device ? "device" : false),
      target: await openTestProjector(open()),
      storage: again,
    });
    expect(await exportEventLog(again, TEST_PROJECT)).toEqual(bytes);
  });
});

describe("the .commons format", () => {
  it("holds only sealed records, never readable event text", async () => {
    const { storage } = await sealedProject();
    const text = DECODE.decode(await exportEventLog(storage, TEST_PROJECT));
    expect(text).not.toContain("Stripe");
    expect(text).not.toContain("Adyen");
    expect(lines(UTF8.encode(text))[0]).toBe(
      canonicalJson({ format: "commons-event-log", project: TEST_PROJECT, v: EVENT_LOG_VERSION }),
    );
  });

  it("still imports the committed version 2 file", async () => {
    // Stored as hex, so random base64url in the ciphertext never looks like a secret to a scanner.
    const hex = readFileSync(
      new URL("./fixtures/event-log-v2.commons.hex", import.meta.url),
      "utf8",
    );
    const bytes = fromHex(hex.trim());
    const fixture = JSON.parse(
      readFileSync(new URL("./fixtures/event-log-v2.keys.json", import.meta.url), "utf8"),
    ) as { projectKey: string; device: string; eventIds: string[]; retracted: string[] };
    const projectKey = (await cryptoPrimitives()).fromBase64Url(fixture.projectKey);
    const target = await openTestProjector();
    const result = await importEventLog({
      bytes,
      project: TEST_PROJECT,
      creator: TEST_CREATOR,
      // openEnvelope checks the key ID against the key itself.
      projectKeyFor: (epoch) => (epoch === 0 ? projectKey : undefined),
      isAuthorDevice: (_author, device) => (device === fixture.device ? "device" : false),
      target,
    });
    expect(result.retracted).toEqual(fixture.retracted);
    const applied = result.outcomes.filter((o) => o.status === "applied").map((o) => o.id);
    expect([...applied, ...result.retracted].sort()).toEqual(fixture.eventIds);
    expect(await target.currentDecisions()).toHaveLength(1);
  });

  it("refuses a file from a newer version, or one that is not an event log", async () => {
    const { storage } = await sealedProject();
    const rows = lines(await exportEventLog(storage, TEST_PROJECT));
    const header = (fields: object) => canonicalJson(fields);
    const newer = file([
      header({ format: "commons-event-log", project: TEST_PROJECT, v: EVENT_LOG_VERSION + 1 }),
      ...rows.slice(1),
    ]);
    await expect(readEventLog(newer)).rejects.toThrow(EventLogVersionError);
    // Version 1 files hold key records wrapped with the project key itself.
    const older = file([
      header({ format: "commons-event-log", project: TEST_PROJECT, v: 1 }),
      ...rows.slice(1),
    ]);
    await expect(readEventLog(older)).rejects.toThrow(/older Commons/);
    for (const bad of [
      new Uint8Array(),
      UTF8.encode("hello\n"),
      file([header({ format: "something-else", project: TEST_PROJECT, v: EVENT_LOG_VERSION })]),
      file([
        header({
          format: "commons-event-log",
          project: TEST_PROJECT,
          v: EVENT_LOG_VERSION,
          extra: 1,
        }),
      ]),
      Uint8Array.of(0xff, 0x0a),
      UTF8.encode(rows.join("\n")),
    ]) {
      await expect(readEventLog(bad)).rejects.toThrow(EventLogFormatError);
    }
    await expect(readEventLog(new Uint8Array(MAX_EVENT_LOG_BYTES + 1))).rejects.toThrow(
      /larger than/,
    );
  });

  it("refuses records of another project, repeated events, or a key record of another event", async () => {
    const { storage } = await sealedProject();
    const rows = lines(await exportEventLog(storage, TEST_PROJECT));
    const [header, first = "", second = ""] = rows;
    const otherHeader = canonicalJson({
      format: "commons-event-log",
      project: "other",
      v: EVENT_LOG_VERSION,
    });
    await expect(readEventLog(file([otherHeader, ...rows.slice(1)]))).rejects.toThrow(
      /another project/,
    );
    await expect(readEventLog(file([header as string, first, first]))).rejects.toThrow(/repeats/);
    const a = JSON.parse(first);
    const b = JSON.parse(second);
    const mixed = canonicalJson({ envelope: a.envelope, keyRecord: b.keyRecord ?? a.keyRecord });
    if (b.keyRecord !== undefined) {
      await expect(readEventLog(file([header as string, mixed]))).rejects.toThrow(
        /key record of another event/,
      );
    }
  });

  it("refuses a file where a key record is missing and the event was not retracted", async () => {
    const { device, keys, storage, events } = await sealedProject();
    const decision = events[4];
    if (decision === undefined) {
      throw new Error("no decision");
    }
    await retractKeyRecord(storage, decision.id);
    await expect(
      importEventLog({
        bytes: await exportEventLog(storage, TEST_PROJECT),
        project: TEST_PROJECT,
        creator: TEST_CREATOR,
        projectKeyFor: keys.projectKeyFor,
        isAuthorDevice: (_author, d) => (d === device.device ? "device" : false),
        target: await openTestProjector(),
      }),
    ).rejects.toThrow(SnapshotIntegrityError);
  });

  it("refuses an event signed by a device that is not the author's", async () => {
    const { keys, storage } = await sealedProject();
    const stranger = await newDevice();
    await expect(
      importEventLog({
        bytes: await exportEventLog(storage, TEST_PROJECT),
        project: TEST_PROJECT,
        creator: TEST_CREATOR,
        projectKeyFor: keys.projectKeyFor,
        isAuthorDevice: (_author, d) => (d === stranger.device ? "device" : false),
        target: await openTestProjector(),
      }),
    ).rejects.toThrow(/does not open/);
  });

  it("leaves the caller's storage untouched when a file squats a real event's slot", async () => {
    const { device, keys, events } = await sealedProject();
    const [member, , decision] = events;
    if (member === undefined || decision === undefined) {
      throw new Error("no events");
    }
    // A stranger seals other bytes under the decision's public event ID.
    const stranger = await newDevice();
    const junk = await sealEnvelope({
      eventBytes: UTF8.encode(eventIdText(member.event)),
      eventId: decision.id,
      project: TEST_PROJECT,
      epoch: 0,
      author: "ana",
      signer: stranger.keys.sign,
      projectKey: keys.current.key,
    });
    const bytes = file([
      canonicalJson({ format: "commons-event-log", project: TEST_PROJECT, v: EVENT_LOG_VERSION }),
      canonicalJson({ envelope: junk.envelope, keyRecord: junk.keyRecord }),
    ]);
    const victim = memoryStorage();
    await expect(
      importEventLog({
        bytes,
        project: TEST_PROJECT,
        creator: TEST_CREATOR,
        projectKeyFor: keys.projectKeyFor,
        isAuthorDevice: () => "device",
        target: await openTestProjector(),
        storage: victim,
      }),
    ).rejects.toThrow(SnapshotIntegrityError);
    expect(await victim.list("envelopes/")).toEqual([]);
    expect(await victim.list("keys/")).toEqual([]);
    // The real event still stores.
    expect(
      await storeSealed(victim, await sealEvent(decision.event, decision.id, device, keys.current)),
    ).toBe(true);
  });

  it("does not let a member's retraction of someone else's event excuse a missing key record", async () => {
    const ana = await newDevice();
    const bob = await newDevice();
    const keys = await projectKeys();
    const storage = memoryStorage();
    const events = (await sampleHistory()).flat().filter((e) => e.event.kind !== "Retracted");
    for (const { event, id } of events) {
      await storeSealed(storage, await sealEvent(event, id, ana, keys.current));
    }
    const fact = events[1] as { id: string };
    const bobs = await makeEventWithId(
      "MemberAdded",
      { member: "bob", name: "Bob" },
      { author: "bob", ms: TEST_EPOCH_MS + 3 },
    );
    const retraction = await makeEventWithId(
      "Retracted",
      { target: fact.id, targetKind: "FactAdded", reason: "Not mine" },
      { author: "bob", ms: TEST_EPOCH_MS + 4 },
    );
    for (const e of [bobs, retraction]) {
      await storeSealed(storage, await sealEvent(e.event, e.id, bob, keys.current));
    }
    // The key record is removed without a tombstone, as tampering would.
    await storage.delete(keyRecordKey(fact.id));
    const victim = memoryStorage();
    await expect(
      importEventLog({
        bytes: await exportEventLog(storage, TEST_PROJECT),
        project: TEST_PROJECT,
        creator: TEST_CREATOR,
        projectKeyFor: keys.projectKeyFor,
        isAuthorDevice: () => "device",
        target: await openTestProjector(),
        storage: victim,
      }),
    ).rejects.toThrow(/was not retracted/);
    expect(await victim.list("envelopes/")).toEqual([]);
    expect(await victim.list("retracted/")).toEqual([]);
  });

  it("never keeps the key record of an event the file retracts, even if the file carries it", async () => {
    const device = await newDevice();
    const keys = await projectKeys();
    const storage = memoryStorage();
    const events = (await sampleHistory()).flat();
    for (const { event, id } of events) {
      await storeSealed(storage, await sealEvent(event, id, device, keys.current));
    }
    // The Retracted event is here, but this storage never deleted the key record.
    const fact = events[1] as { id: string };
    expect(await storage.get(keyRecordKey(fact.id))).toBeDefined();
    const victim = memoryStorage();
    const result = await importEventLog({
      bytes: await exportEventLog(storage, TEST_PROJECT),
      project: TEST_PROJECT,
      creator: TEST_CREATOR,
      projectKeyFor: keys.projectKeyFor,
      isAuthorDevice: (_author, d) => (d === device.device ? "device" : false),
      target: await openTestProjector(),
      storage: victim,
    });
    expect(result.retracted).toEqual([fact.id]);
    expect(await isTombstoned(victim, fact.id)).toBe(true);
    expect(await victim.get(keyRecordKey(fact.id))).toBeUndefined();
    const again = await readEventLog(await exportEventLog(victim, TEST_PROJECT));
    expect(again.entries.find((e) => e.envelope.eventId === fact.id)?.keyRecord).toBeUndefined();
  });
});
