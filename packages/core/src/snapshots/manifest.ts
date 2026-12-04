// Snapshot manifests: once an hour with changes, each device writes a signed
// manifest of the event IDs it knows, linked to its previous manifest by
// hash. Rewriting any manifest, or the ID list it covers, breaks the chain.
//
// Signing is a parameter. LLD-05 supplies the Ed25519 signer and verifier.

import { z } from "zod";
import { canonicalJson } from "../canonical.js";
import { MEMBER_ID_PATTERN, PROJECT_ID_PATTERN } from "../ids.js";
import {
  headKey,
  idsKey,
  manifestKey,
  putOnce,
  type SnapshotStorage,
  STORAGE_NAME_PATTERN,
} from "../storage/storage.js";
import { digest, type HashFunction, toHex } from "./hash.js";
import { merkleRoot, sortEventIds } from "./merkle.js";

/** The manifest schema version. */
export const MANIFEST_VERSION = 1;

/** The longest signature string a manifest may carry. */
export const MAX_MANIFEST_SIG_LENGTH = 1_024;

/** A hash as stored in manifests and keys: 64 lowercase hex digits. */
export const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** An hour in UTC, as `YYYY-MM-DDTHH:00:00Z`. */
export const HOUR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/;

/** One hour, in milliseconds. */
export const HOUR_MS = 3_600_000;

/**
 * Put before the canonical JSON of a manifest when it is signed, so a
 * manifest signature can never be replayed as a signature on anything else
 * the device signs.
 */
export const MANIFEST_SIGNING_CONTEXT = "commons/manifest/v1\n";

/** A device's signing key, as LLD-05 will provide it. */
export type ManifestSigner = {
  /** The device ID, stored in each manifest. */
  readonly device: string;
  /** Signs `message` and returns the signature as a string. */
  sign(message: Uint8Array): Promise<string>;
};

/** Checks device signatures, as LLD-05 will provide it. */
export type ManifestVerifier = {
  /** Whether `sig` is `device`'s valid signature on `message`. */
  verify(device: string, message: Uint8Array, sig: string): Promise<boolean>;
};

const hourSchema = z
  .string()
  .regex(HOUR_PATTERN)
  .refine(
    (value) => {
      const time = Date.parse(value);
      return Number.isFinite(time) && hourOf(time) === value;
    },
    { message: "not a real hour" },
  );

/** The manifest schema. Unknown fields are rejected. */
export const manifestSchema = z
  .object({
    v: z.literal(MANIFEST_VERSION),
    project: z.string().regex(PROJECT_ID_PATTERN),
    at: hourSchema,
    hash: z.string().min(1).max(64),
    root: z.string().regex(HASH_PATTERN),
    count: z.number().int().nonnegative(),
    prev: z.string().regex(HASH_PATTERN).nullable(),
    device: z.string().regex(MEMBER_ID_PATTERN),
    sig: z.string().min(1).max(MAX_MANIFEST_SIG_LENGTH),
  })
  .strict();

/**
 * A snapshot manifest. `at` is the hour; `hash` names the hash function used
 * for `root`, `prev`, and the manifest's own key; `root` is the Merkle root
 * over the `count` event IDs the device knew; `prev` is the hash of the
 * device's previous manifest, or null for its first.
 */
export type Manifest = z.infer<typeof manifestSchema>;

/** A manifest without its signature: what the device signs. */
export type UnsignedManifest = Omit<Manifest, "sig">;

/** A manifest and the hash it is stored under. */
export type SnapshotEntry = { hash: string; manifest: Manifest };

/** Thrown when stored snapshot data fails a check: tampering, corruption, or a wrong key. */
export class SnapshotIntegrityError extends Error {
  override readonly name = "SnapshotIntegrityError";
}

/** Thrown when a snapshot cannot be written as asked. */
export class SnapshotWriteError extends Error {
  override readonly name = "SnapshotWriteError";
}

const UTF8 = new TextEncoder();
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });

/** The hour containing `ms` (epoch milliseconds), as `YYYY-MM-DDTHH:00:00Z`. */
export function hourOf(ms: number): string {
  if (!Number.isFinite(ms)) {
    throw new RangeError("not a time");
  }
  return `${new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString().slice(0, 13)}:00:00Z`;
}

