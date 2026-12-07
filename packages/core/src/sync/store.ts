// What a device keeps for sync: every envelope it holds with its key record,
// the outbox of envelopes the relay has not acknowledged, events held back,
// tombstones of retracted events, and its verified manifest chain.
//
// `MemorySyncStore` keeps all of it in memory, for tests and short-lived
// tabs. The daemon and the web app keep the same records in their local
// store (LLD-03, LLD-07) so the outbox survives a restart.

import type { Envelope, KeyRecord } from "../crypto/envelope.js";

/** A retraction waiting for its target: the kind it names, and who wrote it. */
export interface DeferredRetraction {
  readonly kind: string;
  readonly author: string;
}

/** One envelope a device holds, and its key record unless the event was retracted. */
export interface StoredEnvelope {
  readonly envelope: Envelope;
  readonly keyRecord?: KeyRecord | undefined;
}

/** An envelope this device refused, and until when it does not ask for it again. */
export interface Refusal {
  readonly eventId: string;
  readonly author: string;
  readonly until: number;
}

export interface SyncStore {
  /** Every envelope held, for the bucket index at start. */
  list(): Promise<StoredEnvelope[]>;
  get(eventId: string): Promise<StoredEnvelope | undefined>;
  /**
   * Stores an envelope. Returns false, and keeps the first copy, if one with
   * this event ID is already stored. A key record is stored with it unless
   * the event was retracted.
   */
  put(item: StoredEnvelope): Promise<boolean>;
  /** Adds a key record to an envelope that has none. Returns false if refused. */
  putKeyRecord(eventId: string, keyRecord: KeyRecord): Promise<boolean>;

  /** Event IDs of local writes the relay has not acknowledged, oldest first. */
  outbox(): Promise<string[]>;
  addToOutbox(eventId: string): Promise<void>;
  removeFromOutbox(eventId: string): Promise<void>;

  /** Event IDs stored but not yet applied, such as events whose clock is too far ahead. */
  held(): Promise<string[]>;
  hold(eventId: string): Promise<void>;
  release(eventId: string): Promise<void>;

  /**
   * Deletes the key record and remembers the retraction, so the record never
   * comes back. Also queues the ID for the relay, like the outbox, until
   * `removePendingRetract`.
   */
  retract(eventId: string): Promise<void>;
  /** Retracted event IDs not yet sent to the relay, oldest first. */
  pendingRetracts(): Promise<string[]>;
  removePendingRetract(eventId: string): Promise<void>;
  isRetracted(eventId: string): Promise<boolean>;

  /**
   * Retractions that wait for their target: it was not here yet, or could
   * not be opened yet, so its kind and author were unknown. The intake
   * decides them when the target is applied (or found already applied),
   * and drops them when the target is refused. Optional, all four or none:
   * without them the intake does not wait, and tombstones a creator's
   * retraction at once, as before, so such a store may delete a target a
   * wrong-kind retraction names and does not converge on those.
   */
  deferRetraction?(target: string, entry: DeferredRetraction): Promise<void>;
  deferredRetractions?(target: string): Promise<DeferredRetraction[]>;
  clearDeferredRetractions?(target: string): Promise<void>;
  /** How many deferred retractions `author` has, over every target. */
  deferredRetractionCount?(author: string): Promise<number>;

  /**
   * Envelopes this device refused, with their author, until `until` (ms
   * since the Unix epoch). The client counts them in its bucket hashes, so
   * buckets match the relay's, and asks for them again after `until` or
   * when membership changes. Optional: a store without them keeps
   * refusals in memory for one run, so a restart asks for them again. A
   * persistent store should implement all three.
   */
  refusals?(): Promise<Refusal[]>;
  refuse?(refusal: Refusal): Promise<void>;
  forgetRefusal?(eventId: string): Promise<void>;

  /** The manifest chain this device verified, first to last. */
  manifests(): Promise<unknown[]>;
  appendManifest(manifest: unknown): Promise<void>;
}

export class MemorySyncStore implements SyncStore {
  readonly #items = new Map<string, StoredEnvelope>();
  readonly #outbox = new Set<string>();
  readonly #held = new Set<string>();
  readonly #tombstones = new Set<string>();
  readonly #deferredRetractions = new Map<string, DeferredRetraction[]>();
  readonly #pendingRetracts = new Set<string>();
  readonly #refusals = new Map<string, Refusal>();
  readonly #manifests: unknown[] = [];

  async list(): Promise<StoredEnvelope[]> {
    return [...this.#items.values()];
  }

  async get(eventId: string): Promise<StoredEnvelope | undefined> {
    return this.#items.get(eventId);
  }

  async put(item: StoredEnvelope): Promise<boolean> {
    const id = item.envelope.eventId;
    if (this.#items.has(id)) {
      return false;
    }
    const retracted = this.#tombstones.has(id);
    this.#items.set(id, retracted ? { envelope: item.envelope } : item);
    return true;
  }

  async putKeyRecord(eventId: string, keyRecord: KeyRecord): Promise<boolean> {
    const item = this.#items.get(eventId);
    if (item === undefined || item.keyRecord !== undefined || this.#tombstones.has(eventId)) {
      return false;
    }
    this.#items.set(eventId, { envelope: item.envelope, keyRecord });
    return true;
  }

  async outbox(): Promise<string[]> {
    return [...this.#outbox];
  }

  async addToOutbox(eventId: string): Promise<void> {
    this.#outbox.add(eventId);
  }

  async removeFromOutbox(eventId: string): Promise<void> {
    this.#outbox.delete(eventId);
  }

  async held(): Promise<string[]> {
    return [...this.#held];
  }

  async hold(eventId: string): Promise<void> {
    this.#held.add(eventId);
  }

  async release(eventId: string): Promise<void> {
    this.#held.delete(eventId);
  }

  async retract(eventId: string): Promise<void> {
    this.#tombstones.add(eventId);
    this.#pendingRetracts.add(eventId);
    const item = this.#items.get(eventId);
    if (item !== undefined) {
      this.#items.set(eventId, { envelope: item.envelope });
    }
  }

  async pendingRetracts(): Promise<string[]> {
    return [...this.#pendingRetracts];
  }

  async removePendingRetract(eventId: string): Promise<void> {
    this.#pendingRetracts.delete(eventId);
  }

  async isRetracted(eventId: string): Promise<boolean> {
    return this.#tombstones.has(eventId);
  }

  async deferRetraction(target: string, entry: DeferredRetraction): Promise<void> {
    this.#deferredRetractions.set(target, [
      ...(this.#deferredRetractions.get(target) ?? []),
      entry,
    ]);
  }

  async deferredRetractions(target: string): Promise<DeferredRetraction[]> {
    return [...(this.#deferredRetractions.get(target) ?? [])];
  }

  async clearDeferredRetractions(target: string): Promise<void> {
    this.#deferredRetractions.delete(target);
  }

  async deferredRetractionCount(author: string): Promise<number> {
    let count = 0;
    for (const entries of this.#deferredRetractions.values()) {
      count += entries.filter((entry) => entry.author === author).length;
    }
    return count;
  }

  async refusals(): Promise<Refusal[]> {
    return [...this.#refusals.values()];
  }

  async refuse(refusal: Refusal): Promise<void> {
    this.#refusals.set(refusal.eventId, refusal);
  }

  async forgetRefusal(eventId: string): Promise<void> {
    this.#refusals.delete(eventId);
  }

  async manifests(): Promise<unknown[]> {
    return [...this.#manifests];
  }

  async appendManifest(manifest: unknown): Promise<void> {
    this.#manifests.push(manifest);
  }
}
