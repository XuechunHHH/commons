import { describe, expect, it } from "vitest";
import { ENVELOPE_VERSION, KEY_RECORD_VERSION } from "../crypto/index.js";
import { memoryStorage } from "../storage/memory.js";
import { envelopeKey, keyRecordKey, tombstoneKey } from "../storage/storage.js";
import { TEST_PROJECT } from "../test-support.js";
import { SnapshotVersionError } from "./errors.js";
import { exportEventLog, readEventLog, storeEventLog } from "./eventlog.js";
import {
  encodeRecord,
  isTombstoned,
  readSealed,
  retractKeyRecord,
  storeKeyRecord,
  storeSealed,
} from "./records.js";
import { newDevice, projectKeys, sampleHistory, sealEvent } from "./test-support.js";

async function oneSealed() {
  const device = await newDevice();
  const keys = await projectKeys();
  const [[member]] = (await sampleHistory()) as [[{ event: never; id: string }]];
  const sealed = await sealEvent(member.event, member.id, device, keys.current);
  return { sealed, id: member.id };
}

describe("retraction tombstones", () => {
  it("refuse a key record stored again after a retraction", async () => {
    const storage = memoryStorage();
    const { sealed, id } = await oneSealed();
    await storeSealed(storage, sealed);
    await retractKeyRecord(storage, id);
    expect(await isTombstoned(storage, id)).toBe(true);
    expect(await storage.get(keyRecordKey(id))).toBeUndefined();
    // By sync, by a restore of the whole sealed event, or by an import.
    expect(await storeKeyRecord(storage, id, encodeRecord(sealed.keyRecord))).toBe(false);
    await storeSealed(storage, sealed);
    await storeEventLog(storage, {
      project: TEST_PROJECT,
      entries: [{ envelope: sealed.envelope, keyRecord: sealed.keyRecord }],
    });
    expect(await storage.get(keyRecordKey(id))).toBeUndefined();
    expect((await readSealed(storage, id))?.keyRecord).toBeUndefined();
    expect(await storage.get(envelopeKey(id))).toEqual(encodeRecord(sealed.envelope));
  });

  it("hide a key record someone wrote back under the tombstone", async () => {
    const storage = memoryStorage();
    const { sealed, id } = await oneSealed();
    await storeSealed(storage, sealed);
    await retractKeyRecord(storage, id);
    await storage.put(keyRecordKey(id), encodeRecord(sealed.keyRecord));
    expect((await readSealed(storage, id))?.keyRecord).toBeUndefined();
    const log = await readEventLog(await exportEventLog(storage, TEST_PROJECT));
    expect(log.entries[0]?.keyRecord).toBeUndefined();
  });

  it("cannot be deleted", async () => {
    const storage = memoryStorage();
    const { id } = await oneSealed();
    await retractKeyRecord(storage, id);
    await expect(storage.delete(tombstoneKey(id))).rejects.toThrow(/only key records/);
  });
});

describe("storeSealed", () => {
  it("refuses records that are not validly signed or do not belong together", async () => {
    const storage = memoryStorage();
    const { sealed } = await oneSealed();
    const other = await oneSealed();
    await expect(
      storeSealed(storage, { envelope: sealed.envelope, keyRecord: other.sealed.keyRecord }),
    ).rejects.toThrow(/does not belong/);
    await expect(
      storeSealed(storage, { ...sealed, envelope: { ...sealed.envelope, author: "bob" } }),
    ).rejects.toThrow(/not validly signed/);
    expect(await storage.list("envelopes/")).toEqual([]);
  });
});

describe("readSealed", () => {
  it("refuses an envelope or key record of a version it does not read with a version error", async () => {
    const { sealed, id } = await oneSealed();
    for (const [what, v] of [
      ["envelope", ENVELOPE_VERSION + 1],
      ["key record", 1],
      ["key record", KEY_RECORD_VERSION + 1],
    ] as const) {
      const storage = memoryStorage();
      await storeSealed(storage, sealed);
      const record = what === "envelope" ? sealed.envelope : sealed.keyRecord;
      await storage.put(
        what === "envelope" ? envelopeKey(id) : keyRecordKey(id),
        encodeRecord({ ...record, v } as never),
      );
      await expect(readSealed(storage, id), `${what} v${v}`).rejects.toThrow(SnapshotVersionError);
    }
  });
});
