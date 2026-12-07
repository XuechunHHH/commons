// The web app's SyncStore (LLD-04): what a device keeps for sync, kept in
// OPFS so the outbox survives a reload. Envelopes, key records, and
// tombstones go in a snapshot storage (LLD-06's layout), so a sealed `.commons`
// export reads the same records. The outbox, held events, pending
// retractions, and the verified manifest chain go in one small JSON file.

import { canonicalJson, type JsonValue, type KeyRecord } from "@commons/core";
import { isTombstoned, readSealed, retractKeyRecord } from "@commons/core/snapshots";
import { envelopeKey, keyRecordKey, putOnce, type SnapshotStorage } from "@commons/core/storage";
import type { DeferredRetraction, StoredEnvelope, SyncStore } from "@commons/core/sync";

/** Where the store's small state lives: one text file. */
export type StateFile = {
  read(): Promise<string | undefined>;
  write(text: string): Promise<void>;
};

type State = {
  v: 1;
  outbox: string[];
  held: string[];
  pendingRetracts: string[];
  manifests: unknown[];
  /** Retractions waiting for their target, by target event ID. Absent in older files. */
  deferred: Record<string, DeferredRetraction[]>;
};

const EMPTY_STATE = (): State => ({
  v: 1,
  outbox: [],
  held: [],
  pendingRetracts: [],
  manifests: [],
  deferred: {},
});

const UTF8 = new TextEncoder();

// The stored form of a record: its canonical JSON, the bytes snapshots and
// the `.commons` log store too, so an import of the same event matches. The
// envelope's own signature is what makes it trustworthy, and `readSealed`
// checks the shape on the way out.
function bytesOf(record: unknown): Uint8Array {
  return UTF8.encode(canonicalJson(record as JsonValue));
}

/** Thrown when the state file exists but can't be read as this store's state. */
export class SyncStateError extends Error {
  override readonly name = "SyncStateError";
}

/** A SyncStore over a snapshot storage and a state file. Create it with `open`. */
export class SnapshotSyncStore implements SyncStore {
  readonly #storage: SnapshotStorage;
  readonly #file: StateFile;
  #state: State;
  // Writes of the state file run one at a time, in order.
  #saving: Promise<void> = Promise.resolve();

  private constructor(storage: SnapshotStorage, file: StateFile, state: State) {
    this.#storage = storage;
    this.#file = file;
    this.#state = state;
  }

  /** Opens the store. A missing state file is a new store; an unreadable one throws. */
  static async open(storage: SnapshotStorage, file: StateFile): Promise<SnapshotSyncStore> {
    const text = await file.read();
    if (text === undefined) {
      return new SnapshotSyncStore(storage, file, EMPTY_STATE());
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new SyncStateError("the sync state file is not valid JSON");
    }
    const state = parsed as Partial<State>;
    if (
      state?.v !== 1 ||
      !Array.isArray(state.outbox) ||
      !Array.isArray(state.held) ||
      !Array.isArray(state.pendingRetracts) ||
      !Array.isArray(state.manifests)
    ) {
      throw new SyncStateError("the sync state file has an unknown shape");
    }
    const deferred = (state as { deferred?: unknown }).deferred ?? {};
    if (typeof deferred !== "object" || deferred === null || Array.isArray(deferred)) {
      throw new SyncStateError("the sync state file has an unknown shape");
    }
    return new SnapshotSyncStore(storage, file, {
      ...(state as State),
      deferred: deferred as Record<string, DeferredRetraction[]>,
    });
  }

  /** The snapshot storage under the store, for a sealed export. */
  get storage(): SnapshotStorage {
    return this.#storage;
  }

  #save(change: (state: State) => State): Promise<void> {
    this.#state = change(this.#state);
    const text = JSON.stringify(this.#state);
    // A failed write rejects only its own save; the next one still runs and
    // writes the whole state, so memory and disk agree again.
    const next = this.#saving.catch(() => undefined).then(() => this.#file.write(text));
    this.#saving = next;
    return next;
  }

