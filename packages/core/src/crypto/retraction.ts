// Retraction deletes an event's key record and its local plaintext, and
// remembers that it did. The envelope stays, so its hash and every snapshot
// chain that includes it still verify, but no one can decrypt it again
// unless they already saved the key record or the plaintext. Anyone who
// already read the event has seen it; the app must say so.
//
// A key record that comes back by sync after a retraction is refused, because
// the store keeps a tombstone for every retracted event.

import { CryptoVerifyError } from "./bytes.js";
import {
  decodeEnvelope,
  type KeyRecord,
  parseKeyRecord,
  verifyEnvelopeSignature,
  verifyKeyRecord,
} from "./envelope.js";
import { checkProjectId } from "./validate.js";

/** Anything that holds data for an event and can drop it: key records, plaintext caches. */
export interface RetractableStore {
  deleteEvent(eventId: string): Promise<void> | void;
}

/** Where key records live, apart from envelopes. */
export interface KeyRecordStore extends RetractableStore {
  /**
   * Stores a key record for its envelope. Returns false, and stores nothing,
   * if the event was retracted or a record for it is already stored: the
   * first valid record wins. Throws `CryptoVerifyError` if the record is not
   * signed by the envelope's device or does not match the envelope.
   */
  put(record: unknown, envelope: unknown): Promise<boolean>;
  get(eventId: string): Promise<KeyRecord | undefined>;
  isRetracted(eventId: string): Promise<boolean>;
}

/** Keeps key records and tombstones in memory, for one project. */
export class InMemoryKeyRecordStore implements KeyRecordStore {
  readonly #project: string;
  readonly #records = new Map<string, KeyRecord>();
  readonly #tombstones = new Set<string>();

  constructor(project: string) {
    this.#project = checkProjectId(project);
  }

  async put(value: unknown, envelopeValue: unknown): Promise<boolean> {
    const record = await parseKeyRecord(value);
    const { envelope } = await decodeEnvelope(envelopeValue);
    if (
      envelope.project !== this.#project ||
      record.eventId !== envelope.eventId ||
      record.epoch !== envelope.epoch ||
      record.keyId !== envelope.keyId ||
      record.device !== envelope.device
    ) {
      throw new CryptoVerifyError("key record does not match the envelope");
    }
    if (
      !(await verifyEnvelopeSignature(envelope)) ||
      !(await verifyKeyRecord(record, this.#project))
    ) {
      throw new CryptoVerifyError("key record or envelope signature does not verify");
    }
    // No await below this line, so the first of two concurrent puts wins.
    if (this.#tombstones.has(record.eventId) || this.#records.has(record.eventId)) {
      return false;
    }
    this.#records.set(record.eventId, record);
    return true;
  }

  async get(eventId: string): Promise<KeyRecord | undefined> {
    return this.#records.get(eventId);
  }

  async isRetracted(eventId: string): Promise<boolean> {
    return this.#tombstones.has(eventId);
  }

  deleteEvent(eventId: string): void {
    this.#tombstones.add(eventId);
    this.#records.delete(eventId);
  }
}

/**
 * Applies a `Retracted { eventId }` to every local store: key records and any
 * store of decrypted events. Deletes from all of them even if some fail, then
 * throws an `AggregateError` with every failure.
 */
export async function retractEvent(
  eventId: string,
  stores: readonly RetractableStore[],
): Promise<void> {
  const results = await Promise.allSettled(stores.map(async (store) => store.deleteEvent(eventId)));
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length > 0) {
    throw new AggregateError(failures, `retraction failed in ${failures.length} store(s)`);
  }
}
