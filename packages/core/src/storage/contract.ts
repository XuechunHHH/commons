// The contract every storage plugin must pass. Each plugin's tests run every
// case on a fresh, empty storage. The cases throw on failure and import no
// test library, so a plugin package runs them with any runner.

import { type SnapshotStorage, StorageKeyError } from "./storage.js";

/** One contract case. `run` gets a fresh, empty storage and throws on failure. */
export type StorageContractCase = {
  name: string;
  run(storage: SnapshotStorage): Promise<void>;
};

const UTF8 = new TextEncoder();
const bytes = (text: string): Uint8Array => UTF8.encode(text);
const ID_A = "a".repeat(64);
const ID_B = "b".repeat(64);

function check(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`storage contract: ${message}`);
  }
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array): boolean {
  return a !== undefined && a.length === b.length && a.every((byte, index) => byte === b[index]);
}

async function rejectsKey(work: () => Promise<unknown>): Promise<boolean> {
  try {
    await work();
  } catch (error) {
    return error instanceof StorageKeyError;
  }
  return false;
}

// Keys a plugin must refuse: parent folders, nested paths, unknown prefixes,
// dots, an empty name, and a name that is too long.
const BAD_KEYS = [
  "envelopes/../heads/x",
  "envelopes/a/b",
  "../envelopes/x",
  "/envelopes/x",
  "secrets/x",
  "envelopes/x.tmp",
  "envelopes/",
  "envelopes",
  `envelopes/${"x".repeat(129)}`,
  "",
];

/** The cases. */
export const STORAGE_CONTRACT_CASES: readonly StorageContractCase[] = [
  {
    name: "get returns what put stored",
    async run(storage) {
      await storage.put(`envelopes/${ID_A}`, bytes("sealed"));
      check(sameBytes(await storage.get(`envelopes/${ID_A}`), bytes("sealed")), "round trip");
    },
  },
  {
    name: "get of a missing key returns undefined",
    async run(storage) {
      check((await storage.get(`manifests/${ID_A}`)) === undefined, "missing key");
      await storage.put(`keys/${ID_A}`, bytes("k"));
      check((await storage.get(`manifests/${ID_A}`)) === undefined, "other prefix");
    },
  },
  {
    name: "put replaces an earlier value",
    async run(storage) {
      await storage.put("heads/device-1", bytes("first"));
      await storage.put("heads/device-1", bytes("second, longer"));
      await storage.put("heads/device-1", bytes("third"));
      check(sameBytes(await storage.get("heads/device-1"), bytes("third")), "last write wins");
    },
  },
  {
    name: "empty bytes are stored and differ from a missing key",
    async run(storage) {
      await storage.put(`ids/${ID_A}`, new Uint8Array());
      const value = await storage.get(`ids/${ID_A}`);
      check(value !== undefined && value.length === 0, "empty value");
    },
  },
  {
    name: "every byte value survives",
    async run(storage) {
      const all = Uint8Array.from({ length: 256 }, (_, index) => index);
      await storage.put(`envelopes/${ID_A}`, all);
      check(sameBytes(await storage.get(`envelopes/${ID_A}`), all), "binary round trip");
    },
  },
  {
    name: "changing the bytes after put or get does not change what is stored",
    async run(storage) {
      const value = bytes("sealed");
      await storage.put(`envelopes/${ID_A}`, value);
      value[0] = 0;
      const read = await storage.get(`envelopes/${ID_A}`);
      check(sameBytes(read, bytes("sealed")), "input copied");
      if (read !== undefined) {
        read[0] = 0;
      }
      check(sameBytes(await storage.get(`envelopes/${ID_A}`), bytes("sealed")), "output copied");
    },
  },
  {
    name: "list returns only the prefix's keys, sorted",
    async run(storage) {
      await storage.put(`envelopes/${ID_B}`, bytes("b"));
      await storage.put(`envelopes/${ID_A}`, bytes("a"));
      await storage.put(`keys/${ID_A}`, bytes("k"));
      await storage.put("heads/device-1", bytes("h"));
      const listed = await storage.list("envelopes/");
      check(
        JSON.stringify(listed) === JSON.stringify([`envelopes/${ID_A}`, `envelopes/${ID_B}`]),
        `list envelopes/ gave ${JSON.stringify(listed)}`,
      );
      check((await storage.list("manifests/")).length === 0, "empty prefix lists nothing");
    },
  },
  {
    name: "delete removes a key and leaves the others",
    async run(storage) {
      await storage.put(`keys/${ID_A}`, bytes("a"));
      await storage.put(`keys/${ID_B}`, bytes("b"));
      await storage.put(`envelopes/${ID_A}`, bytes("e"));
      await storage.delete(`keys/${ID_A}`);
      check((await storage.get(`keys/${ID_A}`)) === undefined, "deleted");
      check(sameBytes(await storage.get(`keys/${ID_B}`), bytes("b")), "sibling kept");
      check(sameBytes(await storage.get(`envelopes/${ID_A}`), bytes("e")), "envelope kept");
      check(
        JSON.stringify(await storage.list("keys/")) === JSON.stringify([`keys/${ID_B}`]),
        "list after delete",
      );
    },
  },
  {
    name: "delete of a missing key does nothing",
    async run(storage) {
      await storage.delete(`keys/${ID_A}`);
      await storage.put(`keys/${ID_B}`, bytes("b"));
      await storage.delete(`keys/${ID_A}`);
      check(sameBytes(await storage.get(`keys/${ID_B}`), bytes("b")), "other key kept");
    },
  },
  {
    name: "bad keys and prefixes are refused",
    async run(storage) {
      for (const key of BAD_KEYS) {
        check(await rejectsKey(() => storage.put(key, bytes("x"))), `put ${JSON.stringify(key)}`);
        check(await rejectsKey(() => storage.get(key)), `get ${JSON.stringify(key)}`);
        check(await rejectsKey(() => storage.delete(key)), `delete ${JSON.stringify(key)}`);
      }
      for (const prefix of ["", "envelopes", "secrets/", "../"]) {
        check(
          await rejectsKey(() => storage.list(prefix as "envelopes/")),
          `list ${JSON.stringify(prefix)}`,
        );
      }
    },
  },
];
