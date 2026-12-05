// Envelopes and key records in snapshot storage. Both arrive already sealed
// by LLD-05: this code never sees readable event data. An envelope is stored
// once, under its event ID, and never changes.
//
// Retraction writes a tombstone at `retracted/<eventId>`, then deletes the
// key record. The envelope stays, so it still hashes and every manifest
// still checks out, but the event can no longer be decrypted, and the
// tombstone makes every later attempt to store its key record (by sync, an
// import, or a restore) a no-op, so a retracted event never comes back.

import { canonicalJson } from "../canonical.js";
import {
  ENVELOPE_VERSION,
  type Envelope,
  KEY_RECORD_VERSION,
  type KeyRecord,
  parseEnvelope,
  parseKeyRecord,
  type SealedEnvelope,
  verifyEnvelopeSignature,
  verifyKeyRecord,
} from "../crypto/index.js";
import {
  envelopeKey,
  keyRecordKey,
  putOnce,
  type SnapshotStorage,
  tombstoneKey,
} from "../storage/storage.js";
import { checkSnapshotVersion, SnapshotIntegrityError } from "./errors.js";
import { assertEventId as checkEventId } from "./merkle.js";

const UTF8 = new TextEncoder();
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });

/** The stored form of an envelope or key record: its canonical JSON. */
export function encodeRecord(record: Envelope | KeyRecord): Uint8Array {
  return UTF8.encode(canonicalJson(record));
}

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

/**
 * Stores a sealed envelope under its event ID, unless the same bytes are
 * already there. Returns whether it wrote, so a quiet hour writes nothing.
 * Throws SnapshotIntegrityError if a different envelope already holds the
 * event's slot, rather than keeping one silently. The bytes are not checked
 * here; `storeSealed` checks them.
 */
export async function storeEnvelope(
  storage: SnapshotStorage,
  eventId: string,
  sealed: Uint8Array,
): Promise<boolean> {
  checkEventId(eventId);
  const key = envelopeKey(eventId);
  const existing = await storage.get(key);
  if (existing !== undefined) {
    if (!sameBytes(existing, sealed)) {
      throw new SnapshotIntegrityError(`another envelope already holds the slot of ${eventId}`);
    }
    return false;
  }
  return putOnce(storage, key, sealed);
}

/** Whether the event was retracted in this storage: it has a tombstone. */
export async function isTombstoned(storage: SnapshotStorage, eventId: string): Promise<boolean> {
  checkEventId(eventId);
  return (await storage.get(tombstoneKey(eventId))) !== undefined;
}

/**
 * Stores an event's sealed key record, unless one is already there or the
 * event was retracted. Returns whether it wrote.
 */
export async function storeKeyRecord(
  storage: SnapshotStorage,
  eventId: string,
  sealed: Uint8Array,
): Promise<boolean> {
  if (await isTombstoned(storage, eventId)) {
    return false;
  }
  const written = await putOnce(storage, keyRecordKey(eventId), sealed);
  // A retraction that ran between the check and the write wins.
  if (written && (await isTombstoned(storage, eventId))) {
    await storage.delete(keyRecordKey(eventId));
    return false;
  }
  return written;
}

/**
 * Retracts an event in storage: writes its tombstone first, so no key record
 * can be stored after this starts, then deletes its key record. Keeps its
 * envelope.
 */
export async function retractKeyRecord(storage: SnapshotStorage, eventId: string): Promise<void> {
  checkEventId(eventId);
  await putOnce(storage, tombstoneKey(eventId), new Uint8Array());
  await storage.delete(keyRecordKey(eventId));
}

/**
 * Stores an event sealed by LLD-05's `sealEnvelope`: its envelope and its key
 * record, each written once, after checking both signatures and that they
 * belong together. The key record is not stored if the event was retracted.
 * Returns whether the envelope was new.
 */
export async function storeSealed(
  storage: SnapshotStorage,
  sealed: SealedEnvelope,
): Promise<boolean> {
  const { envelope, keyRecord } = sealed;
  if (
    keyRecord.eventId !== envelope.eventId ||
    keyRecord.epoch !== envelope.epoch ||
    keyRecord.keyId !== envelope.keyId ||
    keyRecord.device !== envelope.device
  ) {
    throw new SnapshotIntegrityError("the key record does not belong to the envelope");
  }
  if (
    !(await verifyEnvelopeSignature(envelope)) ||
    !(await verifyKeyRecord(keyRecord, envelope.project))
  ) {
    throw new SnapshotIntegrityError("the envelope or key record is not validly signed");
  }
  const written = await storeEnvelope(storage, envelope.eventId, encodeRecord(envelope));
  await storeKeyRecord(storage, envelope.eventId, encodeRecord(keyRecord));
  return written;
}

/** An event's envelope from storage, and its key record unless it was retracted. */
export type StoredSealed = { envelope: Envelope; keyRecord: KeyRecord | undefined };

async function parseStored<T>(
  bytes: Uint8Array,
  what: string,
  version: number,
  parse: (value: unknown) => Promise<T>,
): Promise<T> {
  let value: unknown;
  try {
    value = JSON.parse(UTF8_STRICT.decode(bytes));
  } catch {
    throw new SnapshotIntegrityError(`${what} in storage is not valid`);
  }
  checkSnapshotVersion(value, version, `${what} in storage`);
  try {
    return await parse(value);
  } catch {
    throw new SnapshotIntegrityError(`${what} in storage is not valid`);
  }
}

/**
 * Reads an event's envelope and key record, checking their shapes and that
 * both name `eventId`. Returns undefined if there is no envelope. The key
 * record is left out if the event has a tombstone. A missing key record
 * means the event was retracted, or that someone deleted it; the caller
 * decides which (see `openSnapshot`).
 */
export async function readSealed(
  storage: SnapshotStorage,
  eventId: string,
): Promise<StoredSealed | undefined> {
  checkEventId(eventId);
  const envelopeBytes = await storage.get(envelopeKey(eventId));
  if (envelopeBytes === undefined) {
    return undefined;
  }
  const envelope = await parseStored(
    envelopeBytes,
    `the envelope of ${eventId}`,
    ENVELOPE_VERSION,
    parseEnvelope,
  );
  const keyBytes = (await isTombstoned(storage, eventId))
    ? undefined
    : await storage.get(keyRecordKey(eventId));
  const keyRecord =
    keyBytes === undefined
      ? undefined
      : await parseStored(
          keyBytes,
          `the key record of ${eventId}`,
          KEY_RECORD_VERSION,
          parseKeyRecord,
        );
  if (envelope.eventId !== eventId || (keyRecord !== undefined && keyRecord.eventId !== eventId)) {
    throw new SnapshotIntegrityError(`the records stored for ${eventId} name another event`);
  }
  return { envelope, keyRecord };
}
