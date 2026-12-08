// What sync keeps for one project, in ~/.commons/projects/<id>/sync/ (a 0700
// folder, 0600 files), so the outbox, held events, retractions, and the
// verified manifest chain survive a restart (LLD-04, "On each device"):
//
// - envelopes.jsonl: one line per stored envelope, and one per key record
//   that arrived after its envelope. Appended as they come. A retraction
//   rewrites the file without the retracted key record, so the record is
//   gone from disk, not only from memory.
// - state.json: the outbox, held events, pending retracts, tombstones,
//   retractions waiting for their target,
//   agent writes not shared yet, and refused envelopes.
// - manifests.json: the verified manifest chain, first to last.
// - invites.json: every invite-signed MemberAdded seen, for the invite rule.
//
// Only the process that holds the project's store open uses these files
// (see host.ts), so there is one writer.

import { appendFile, chmod, mkdir, open, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { Envelope, Event, KeyRecord } from "@commons/core";
import {
  type DeferredRetraction,
  InviteLedger,
  type InviteSpend,
  type Refusal,
  type StoredEnvelope,
  type SyncStore,
} from "@commons/core/sync";
import {
  isNotFound,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readJsonFile,
  writePrivateFile,
  writePrivateJson,
} from "../home.js";

const ENVELOPES_FILE = "envelopes.jsonl";
const STATE_FILE = "state.json";
const MANIFESTS_FILE = "manifests.json";
const INVITES_FILE = "invites.json";
const DEFERRED_FILE = "deferred.jsonl";

/**
 * How long a retraction waits for a target that never arrives. Core caps
 * how many one author may have waiting; this ages the rest out.
 */
export const DEFERRED_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** One line of deferred.jsonl: a retraction that waits, or the end of a target's wait. */
type DeferredLine = { t: string; k: string; a: string; at: number } | { clear: string };

type EnvelopeLine = { e: Envelope; k?: KeyRecord } | { id: string; k: KeyRecord };

type State = {
  outbox: string[];
  held: string[];
  pendingRetracts: string[];
  tombstones: string[];
  /** Where #38 kept deferred retractions; moved to deferred.jsonl on open. */
  deferredRetractions?: Record<string, DeferredRetraction[]>;
  /** Agent writes kept on this device until the person shares them, by event ID. */
  unshared?: { id: string; event: Event }[];
  /** Envelopes this device refused, and until when it does not ask for them again. */
  refusals?: Refusal[];
  /**
   * The event of an envelope a crash tore off the end of the log, kept until
   * sync seals it again, so a process that stops first does not forget it.
   */
  resealPending?: string;
};

/** A `SyncStore` in files, loaded into memory when opened. */
export class FileSyncStore implements SyncStore {
  readonly #dir: string;
  readonly #items = new Map<string, StoredEnvelope>();
  readonly #outbox = new Set<string>();
  readonly #held = new Set<string>();
  readonly #pendingRetracts = new Set<string>();
  readonly #tombstones = new Set<string>();
  readonly #unshared = new Map<string, Event>();
  readonly #refusals = new Map<string, Refusal>();
  /** Deferred retractions by target, each with when it began to wait. */
  readonly #deferred = new Map<string, (DeferredRetraction & { at: number })[]>();
  readonly #now: () => number;
  #movedLegacyDeferrals = false;
  readonly #manifests: unknown[] = [];
  #queue: Promise<unknown> = Promise.resolve();
  #resealPending: string | undefined;

  private constructor(dir: string, now: () => number) {
    this.#dir = dir;
    this.#now = now;
  }

  /** Opens the store in `dir`, creating the folder if needed. `now` dates deferred retractions. */
  static async open(dir: string, now: () => number = Date.now): Promise<FileSyncStore> {
    await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    await chmod(dir, PRIVATE_DIR_MODE);
    const store = new FileSyncStore(dir, now);
    await store.#load();
    // Deferrals moved out of state.json: save it once without them.
    if (store.#movedLegacyDeferrals) {
      await store.#saveState();
    }
    return store;
  }

  /**
   * The event ID of an envelope a crash tore off the end of the log, until
   * `resealed` is called. Only that envelope: nothing else was being written.
   */
  get resealPending(): string | undefined {
    return this.#resealPending;
  }

  /** Records that the torn envelope's event was sealed again, or need not be. */
  async resealed(): Promise<void> {
    if (this.#resealPending !== undefined) {
      this.#resealPending = undefined;
      await this.#saveState();
    }
  }

  /** How many envelopes the store holds. */
  get size(): number {
    return this.#items.size;
  }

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
    const kept = this.#tombstones.has(id) ? { envelope: item.envelope } : item;
    // On disk first, so a failed write leaves nothing stored here either.
    await this.#append(
      kept.keyRecord === undefined ? { e: kept.envelope } : { e: kept.envelope, k: kept.keyRecord },
    );
    this.#items.set(id, kept);
    return true;
  }

  async putKeyRecord(eventId: string, keyRecord: KeyRecord): Promise<boolean> {
    const item = this.#items.get(eventId);
    if (item === undefined || item.keyRecord !== undefined || this.#tombstones.has(eventId)) {
      return false;
    }
    this.#items.set(eventId, { envelope: item.envelope, keyRecord });
    await this.#append({ id: eventId, k: keyRecord });
    return true;
  }

  async outbox(): Promise<string[]> {
    return [...this.#outbox];
  }

  async addToOutbox(eventId: string): Promise<void> {
    this.#outbox.add(eventId);
    await this.#saveState();
  }

  async removeFromOutbox(eventId: string): Promise<void> {
    if (this.#outbox.delete(eventId)) {
      await this.#saveState();
    }
  }

  async held(): Promise<string[]> {
    return [...this.#held];
  }

  async hold(eventId: string): Promise<void> {
    this.#held.add(eventId);
    await this.#saveState();
  }

  async release(eventId: string): Promise<void> {
    if (this.#held.delete(eventId)) {
      await this.#saveState();
    }
  }

  /** Agent writes that wait for the person to share them, oldest first. */
  async unshared(): Promise<Event[]> {
    return [...this.#unshared.values()];
  }

  async addUnshared(eventId: string, event: Event): Promise<void> {
    this.#unshared.set(eventId, event);
    await this.#saveState();
  }

  async removeUnshared(eventId: string): Promise<void> {
    if (this.#unshared.delete(eventId)) {
      await this.#saveState();
    }
  }

  // Deferrals live in their own append-only file, so each one appends a line
  // instead of rewriting state.json; opening compacts it and ages out waits
  // older than DEFERRED_MAX_AGE_MS.
  async deferRetraction(target: string, entry: DeferredRetraction): Promise<void> {
    const at = this.#now();
    this.#deferred.set(target, [...(this.#deferred.get(target) ?? []), { ...entry, at }]);
    await this.#appendDeferred({ t: target, k: entry.kind, a: entry.author, at });
  }

  async deferredRetractions(target: string): Promise<DeferredRetraction[]> {
    return (this.#deferred.get(target) ?? []).map(({ kind, author }) => ({ kind, author }));
  }

  async deferredRetractionCount(author: string): Promise<number> {
    let count = 0;
    for (const entries of this.#deferred.values()) {
      count += entries.filter((entry) => entry.author === author).length;
    }
    return count;
  }

  async clearDeferredRetractions(target: string): Promise<void> {
    if (this.#deferred.delete(target)) {
      await this.#appendDeferred({ clear: target });
    }
  }

  #appendDeferred(line: DeferredLine): Promise<void> {
    return this.#serial(() =>
      appendFile(join(this.#dir, DEFERRED_FILE), `${JSON.stringify(line)}\n`, {
        mode: PRIVATE_FILE_MODE,
      }),
    );
  }

  // Reads deferred.jsonl, drops waits that aged out, and rewrites the file
  // when that, a torn line, or ended waits leave it longer than needed.
  async #loadDeferred(legacy: Record<string, DeferredRetraction[]> | undefined): Promise<void> {
    const path = join(this.#dir, DEFERRED_FILE);
    let text = "";
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }
    const now = this.#now();
    let lines = 0;
    for (const raw of text.split("\n")) {
      if (raw.trim() === "") {
        continue;
      }
      lines += 1;
      let line: DeferredLine;
      try {
        line = JSON.parse(raw) as DeferredLine;
      } catch {
        // A line torn by a crash: that one wait is lost, and its target is
        // decided as on a store without deferrals.
        continue;
      }
      if (typeof line !== "object" || line === null) {
        continue;
      }
      if ("clear" in line) {
        this.#deferred.delete(line.clear);
      } else {
        this.#deferred.set(line.t, [
          ...(this.#deferred.get(line.t) ?? []),
          { kind: line.k, author: line.a, at: line.at },
        ]);
      }
    }
    let changed = false;
    for (const [target, entries] of Object.entries(legacy ?? {})) {
      this.#deferred.set(target, [
        ...(this.#deferred.get(target) ?? []),
        ...entries.map((entry) => ({ ...entry, at: now })),
      ]);
      changed = true;
      this.#movedLegacyDeferrals = true;
    }
    for (const [target, entries] of this.#deferred) {
      const kept = entries.filter((entry) => now - entry.at < DEFERRED_MAX_AGE_MS);
      if (kept.length !== entries.length) {
        changed = true;
        if (kept.length === 0) {
          this.#deferred.delete(target);
        } else {
          this.#deferred.set(target, kept);
        }
      }
    }
    const live = [...this.#deferred.values()].reduce((sum, entries) => sum + entries.length, 0);
    if (changed || lines > live) {
      const body = [...this.#deferred].flatMap(([t, entries]) =>
        entries.map((entry) => JSON.stringify({ t, k: entry.kind, a: entry.author, at: entry.at })),
      );
      await writePrivateFile(path, body.length === 0 ? "" : `${body.join("\n")}\n`);
    }
  }

  async refusals(): Promise<Refusal[]> {
    return [...this.#refusals.values()];
  }

  async refuse(refusal: Refusal): Promise<void> {
    this.#refusals.set(refusal.eventId, refusal);
    await this.#saveState();
  }

  async forgetRefusal(eventId: string): Promise<void> {
    if (this.#refusals.delete(eventId)) {
      await this.#saveState();
    }
  }

  async retract(eventId: string): Promise<void> {
    const tombstoned = this.#tombstones.has(eventId);
    const pending = this.#pendingRetracts.has(eventId);
    this.#tombstones.add(eventId);
    this.#pendingRetracts.add(eventId);
    const item = this.#items.get(eventId);
    if (item !== undefined) {
      this.#items.set(eventId, { envelope: item.envelope });
    }
    try {
      await this.#saveState();
    } catch (error) {
      // Memory goes back to before the retract, so a retry retracts again
      // instead of finding the key record already gone.
      if (!tombstoned) {
        this.#tombstones.delete(eventId);
      }
      if (!pending) {
        this.#pendingRetracts.delete(eventId);
      }
      if (item !== undefined) {
        this.#items.set(eventId, item);
      }
      throw error;
    }
    // The key record must leave the disk too: rewrite the log without it.
    if (item?.keyRecord !== undefined) {
      await this.#compact();
    }
  }

  async pendingRetracts(): Promise<string[]> {
    return [...this.#pendingRetracts];
  }

  async removePendingRetract(eventId: string): Promise<void> {
    if (this.#pendingRetracts.delete(eventId)) {
      await this.#saveState();
    }
  }

  async isRetracted(eventId: string): Promise<boolean> {
    return this.#tombstones.has(eventId);
  }

  async manifests(): Promise<unknown[]> {
    return [...this.#manifests];
  }

  async appendManifest(manifest: unknown): Promise<void> {
    this.#manifests.push(manifest);
    await this.#serial(() => writePrivateJson(join(this.#dir, MANIFESTS_FILE), this.#manifests));
  }

  /**
   * Drops the manifest of `version` and every later one: a manifest this
   * device published and the relay refused, so the chain matches the relay's.
   */
  async dropManifestsFrom(version: number): Promise<void> {
    this.#manifests.splice(Math.max(version - 1, 1));
    await this.#serial(() => writePrivateJson(join(this.#dir, MANIFESTS_FILE), this.#manifests));
  }

  /** An invite ledger that keeps every spend in invites.json, seeded from it. */
  async ledger(): Promise<PersistentInviteLedger> {
    return PersistentInviteLedger.open(join(this.#dir, INVITES_FILE));
  }

  async #load(): Promise<void> {
    let text = "";
    try {
      text = await readFile(join(this.#dir, ENVELOPES_FILE), "utf8");
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }
    const state = ((await readJsonFile(join(this.#dir, STATE_FILE))) as State | undefined) ?? {
      outbox: [],
      held: [],
      pendingRetracts: [],
      tombstones: [],
    };
    for (const id of state.tombstones) {
      this.#tombstones.add(id);
    }
    const lines = text.split("\n");
    let torn = false;
    let staleKeys = false;
    for (const [index, line] of lines.entries()) {
      if (line.trim() === "") {
        continue;
      }
      let record: EnvelopeLine;
      try {
        record = JSON.parse(line) as EnvelopeLine;
      } catch (error) {
        // A crash during an append leaves a torn last line. Dropping it loses
        // that envelope: one from the relay comes back by sync, and one this
        // device wrote is sealed again from the graph (see `resealPending`).
        // A bad line anywhere else is real damage.
        if (lines.slice(index + 1).every((rest) => rest.trim() === "")) {
          torn = true;
          // The event ID is near the start of an envelope line, before the
          // ciphertext, so a torn line almost always still names it.
          const named = /"eventId":"([0-9a-f]{64})"/.exec(line)?.[1];
          if (named !== undefined) {
            this.#resealPending = named;
          }
          continue;
        }
        throw error;
      }
      if (
        record.k !== undefined &&
        this.#tombstones.has("e" in record ? record.e.eventId : record.id)
      ) {
        staleKeys = true;
      }
      if ("e" in record) {
        const id = record.e.eventId;
        if (!this.#items.has(id)) {
          this.#items.set(
            id,
            record.k === undefined || this.#tombstones.has(id)
              ? { envelope: record.e }
              : { envelope: record.e, keyRecord: record.k },
          );
        }
      } else {
        const item = this.#items.get(record.id);
        if (
          item !== undefined &&
          item.keyRecord === undefined &&
          !this.#tombstones.has(record.id)
        ) {
          this.#items.set(record.id, { envelope: item.envelope, keyRecord: record.k });
        }
      }
    }
    for (const id of state.outbox) {
      this.#outbox.add(id);
    }
    for (const id of state.held) {
      this.#held.add(id);
    }
    for (const id of state.pendingRetracts) {
      this.#pendingRetracts.add(id);
    }
    for (const { id, event } of state.unshared ?? []) {
      this.#unshared.set(id, event);
    }
    await this.#loadDeferred(state.deferredRetractions);
    for (const refusal of state.refusals ?? []) {
      this.#refusals.set(refusal.eventId, refusal);
    }
    // Rewrite the log without a torn line, or without a key record a
    // retraction removed while a crash stopped the rewrite.
    this.#resealPending ??= state.resealPending;
    if (torn || staleKeys) {
      // Remember the torn event before the log forgets it.
      if (torn) {
        await this.#saveState();
      }
      await this.#compact();
    }
    const manifests = (await readJsonFile(join(this.#dir, MANIFESTS_FILE))) as
      | unknown[]
      | undefined;
    this.#manifests.push(...(manifests ?? []));
  }

  #append(line: EnvelopeLine): Promise<void> {
    return this.#serial(async () => {
      const path = join(this.#dir, ENVELOPES_FILE);
      await appendFile(path, `${JSON.stringify(line)}\n`, { mode: PRIVATE_FILE_MODE });
    });
  }

  #saveState(): Promise<void> {
    return this.#serial(() =>
      writePrivateJson(join(this.#dir, STATE_FILE), {
        outbox: [...this.#outbox],
        held: [...this.#held],
        pendingRetracts: [...this.#pendingRetracts],
        tombstones: [...this.#tombstones],
        unshared: [...this.#unshared].map(([id, event]) => ({ id, event })),
        refusals: [...this.#refusals.values()],
        ...(this.#resealPending === undefined ? {} : { resealPending: this.#resealPending }),
      } satisfies State),
    );
  }

  // Rewrites the envelope log from memory, which holds no retracted key record.
  #compact(): Promise<void> {
    return this.#serial(async () => {
      const path = join(this.#dir, ENVELOPES_FILE);
      const temporary = `${path}.tmp`;
      const lines = [...this.#items.values()].map((item) =>
        JSON.stringify(
          item.keyRecord === undefined
            ? { e: item.envelope }
            : { e: item.envelope, k: item.keyRecord },
        ),
      );
      const handle = await open(temporary, "w", PRIVATE_FILE_MODE);
      try {
        await handle.writeFile(lines.length === 0 ? "" : `${lines.join("\n")}\n`);
        // On disk before the rename, so a power cut keeps the old log or the new one.
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, path);
    });
  }

  // File writes run one at a time, in the order they were asked for.
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(work);
    this.#queue = result.catch(() => undefined);
    return result;
  }
}

/** One invite-signed MemberAdded the ledger saw, and the epoch it was spent in. */
type LedgerRecord = { invite: string; eventId: string; epoch?: number };

/** An `InviteLedger` that keeps every recorded spend in a file, so the invite rule holds across restarts. */
export class PersistentInviteLedger extends InviteLedger {
  readonly #path: string;
  readonly #records: LedgerRecord[] = [];
  #loading = false;
  /** The last write failure, for `flushed` to report. */
  #failed: unknown;
  // Writes run one after another, each with every record so far, so a
  // later write never lands before an earlier one and loses a record.
  #writes: Promise<void> = Promise.resolve();

  private constructor(path: string) {
    super();
    this.#path = path;
  }

  static async open(path: string): Promise<PersistentInviteLedger> {
    const ledger = new PersistentInviteLedger(path);
    const records = ((await readJsonFile(path)) as LedgerRecord[] | undefined) ?? [];
    ledger.#loading = true;
    for (const { invite, eventId, epoch } of records) {
      ledger.record(invite, eventId, epoch);
    }
    ledger.#loading = false;
    return ledger;
  }

  /** Resolves once every recorded spend is on disk; rejects if a write failed. */
  async flushed(): Promise<void> {
    await this.#writes;
    if (this.#failed !== undefined) {
      const failed = this.#failed;
      this.#failed = undefined;
      throw failed;
    }
  }

  override record(invite: string, eventId: string, epoch?: number): InviteSpend {
    const spend = super.record(invite, eventId, epoch);
    if (!this.#records.some((entry) => entry.invite === invite && entry.eventId === eventId)) {
      // The epoch the invite was spent in, so `spentIn` holds across restarts.
      this.#records.push(epoch === undefined ? { invite, eventId } : { invite, eventId, epoch });
      if (!this.#loading) {
        // Core's record() is synchronous, so the write starts here and is not
        // awaited. A crash before it lands loses only this record, and the
        // stored envelope brings it back when membership is rebuilt at start.
        const snapshot = [...this.#records];
        this.#writes = this.#writes
          .then(() => writePrivateJson(this.#path, snapshot))
          .catch((error: unknown) => {
            this.#failed = error;
          });
      }
    }
    return spend;
  }
}
