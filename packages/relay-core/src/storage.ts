// The storage a relay needs for one project. Adapters implement it: a local
// folder in apps/relay, Durable Object storage in apps/relay-worker. It
// holds only what the relay may keep (LLD-04): envelopes and key records,
// which are ciphertext; invite bundles, which are encrypted with the invite
// secret; manifests, which list public keys; spent invite keys; tombstones;
// and one "last active" time, for expiry. Never names, never plaintext.
//
// Writes the relay depends on for safety must be durable when the promise
// resolves: `appendManifest` and `writeSpentInvites`. The relay stores spent
// invites before it stores or forwards the envelope that spent them.

import type { Envelope, KeyRecord, RelayManifest, SpentInvite } from "@commons/core";

/** What a project's storage holds when the relay opens it. */
export interface ProjectSnapshot {
  /** The manifest chain, first to last. Empty for a project the relay has never seen. */
  readonly manifests: readonly unknown[];
  readonly spentInvites: readonly SpentInvite[];
  /** Every stored envelope's event ID and author, for the bucket index. */
  readonly events: readonly { readonly eventId: string; readonly author: string }[];
  /** Bytes stored: envelopes, key records, and bundles, as JSON text. */
  readonly usage: number;
  /** ms since the Unix epoch, or undefined if never set. */
  readonly lastActive: number | undefined;
}

export interface StoredRelayEnvelope {
  readonly envelope: Envelope;
  /** `envelopeHash` of the envelope, which names its key record's slot. */
  readonly hash: string;
}

export interface ProjectStorage {
  load(): Promise<ProjectSnapshot>;
  /** Appends manifest `version` to the chain. Durable on return. */
  appendManifest(version: number, manifest: RelayManifest): Promise<void>;
  /** Replaces the spent invite list. Durable on return. */
  writeSpentInvites(spent: readonly SpentInvite[]): Promise<void>;

  getEnvelope(eventId: string): Promise<StoredRelayEnvelope | undefined>;
  /** Stores an envelope under its event ID. The relay never stores two for one ID. */
  putEnvelope(item: StoredRelayEnvelope, length: number): Promise<void>;

  /** The key record in an envelope's slot. */
  getKeyRecord(envelopeHash: string): Promise<KeyRecord | undefined>;
  /** Replaces any record in the slot: one a torn upload left with no envelope. */
  putKeyRecord(envelopeHash: string, record: KeyRecord, length: number): Promise<void>;
  /** Deletes the event's key records and keeps a tombstone, so a record is never stored again. */
  retract(eventId: string): Promise<void>;
  isRetracted(eventId: string): Promise<boolean>;

  getBundle(id: string): Promise<unknown | undefined>;
  putBundle(id: string, bundle: unknown, length: number): Promise<void>;
  deleteBundle(id: string): Promise<void>;

  /**
   * The author each device has written as, so a device keeps writing as one
   * member across restarts. Optional: without it the binding lasts one run.
   */
  deviceAuthors?(): Promise<ReadonlyMap<string, string>>;
  /** Records the author a device first wrote as. Written once per device. */
  bindDevice?(device: string, author: string): Promise<void>;
  /** Records the time of the latest activity, for expiry. */
  touch(now: number): Promise<void>;
  /**
   * Asks to be woken at `at` (ms since the Unix epoch), for expiry and for
   * deleting an invite's bundle when it expires. Optional: an adapter with a
   * sweep of its own, such as the Node relay, need not implement it.
   */
  scheduleWake?(at: number): Promise<void>;
  /** Deletes everything stored for the project. */
  destroy(): Promise<void>;
}

/** Keeps one project in memory. For tests, and a relay that need not survive a restart. */
export class MemoryProjectStorage implements ProjectStorage {
  readonly #manifests: unknown[] = [];
  #spent: SpentInvite[] = [];
  readonly #envelopes = new Map<string, StoredRelayEnvelope>();
  readonly #keyRecords = new Map<string, KeyRecord>();
  readonly #tombstones = new Set<string>();
  readonly #bundles = new Map<string, unknown>();
  #usage = 0;
  #lastActive: number | undefined;
  readonly #deviceAuthors = new Map<string, string>();

  async deviceAuthors(): Promise<ReadonlyMap<string, string>> {
    return new Map(this.#deviceAuthors);
  }

  async bindDevice(device: string, author: string): Promise<void> {
    this.#deviceAuthors.set(device, author);
  }

  async load(): Promise<ProjectSnapshot> {
    return {
      manifests: [...this.#manifests],
      spentInvites: [...this.#spent],
      events: [...this.#envelopes.values()].map(({ envelope }) => ({
        eventId: envelope.eventId,
        author: envelope.author,
      })),
      usage: this.#usage,
      lastActive: this.#lastActive,
    };
  }

  async appendManifest(version: number, manifest: RelayManifest): Promise<void> {
    if (version !== this.#manifests.length + 1) {
      throw new Error("manifest versions must be appended in order");
    }
    this.#manifests.push(manifest);
  }

  async writeSpentInvites(spent: readonly SpentInvite[]): Promise<void> {
    this.#spent = [...spent];
  }

  async getEnvelope(eventId: string): Promise<StoredRelayEnvelope | undefined> {
    return this.#envelopes.get(eventId);
  }

  async putEnvelope(item: StoredRelayEnvelope, length: number): Promise<void> {
    this.#envelopes.set(item.envelope.eventId, item);
    this.#usage += length;
  }

  async getKeyRecord(envelopeHash: string): Promise<KeyRecord | undefined> {
    return this.#keyRecords.get(envelopeHash);
  }

  async putKeyRecord(envelopeHash: string, record: KeyRecord, length: number): Promise<void> {
    this.#keyRecords.set(envelopeHash, record);
    this.#usage += length;
  }

  async retract(eventId: string): Promise<void> {
    this.#tombstones.add(eventId);
    const stored = this.#envelopes.get(eventId);
    if (stored !== undefined) {
      this.#keyRecords.delete(stored.hash);
    }
  }

  async isRetracted(eventId: string): Promise<boolean> {
    return this.#tombstones.has(eventId);
  }

  async getBundle(id: string): Promise<unknown | undefined> {
    return this.#bundles.get(id);
  }

  async putBundle(id: string, bundle: unknown, length: number): Promise<void> {
    this.#bundles.set(id, bundle);
    this.#usage += length;
  }

  async deleteBundle(id: string): Promise<void> {
    this.#bundles.delete(id);
  }

  async touch(now: number): Promise<void> {
    this.#lastActive = now;
  }

  async destroy(): Promise<void> {
    this.#manifests.length = 0;
    this.#spent = [];
    this.#envelopes.clear();
    this.#keyRecords.clear();
    this.#tombstones.clear();
    this.#bundles.clear();
    this.#usage = 0;
    this.#lastActive = undefined;
    this.#deviceAuthors.clear();
  }
}
