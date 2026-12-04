// Retraction deletes an event's key record and its local plaintext. The
// envelope stays, so its hash and every snapshot chain that includes it still
// verify, but no one can decrypt it again. Anyone who already read the event
// has seen it; the app must say so.

import type { KeyRecord } from "./envelope.js";

/** Anything that holds data for an event and can drop it: key records, plaintext caches. */
export interface RetractableStore {
  deleteEvent(eventId: string): Promise<void> | void;
}

/** Where key records live, apart from envelopes. */
export interface KeyRecordStore extends RetractableStore {
  put(record: KeyRecord): Promise<void> | void;
  get(eventId: string): Promise<KeyRecord | undefined> | KeyRecord | undefined;
}

export class InMemoryKeyRecordStore implements KeyRecordStore {
  readonly #records = new Map<string, KeyRecord>();

  put(record: KeyRecord): void {
    this.#records.set(record.eventId, record);
  }

  get(eventId: string): KeyRecord | undefined {
    return this.#records.get(eventId);
  }

  deleteEvent(eventId: string): void {
    this.#records.delete(eventId);
  }
}

/**
 * Applies a `Retracted { eventId }` to every local store: key records and any
 * store of decrypted events. Deletes from all of them even if one fails, then
 * rethrows the first failure.
 */
export async function retractEvent(
  eventId: string,
  stores: readonly RetractableStore[],
): Promise<void> {
  const results = await Promise.allSettled(stores.map(async (store) => store.deleteEvent(eventId)));
  const failure = results.find((result) => result.status === "rejected");
  if (failure !== undefined) {
    throw failure.reason;
  }
}
