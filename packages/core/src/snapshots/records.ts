// Envelopes and key records in snapshot storage. Both arrive already sealed
// by LLD-05: this code never sees readable event data. An envelope is stored
// once, under its event ID, and never changes. Retraction deletes only the
// key record, so the envelope still hashes and every manifest still checks
// out, but the event can no longer be decrypted.

import { EVENT_ID_PATTERN } from "../ids.js";
import { envelopeKey, keyRecordKey, putOnce, type SnapshotStorage } from "../storage/storage.js";
import { EventIdError } from "./merkle.js";

function checkEventId(eventId: string): void {
  if (!EVENT_ID_PATTERN.test(eventId)) {
    throw new EventIdError(`not an event ID: ${JSON.stringify(eventId)}`);
  }
}

/**
 * Stores a sealed envelope under its event ID, unless one is already there.
 * Returns whether it wrote, so a quiet hour writes nothing.
 */
export function storeEnvelope(
  storage: SnapshotStorage,
  eventId: string,
  sealed: Uint8Array,
): Promise<boolean> {
  checkEventId(eventId);
  return putOnce(storage, envelopeKey(eventId), sealed);
}

/** Stores an event's sealed key record, unless one is already there. Returns whether it wrote. */
export function storeKeyRecord(
  storage: SnapshotStorage,
  eventId: string,
  sealed: Uint8Array,
): Promise<boolean> {
  checkEventId(eventId);
  return putOnce(storage, keyRecordKey(eventId), sealed);
}

/** Retracts an event in storage: deletes its key record and keeps its envelope. */
export function retractKeyRecord(storage: SnapshotStorage, eventId: string): Promise<void> {
  checkEventId(eventId);
  return storage.delete(keyRecordKey(eventId));
}