/** The bytes a device signs for a manifest. */
export function manifestSigningBytes(manifest: UnsignedManifest): Uint8Array {
  const { v, project, at, hash, root, count, prev, device } = manifest;
  return UTF8.encode(
    MANIFEST_SIGNING_CONTEXT + canonicalJson({ v, project, at, hash, root, count, prev, device }),
  );
}

/** The stored form of a manifest: its canonical JSON. */
export function encodeManifest(manifest: Manifest): Uint8Array {
  return UTF8.encode(canonicalJson(manifest));
}

/** The hash a manifest is stored under. */
export async function manifestHash(manifest: Manifest, hash: HashFunction): Promise<string> {
  return toHex(await digest(hash, encodeManifest(manifest)));
}

function decodeJson(bytes: Uint8Array, what: string): unknown {
  try {
    return JSON.parse(UTF8_STRICT.decode(bytes));
  } catch {
    throw new SnapshotIntegrityError(`${what} is not JSON`);
  }
}

/**
 * Reads the manifest stored under `manifestHashHex`, checking that its bytes
 * hash to that key, that it is a valid manifest in canonical form, and that it
 * used `hash`. The signature is not checked here; `verifyChain` checks it.
 */
export async function loadManifest(
  storage: SnapshotStorage,
  manifestHashHex: string,
  hash: HashFunction,
): Promise<Manifest> {
  if (!HASH_PATTERN.test(manifestHashHex)) {
    throw new SnapshotIntegrityError(`not a manifest hash: ${JSON.stringify(manifestHashHex)}`);
  }
  const bytes = await storage.get(manifestKey(manifestHashHex));
  if (bytes === undefined) {
    throw new SnapshotIntegrityError(`manifest ${manifestHashHex} is missing`);
  }
  if (toHex(await digest(hash, bytes)) !== manifestHashHex) {
    throw new SnapshotIntegrityError(`manifest ${manifestHashHex} does not match its hash`);
  }
  const parsed = manifestSchema.safeParse(decodeJson(bytes, `manifest ${manifestHashHex}`));
  if (!parsed.success) {
    throw new SnapshotIntegrityError(`manifest ${manifestHashHex} is not a valid manifest`);
  }
  if (parsed.data.hash !== hash.name) {
    throw new SnapshotIntegrityError(
      `manifest ${manifestHashHex} uses ${parsed.data.hash}, not ${hash.name}`,
    );
  }
  return parsed.data;
}

/**
 * Reads the sorted event IDs stored under Merkle root `root`, and checks
 * that they are sorted, unique, and hash to `root`.
 */
export async function loadEventIds(
  storage: SnapshotStorage,
  root: string,
  hash: HashFunction,
): Promise<string[]> {
  const bytes = await storage.get(idsKey(root));
  if (bytes === undefined) {
    throw new SnapshotIntegrityError(`the ID list for root ${root} is missing`);
  }
  const value = decodeJson(bytes, `the ID list for root ${root}`);
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string")) {
    throw new SnapshotIntegrityError(`the ID list for root ${root} is not a list of IDs`);
  }
  let sorted: string[];
  try {
    sorted = sortEventIds(value);
  } catch {
    throw new SnapshotIntegrityError(`the ID list for root ${root} holds a value that is no ID`);
  }
  if (sorted.length !== value.length || sorted.some((id, index) => id !== value[index])) {
    throw new SnapshotIntegrityError(`the ID list for root ${root} is not sorted and unique`);
  }
  if ((await merkleRoot(sorted, hash)) !== root) {
    throw new SnapshotIntegrityError(`the ID list for root ${root} does not match the root`);
  }
  return sorted;
}

/** The hash of `device`'s latest manifest, or undefined if it has written none. */
export async function readHead(
  storage: SnapshotStorage,
  device: string,
): Promise<string | undefined> {
  const bytes = await storage.get(headKey(device));
  if (bytes === undefined) {
    return undefined;
  }
  let head: string;
  try {
    head = UTF8_STRICT.decode(bytes);
  } catch {
    head = "";
  }
  if (!HASH_PATTERN.test(head)) {
    throw new SnapshotIntegrityError(`the head of device ${device} is not a manifest hash`);
  }
  return head;
}

