// Retraction deletes an event's key record and its local plaintext, and
// remembers that it did. The envelope stays, so its hash and every snapshot
// chain that includes it still verify, but no one can decrypt it again
// unless they already saved the key record or the plaintext. Anyone who
// already read the event has seen it; the app must say so.
//
// A key record that comes back by sync after a retraction is refused, because
// the store keeps a tombstone for every retracted event. `InMemoryKeyRecordStore`
// keeps its tombstones only while it lives; a persistent store (LLD-03,
// LLD-04, LLD-06) must persist them, or a restart brings retracted events
// back. Relays and snapshot storage keep their own copies, so "unreadable
// everywhere" holds only for stores that honour the deletion.
//
// Records are kept per envelope, under its hash, not per event ID. Event IDs
// are public, so anyone can seal a junk envelope that reuses a real event's
// ID; its record lands in its own slot and never displaces the real one.

import { CryptoVerifyError } from "./bytes.js";
import {
  decodeEnvelope,
  envelopeHash,
  type KeyRecord,
  parseKeyRecord,
  verifyEnvelopeSignature,
  verifyKeyRecord,
} from "./envelope.js";
import { checkDerivedProjectId } from "./validate.js";

/** Anything that holds data for an event and can drop it: key records, plaintext caches. */
export interface RetractableStore {
  deleteEvent(eventId: string): Promise<void> | void;
}

/**
 * Where key records live, apart from envelopes. Implementations must keep
 * tombstones durably, at least as long as key records can still arrive by
 * sync. A store that forgets them brings retracted events back.
 */
export interface KeyRecordStore extends RetractableStore {
  /**
   * Stores a key record for its envelope, under the envelope's hash. Returns
   * false, and stores nothing, if the event was retracted or that envelope
   * already has a record: the first valid record per envelope wins. Throws
   * `CryptoVerifyError` if the record is not signed by the envelope's device
   * or does not match the envelope.
   */
  put(record: unknown, envelope: unknown): Promise<boolean>;
  /** The record stored for this envelope, if any. */
  get(envelope: unknown): Promise<KeyRecord | undefined>;
  isRetracted(eventId: string): Promise<boolean>;
}

/** Keeps key records and tombstones in memory, for one project. */
export class InMemoryKeyRecordStore implements KeyRecordStore {
  readonly #project: string;
  /** Records by envelope hash. */
  readonly #records = new Map<string, KeyRecord>();
  /** Envelope hashes by event ID, so a retraction drops every record for the event. */
  readonly #byEvent = new Map<string, Set<string>>();
  readonly #tombstones = new Set<string>();

  constructor(project: string) {
    this.#project = checkDerivedProjectId(project);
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
    const slot = await envelopeHash(envelope);
    // No await below this line, so the first of two concurrent puts wins.
    if (this.#tombstones.has(record.eventId) || this.#records.has(slot)) {
      return false;
    }
    this.#records.set(slot, record);
    const slots = this.#byEvent.get(record.eventId) ?? new Set<string>();
    slots.add(slot);
    this.#byEvent.set(record.eventId, slots);
    return true;
  }

  async get(envelope: unknown): Promise<KeyRecord | undefined> {
    const slot = await envelopeHash(envelope);
    return this.#records.get(slot);
  }

  async isRetracted(eventId: string): Promise<boolean> {
    return this.#tombstones.has(eventId);
  }

  deleteEvent(eventId: string): void {
    this.#tombstones.add(eventId);
    for (const slot of this.#byEvent.get(eventId) ?? []) {
      this.#records.delete(slot);
    }
    this.#byEvent.delete(eventId);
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
