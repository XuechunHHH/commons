// Relay storage in a SQLite-backed Durable Object: one object per project,
// so each project's data lives in its own database. SQLite-backed Durable
// Objects are on Cloudflare's free plan.
//
// Writes through `ctx.storage.sql` are durable before the object's next
// outgoing message leaves (the output gate), so a spent invite is on disk
// before the envelope that spent it is forwarded.

import type { KeyRecord, RelayManifest, SpentInvite } from "@commons/core";
import type { ProjectSnapshot, ProjectStorage, StoredRelayEnvelope } from "@commons/relay-core";

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS manifests (version INTEGER PRIMARY KEY, body TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS envelopes (event_id TEXT PRIMARY KEY, author TEXT NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL, length INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS key_records (hash TEXT PRIMARY KEY, event_id TEXT NOT NULL, body TEXT NOT NULL, length INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS tombstones (event_id TEXT PRIMARY KEY)",
  "CREATE TABLE IF NOT EXISTS bundles (id TEXT PRIMARY KEY, body TEXT NOT NULL, length INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS device_authors (device TEXT PRIMARY KEY, author TEXT NOT NULL)",
];

const META_PROJECT = "project";
const META_SPENT = "spent";
const META_ACTIVE = "active";

type Row = Record<string, SqlStorageValue>;

export class DurableProjectStorage implements ProjectStorage {
  readonly #storage: DurableObjectStorage;
  readonly #sql: SqlStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
    this.#sql = storage.sql;
  }

  #schemaReady = false;

  /** Whether the tables exist. A project that never got a manifest has none, and costs no writes. */
  #hasSchema(): boolean {
    if (!this.#schemaReady) {
      this.#schemaReady =
        this.#sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
          .toArray().length > 0;
    }
    return this.#schemaReady;
  }

  /** Whether this object ran the schema since it woke. */
  #schemaEnsured = false;

  /**
   * Creates any missing table before the first write of each wake, so a
   * project stored by an older version gains the tables added since.
   * `CREATE TABLE IF NOT EXISTS` changes nothing for a table that exists.
   */
  #write(): SqlStorage {
    if (!this.#schemaEnsured) {
      for (const statement of SCHEMA) {
        this.#sql.exec(statement);
      }
      this.#schemaReady = true;
      this.#schemaEnsured = true;
    }
    return this.#sql;
  }

  /** Whether a table exists, for tables newer than a project's first write. */
  #hasTable(name: string): boolean {
    return (
      this.#sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name)
        .toArray().length > 0
    );
  }

  #rows(query: string, ...params: SqlStorageValue[]): Row[] {
    if (!this.#hasSchema()) {
      return [];
    }
    return this.#sql.exec<Row>(query, ...params).toArray();
  }

  #meta(key: string): string | undefined {
    const value = this.#rows("SELECT value FROM meta WHERE key = ?", key)[0]?.value;
    return typeof value === "string" ? value : undefined;
  }

  #setMeta(key: string, value: string): void {
    this.#write().exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, value);
  }

  /**
   * The project this object stores, recorded with its first manifest. A
   * connection to a project that never sends one writes nothing.
   */
  get project(): string | undefined {
    return this.#meta(META_PROJECT);
  }

  async load(): Promise<ProjectSnapshot> {
    const manifests = this.#rows("SELECT body FROM manifests ORDER BY version").map((row) =>
      JSON.parse(String(row.body)),
    );
    const events = this.#rows("SELECT event_id, author FROM envelopes").map((row) => ({
      eventId: String(row.event_id),
      author: String(row.author),
    }));
    let usage = 0;
    for (const table of ["envelopes", "key_records", "bundles"]) {
      usage += Number(
        this.#rows(`SELECT COALESCE(SUM(length), 0) AS total FROM ${table}`)[0]?.total ?? 0,
      );
    }
    const spent = this.#meta(META_SPENT);
    const active = this.#meta(META_ACTIVE);
    return {
      manifests,
      spentInvites: spent === undefined ? [] : (JSON.parse(spent) as SpentInvite[]),
      events,
      usage,
      lastActive: active === undefined ? undefined : Number(active),
    };
  }

  async appendManifest(version: number, manifest: RelayManifest): Promise<void> {
    if (version === 1) {
      this.#setMeta(META_PROJECT, manifest.project);
    }
    this.#write().exec(
      "INSERT INTO manifests (version, body) VALUES (?, ?)",
      version,
      JSON.stringify(manifest),
    );
  }

  async writeSpentInvites(spent: readonly SpentInvite[]): Promise<void> {
    this.#setMeta(META_SPENT, JSON.stringify(spent));
  }

  async getEnvelope(eventId: string): Promise<StoredRelayEnvelope | undefined> {
    const row = this.#rows("SELECT hash, body FROM envelopes WHERE event_id = ?", eventId)[0];
    return row === undefined
      ? undefined
      : { envelope: JSON.parse(String(row.body)), hash: String(row.hash) };
  }

  async putEnvelope(item: StoredRelayEnvelope, length: number): Promise<void> {
    this.#write().exec(
      "INSERT INTO envelopes (event_id, author, hash, body, length) VALUES (?, ?, ?, ?, ?)",
      item.envelope.eventId,
      item.envelope.author,
      item.hash,
      JSON.stringify(item.envelope),
      length,
    );
  }

  async getKeyRecord(envelopeHash: string): Promise<KeyRecord | undefined> {
    const row = this.#rows("SELECT body FROM key_records WHERE hash = ?", envelopeHash)[0];
    return row === undefined ? undefined : (JSON.parse(String(row.body)) as KeyRecord);
  }

  async putKeyRecord(envelopeHash: string, record: KeyRecord, length: number): Promise<void> {
    this.#write().exec(
      // Replaces a key record a torn upload left without its envelope.
      "INSERT OR REPLACE INTO key_records (hash, event_id, body, length) VALUES (?, ?, ?, ?)",
      envelopeHash,
      record.eventId,
      JSON.stringify(record),
      length,
    );
  }

  async retract(eventId: string): Promise<void> {
    this.#write().exec("INSERT OR IGNORE INTO tombstones (event_id) VALUES (?)", eventId);
    this.#write().exec("DELETE FROM key_records WHERE event_id = ?", eventId);
  }

  async isRetracted(eventId: string): Promise<boolean> {
    return this.#rows("SELECT 1 AS hit FROM tombstones WHERE event_id = ?", eventId).length > 0;
  }

  async getBundle(id: string): Promise<unknown | undefined> {
    const row = this.#rows("SELECT body FROM bundles WHERE id = ?", id)[0];
    return row === undefined ? undefined : JSON.parse(String(row.body));
  }

  async putBundle(id: string, bundle: unknown, length: number): Promise<void> {
    this.#write().exec(
      "INSERT OR IGNORE INTO bundles (id, body, length) VALUES (?, ?, ?)",
      id,
      JSON.stringify(bundle),
      length,
    );
  }

  async deleteBundle(id: string): Promise<void> {
    this.#write().exec("DELETE FROM bundles WHERE id = ?", id);
  }

  /** Records the activity time and moves the expiry alarm to 30 days after it. */
  async deviceAuthors(): Promise<ReadonlyMap<string, string>> {
    if (!this.#hasSchema() || !this.#hasTable("device_authors")) {
      return new Map();
    }
    return new Map(
      this.#rows("SELECT device, author FROM device_authors").map((row) => [
        String(row.device),
        String(row.author),
      ]),
    );
  }

  async bindDevice(device: string, author: string): Promise<void> {
    this.#write().exec(
      "INSERT OR IGNORE INTO device_authors (device, author) VALUES (?, ?)",
      device,
      author,
    );
  }

  async touch(now: number): Promise<void> {
    this.#setMeta(META_ACTIVE, String(now));
  }

  /** Moves the alarm to `at`, the project's next wake: an invite's expiry, or the idle expiry. */
  async scheduleWake(at: number): Promise<void> {
    const current = await this.#storage.getAlarm();
    if (current !== at) {
      await this.#storage.setAlarm(at);
    }
  }

  async destroy(): Promise<void> {
    await this.#storage.deleteAlarm();
    await this.#storage.deleteAll();
    this.#schemaReady = false;
    this.#schemaEnsured = false;
  }
}