/** The devices with a head in `storage`, sorted. */
export async function listDevices(storage: SnapshotStorage): Promise<string[]> {
  const prefix = "heads/";
  return (await storage.list(prefix)).map((key) => key.slice(prefix.length));
}

/** What `writeSnapshot` needs. */
export type WriteSnapshotOptions = {
  storage: SnapshotStorage;
  project: string;
  /** Any time in the hour the snapshot is for, in epoch milliseconds. */
  at: number;
  /** Every event ID the device knows for the project. */
  eventIds: Iterable<string>;
  signer: ManifestSigner;
  hash: HashFunction;
  /**
   * The hash of the last manifest this device wrote for the project, or null
   * if it has written none. The device keeps it locally, outside the
   * storage, and saves `latest.hash` after each write. The head in storage
   * is not signed, so this is how a head that someone moved back, deleted,
   * or pointed at a forged manifest is caught before the device signs on
   * top of it.
   */
  lastHead: string | null;
};

/** What `writeSnapshot` did. */
export type WriteSnapshotResult = {
  /** False when nothing changed since the device's last manifest, so nothing was written. */
  written: boolean;
  /** The device's latest manifest after the call, or undefined if it has none. */
  latest: SnapshotEntry | undefined;
};

/**
 * Writes the device's manifest for the hour containing `at`, if its events
 * changed since its last manifest. It writes the ID list, then the
 * manifest, then moves the device's head, so the head never points at
 * something missing.
 *
 * Store each event's envelope and key record with `storeEnvelope` and
 * `storeKeyRecord` first: this writes only the ID list, the manifest, and
 * the head.
 *
 * Throws SnapshotIntegrityError if the head in storage is not `lastHead`.
 * Throws SnapshotWriteError if the device already wrote a manifest for this
 * hour or a later one, or if the events leave out any event in its previous
 * manifest: events are never removed, so that would rewrite history.
 */
export async function writeSnapshot(options: WriteSnapshotOptions): Promise<WriteSnapshotResult> {
  const { storage, project, signer, hash } = options;
  const at = hourOf(options.at);
  const ids = sortEventIds(options.eventIds);
  if (!PROJECT_ID_PATTERN.test(project)) {
    throw new SnapshotWriteError(`not a project ID: ${JSON.stringify(project)}`);
  }
  if (!MEMBER_ID_PATTERN.test(signer.device) || !STORAGE_NAME_PATTERN.test(signer.device)) {
    throw new SnapshotWriteError(`not a device ID: ${JSON.stringify(signer.device)}`);
  }
  const root = await merkleRoot(ids, hash);
  const headHash = await readHead(storage, signer.device);
  if (headHash !== (options.lastHead ?? undefined)) {
    throw new SnapshotIntegrityError(
      `the head of device ${signer.device} in storage is not the last manifest it wrote`,
    );
  }
  let prev: SnapshotEntry | undefined;
  if (headHash !== undefined) {
    const manifest = await loadManifest(storage, headHash, hash);
    if (manifest.project !== project || manifest.device !== signer.device) {
      throw new SnapshotIntegrityError(`the head of device ${signer.device} is another chain`);
    }
    prev = { hash: headHash, manifest };
    if (manifest.root === root) {
      return { written: false, latest: prev };
    }
    if (at <= manifest.at) {
      throw new SnapshotWriteError(`device ${signer.device} already has a manifest for ${at}`);
    }
    const known = new Set(ids);
    const dropped = (await loadEventIds(storage, manifest.root, hash)).filter(
      (id) => !known.has(id),
    );
    if (dropped.length > 0) {
      throw new SnapshotWriteError(
        `the events leave out ${dropped.length} event(s) of the previous manifest`,
      );
    }
  }
  await putOnce(storage, idsKey(root), UTF8.encode(canonicalJson(ids)));
  const unsigned: UnsignedManifest = {
    v: MANIFEST_VERSION,
    project,
    at,
    hash: hash.name,
    root,
    count: ids.length,
    prev: prev?.hash ?? null,
    device: signer.device,
  };
  const manifest: Manifest = {
    ...unsigned,
    sig: await signer.sign(manifestSigningBytes(unsigned)),
  };
  const parsed = manifestSchema.safeParse(manifest);
  if (!parsed.success) {
    throw new SnapshotWriteError("the signer returned a signature a manifest cannot hold");
  }
  const bytes = encodeManifest(manifest);
  const key = toHex(await digest(hash, bytes));
  await putOnce(storage, manifestKey(key), bytes);
  await storage.put(headKey(signer.device), UTF8.encode(key));
  return { written: true, latest: { hash: key, manifest } };
}