  async list(): Promise<StoredEnvelope[]> {
    const items: StoredEnvelope[] = [];
    for (const key of await this.#storage.list("envelopes/")) {
      const stored = await readSealed(this.#storage, key.slice("envelopes/".length));
      if (stored !== undefined) {
        items.push(stored);
      }
    }
    return items;
  }

  async get(eventId: string): Promise<StoredEnvelope | undefined> {
    return readSealed(this.#storage, eventId);
  }

  // The key record goes first and the envelope last: an envelope is what
  // makes an event stored (`readSealed`), so a write that fails between the
  // two leaves nothing stored, and sync asks for the event again. A stored
  // envelope without its key record means retracted, never a half write.
  async put(item: StoredEnvelope): Promise<boolean> {
    const id = item.envelope.eventId;
    if ((await this.#storage.get(envelopeKey(id))) !== undefined) {
      return false;
    }
    if (item.keyRecord !== undefined && !(await isTombstoned(this.#storage, id))) {
      await putOnce(this.#storage, keyRecordKey(id), bytesOf(item.keyRecord));
    }
    return putOnce(this.#storage, envelopeKey(id), bytesOf(item.envelope));
  }

  async putKeyRecord(eventId: string, keyRecord: KeyRecord): Promise<boolean> {
    if (await isTombstoned(this.#storage, eventId)) {
      return false;
    }
    return putOnce(this.#storage, keyRecordKey(eventId), bytesOf(keyRecord));
  }

  async outbox(): Promise<string[]> {
    return [...this.#state.outbox];
  }

  addToOutbox(eventId: string): Promise<void> {
    return this.#save((state) =>
      state.outbox.includes(eventId) ? state : { ...state, outbox: [...state.outbox, eventId] },
    );
  }

  removeFromOutbox(eventId: string): Promise<void> {
    return this.#save((state) => ({
      ...state,
      outbox: state.outbox.filter((id) => id !== eventId),
    }));
  }

  async held(): Promise<string[]> {
    return [...this.#state.held];
  }

  hold(eventId: string): Promise<void> {
    return this.#save((state) =>
      state.held.includes(eventId) ? state : { ...state, held: [...state.held, eventId] },
    );
  }

  release(eventId: string): Promise<void> {
    return this.#save((state) => ({ ...state, held: state.held.filter((id) => id !== eventId) }));
  }

  async retract(eventId: string): Promise<void> {
    await retractKeyRecord(this.#storage, eventId);
    await this.#save((state) =>
      state.pendingRetracts.includes(eventId)
        ? state
        : { ...state, pendingRetracts: [...state.pendingRetracts, eventId] },
    );
  }

  async pendingRetracts(): Promise<string[]> {
    return [...this.#state.pendingRetracts];
  }

  removePendingRetract(eventId: string): Promise<void> {
    return this.#save((state) => ({
      ...state,
      pendingRetracts: state.pendingRetracts.filter((id) => id !== eventId),
    }));
  }

  isRetracted(eventId: string): Promise<boolean> {
    return isTombstoned(this.#storage, eventId);
  }

  // Deferred retractions sit in the state file next to the pending
  // retractions, and a decided one becomes a tombstone in the snapshot
  // storage, so both survive a reload together.
  deferRetraction(target: string, entry: DeferredRetraction): Promise<void> {
    return this.#save((state) => ({
      ...state,
      deferred: { ...state.deferred, [target]: [...(state.deferred[target] ?? []), entry] },
    }));
  }

  async deferredRetractions(target: string): Promise<DeferredRetraction[]> {
    return [...(this.#state.deferred[target] ?? [])];
  }

  async deferredRetractionCount(author: string): Promise<number> {
    return Object.values(this.#state.deferred)
      .flat()
      .filter((entry) => entry.author === author).length;
  }

  clearDeferredRetractions(target: string): Promise<void> {
    return this.#save((state) => {
      const { [target]: _cleared, ...deferred } = state.deferred;
      return { ...state, deferred };
    });
  }

  async manifests(): Promise<unknown[]> {
    return [...this.#state.manifests];
  }

  appendManifest(manifest: unknown): Promise<void> {
    return this.#save((state) => ({ ...state, manifests: [...state.manifests, manifest] }));
  }

  /** Appends several manifests in one write, so a failure leaves none of them. */
  appendManifests(manifests: readonly unknown[]): Promise<void> {
    return this.#save((state) => ({ ...state, manifests: [...state.manifests, ...manifests] }));
  }
}
