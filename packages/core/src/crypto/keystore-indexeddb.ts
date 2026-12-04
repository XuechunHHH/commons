// The browser's secret store. Each secret is encrypted with AES-GCM under a
// Web Crypto key made with `extractable: false` and kept in the same
// IndexedDB database. Scripts on the page can use that key but cannot export
// it, so a copy of the database alone does not reveal the secrets.

import type { SecretStore } from "./keystore.js";
import { secretAssociatedData } from "./keystore.js";

export const SECRET_DB_NAME = "commons-keys";
const SECRET_DB_VERSION = 1;
const WRAPPING_KEY_STORE = "wrapping-key";
const SECRETS_STORE = "secrets";
const WRAPPING_KEY_ID = "aes-gcm";
const AES_KEY_BITS = 256;
const AES_GCM_IV_BYTES = 12;

interface StoredSecret {
  readonly iv: Uint8Array;
  readonly ciphertext: ArrayBuffer;
}

export interface IndexedDbSecretStoreOptions {
  /** Defaults to `globalThis.indexedDB`. */
  readonly indexedDB?: IDBFactory;
  /** Defaults to `globalThis.crypto`. */
  readonly crypto?: Crypto;
  readonly dbName?: string;
}

export class IndexedDbSecretStore implements SecretStore {
  readonly #factory: IDBFactory;
  readonly #crypto: Crypto;
  readonly #dbName: string;
  #db: Promise<IDBDatabase> | undefined;
  #wrappingKey: Promise<CryptoKey> | undefined;

  constructor(options: IndexedDbSecretStoreOptions = {}) {
    const factory = options.indexedDB ?? globalThis.indexedDB;
    const webCrypto = options.crypto ?? globalThis.crypto;
    if (factory === undefined || webCrypto?.subtle === undefined) {
      throw new Error("IndexedDB and Web Crypto are required");
    }
    this.#factory = factory;
    this.#crypto = webCrypto;
    this.#dbName = options.dbName ?? SECRET_DB_NAME;
  }

  async get(name: string): Promise<Uint8Array | undefined> {
    const db = await this.#open();
    const stored = await request<StoredSecret | undefined>(
      db.transaction(SECRETS_STORE, "readonly").objectStore(SECRETS_STORE).get(name),
    );
    if (stored === undefined) {
      return undefined;
    }
    const key = await this.#key();
    const plaintext = await this.#crypto.subtle.decrypt(
      { name: "AES-GCM", iv: new Uint8Array(stored.iv), additionalData: associatedData(name) },
      key,
      stored.ciphertext,
    );
    return new Uint8Array(plaintext);
  }

  async put(name: string, value: Uint8Array): Promise<void> {
    const db = await this.#open();
    const key = await this.#key();
    const iv = this.#crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
    // Web Crypto takes ArrayBuffer-backed views only, so copy, then wipe the copy.
    const plaintext = new Uint8Array(value);
    let ciphertext: ArrayBuffer;
    try {
      ciphertext = await this.#crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: associatedData(name) },
        key,
        plaintext,
      );
    } finally {
      plaintext.fill(0);
    }
    const record: StoredSecret = { iv, ciphertext };
    await complete(db, SECRETS_STORE, (store) => store.put(record, name));
  }

  async delete(name: string): Promise<void> {
    const db = await this.#open();
    await complete(db, SECRETS_STORE, (store) => store.delete(name));
  }

  /** Closes the database connection. The next call reopens it. */
  async close(): Promise<void> {
    const db = this.#db;
    this.#db = undefined;
    this.#wrappingKey = undefined;
    if (db !== undefined) {
      (await db).close();
    }
  }

  #open(): Promise<IDBDatabase> {
    this.#db ??= new Promise((resolve, reject) => {
      const open = this.#factory.open(this.#dbName, SECRET_DB_VERSION);
      open.onupgradeneeded = () => {
        open.result.createObjectStore(WRAPPING_KEY_STORE);
        open.result.createObjectStore(SECRETS_STORE);
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    return this.#db;
  }

  /** Loads the wrapping key, or makes and stores a new non-extractable one. */
  #key(): Promise<CryptoKey> {
    this.#wrappingKey ??= this.#loadOrCreateKey();
    return this.#wrappingKey;
  }

  async #loadOrCreateKey(): Promise<CryptoKey> {
    const db = await this.#open();
    const existing = await request<CryptoKey | undefined>(
      db
        .transaction(WRAPPING_KEY_STORE, "readonly")
        .objectStore(WRAPPING_KEY_STORE)
        .get(WRAPPING_KEY_ID),
    );
    if (existing !== undefined) {
      return existing;
    }
    const created = await this.#crypto.subtle.generateKey(
      { name: "AES-GCM", length: AES_KEY_BITS },
      false,
      ["encrypt", "decrypt"],
    );
    // `add` fails if another tab stored a key first; then use that one.
    try {
      await complete(db, WRAPPING_KEY_STORE, (store) => store.add(created, WRAPPING_KEY_ID));
      return created;
    } catch {
      const winner = await request<CryptoKey | undefined>(
        db
          .transaction(WRAPPING_KEY_STORE, "readonly")
          .objectStore(WRAPPING_KEY_STORE)
          .get(WRAPPING_KEY_ID),
      );
      if (winner === undefined) {
        throw new Error("could not store the wrapping key");
      }
      return winner;
    }
  }
}

function associatedData(name: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(secretAssociatedData(name));
}

function request<T>(req: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error);
  });
}

function complete(
  db: IDBDatabase,
  storeName: string,
  write: (store: IDBObjectStore) => IDBRequest,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    write(tx.objectStore(storeName));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