/** What `verifyChain` needs. */
export type VerifyChainOptions = {
  storage: SnapshotStorage;
  project: string;
  device: string;
  hash: HashFunction;
  verifier: ManifestVerifier;
  /**
   * Whether to read each manifest's ID list and check its root, its count,
   * and that no event is dropped from one manifest to the next. Default true.
   */
  checkEventIds?: boolean;
  /**
   * A manifest hash of this device's chain that the caller saw before, such
   * as the head it verified last time, kept outside the storage. The head in
   * storage is not signed, so without this a head moved back to an older
   * manifest, or deleted, gives a shorter chain that still verifies.
   */
  knownHead?: string;
};

/**
 * Walks `device`'s chain from its head back to its first manifest and
 * returns the manifests oldest first. Throws SnapshotIntegrityError if any
 * manifest is missing, does not match its hash, is signed badly, belongs to
 * another project or device, is not later than the one before it, or (with
 * `checkEventIds`) has an ID list that does not match or drops an event,
 * or if the chain does not hold `knownHead`. A device with no head has an
 * empty chain.
 *
 * Without `knownHead`, a head moved back to an older manifest of the same
 * chain is not detected: the head is not signed.
 */
export async function verifyChain(options: VerifyChainOptions): Promise<SnapshotEntry[]> {
  const { storage, project, device, hash, verifier } = options;
  const checkEventIds = options.checkEventIds ?? true;
  const newestFirst: SnapshotEntry[] = [];
  const seen = new Set<string>();
  let next = await readHead(storage, device);
  while (next !== undefined) {
    if (seen.has(next)) {
      throw new SnapshotIntegrityError(`the chain of device ${device} loops at ${next}`);
    }
    seen.add(next);
    const manifest = await loadManifest(storage, next, hash);
    if (manifest.project !== project) {
      throw new SnapshotIntegrityError(`manifest ${next} belongs to another project`);
    }
    if (manifest.device !== device) {
      throw new SnapshotIntegrityError(`manifest ${next} belongs to another device`);
    }
    if (!(await verifier.verify(device, manifestSigningBytes(manifest), manifest.sig))) {
      throw new SnapshotIntegrityError(`manifest ${next} has a bad signature`);
    }
    const newer = newestFirst[newestFirst.length - 1]?.manifest;
    if (newer !== undefined && (newer.at <= manifest.at || newer.count < manifest.count)) {
      throw new SnapshotIntegrityError(`manifest ${next} is out of order in the chain`);
    }
    newestFirst.push({ hash: next, manifest });
    next = manifest.prev ?? undefined;
  }
  if (options.knownHead !== undefined && !seen.has(options.knownHead)) {
    throw new SnapshotIntegrityError(
      `the chain of device ${device} no longer holds manifest ${options.knownHead}`,
    );
  }
  const chain = newestFirst.reverse();
  if (checkEventIds) {
    let earlier = new Set<string>();
    for (const { hash: key, manifest } of chain) {
      const ids = await loadEventIds(storage, manifest.root, hash);
      if (ids.length !== manifest.count) {
        throw new SnapshotIntegrityError(`manifest ${key} has the wrong count`);
      }
      const current = new Set(ids);
      for (const id of earlier) {
        if (!current.has(id)) {
          throw new SnapshotIntegrityError(`manifest ${key} drops event ${id}`);
        }
      }
      earlier = current;
    }
  }
  return chain;
}
