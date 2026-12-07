// Snapshot manifests: once an hour with changes, each device writes a signed
// manifest of the event IDs it knows, linked to its previous manifest by
// hash. Rewriting any manifest, or the ID list it covers, breaks the chain.
//
// The hour and the event count are sealed with a subkey of the project key
// (LLD-05 `projectSubkey`, purpose `snapshotFields`), and so is each ID list,
// with its own subkey (`snapshotIdList`), padded to a bucket of
// ID_LIST_BUCKET IDs. Storage sees the
// hash chain, the Merkle root, the device, the key epoch and key ID, the
// signature, and each ID list's size, which gives the count only to within
// a bucket. It still sees when objects were written and how many envelopes
// there are. Every hash is BLAKE2b-256. Signing is a parameter: LLD-05's
// device keys supply the Ed25519 signer and verifier.

import { z } from "zod";
import { canonicalJson } from "../canonical.js";
import { cryptoPrimitives, projectKeyId, projectSubkey, wipeSubkey } from "../crypto/index.js";
import { MEMBER_ID_PATTERN, PROJECT_ID_PATTERN } from "../ids.js";
import {
  headKey,
  idsKey,
  manifestKey,
  putOnce,
  type SnapshotStorage,
  STORAGE_NAME_PATTERN,
} from "../storage/storage.js";
import {
  checkSnapshotVersion,
  SnapshotIntegrityError,
  SnapshotKeyError,
  SnapshotVersionError,
  SnapshotWriteError,
  storedVersion,
} from "./errors.js";
import { HASH_NAMES, type HashFunction, snapshotHash, toHex } from "./hash.js";
import { merkleRoot, sortEventIds } from "./merkle.js";

/**
 * The manifest schema version. Version 1 kept the hour and count in plain
 * text; version 2 sealed them with the project key itself; version 3 seals
 * them with the project key's `snapshotFields` subkey. Older versions are not
 * read: no real data exists in them.
 */
export const MANIFEST_VERSION = 3;

/** The longest signature string a manifest may carry. */
export const MAX_MANIFEST_SIG_LENGTH = 1_024;

/** The longest sealed field: a nonce, a small JSON object, and a tag, as base64url. */
export const MAX_SEALED_LENGTH = 256;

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
export const MANIFEST_SIGNING_CONTEXT = "commons/manifest/v3\n";

/**
 * The domain tag of the sealed field's associated data. The associated data
 * is every other unsigned field, so a sealed field cannot be moved to another
 * manifest.
 */
export const MANIFEST_SEALING_TAG = "commons/manifest-sealed/v3";

/** A device's signing key, as LLD-05 provides it. */
export type ManifestSigner = {
  /** The device ID, stored in each manifest. */
  readonly device: string;
  /** Signs `message` and returns the signature as a string. */
  sign(message: Uint8Array): Promise<string>;
};

/** Checks device signatures, as LLD-05 provides it. */
export type ManifestVerifier = {
  /**
   * Whether `sig` is `device`'s valid signature on `message`. The key for
   * `device` must come from the project's signed `DeviceAdded` events, never
   * from the storage that holds the manifest.
   */
  verify(device: string, message: Uint8Array, sig: string): Promise<boolean>;
};

/**
 * Returns the project key with this key ID in this epoch, or undefined if
 * this device never had it, as LLD-05's `openEnvelope` takes it.
 */
export type ProjectKeyFor = (epoch: number, keyId: string) => Uint8Array | undefined;

/** The project key a device seals new manifests with: the current epoch's. */
export type CurrentProjectKey = { epoch: number; key: Uint8Array };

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

/** The sealed part of a manifest, once opened. */
export const sealedFieldsSchema = z
  .object({ at: hourSchema, count: z.number().int().nonnegative() })
  .strict();

/** The hour of a manifest and the number of events it covers. */
export type SealedFields = z.infer<typeof sealedFieldsSchema>;

/** The manifest schema. Unknown fields are rejected. */
export const manifestSchema = z
  .object({
    v: z.literal(MANIFEST_VERSION),
    project: z.string().regex(PROJECT_ID_PATTERN),
    hash: z.enum(HASH_NAMES),
    root: z.string().regex(HASH_PATTERN),
    prev: z.string().regex(HASH_PATTERN).nullable(),
    device: z.string().regex(MEMBER_ID_PATTERN),
    epoch: z.number().int().nonnegative(),
    keyId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    sealed: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .max(MAX_SEALED_LENGTH),
    sig: z.string().min(1).max(MAX_MANIFEST_SIG_LENGTH),
  })
  .strict();

/**
 * A snapshot manifest as stored. `root` is the Merkle root over the event
 * IDs the device knew; `prev` is the hash of the device's previous manifest,
 * or null for its first; `epoch` and `keyId` name the project key `sealed`
 * was sealed with (LLD-05 key IDs);
 * `sealed` holds the hour and the event count (see SealedFields).
 */
export type Manifest = z.infer<typeof manifestSchema>;

/** A manifest without its signature: what the device signs. */
export type UnsignedManifest = Omit<Manifest, "sig">;

declare const VERIFIED: unique symbol;

/**
 * A manifest that passed every check, with its sealed fields opened. Only
 * `verifyChain` and `writeSnapshot` make one, so the time slider can only
 * open manifests that were checked.
 */
export type VerifiedSnapshot = {
  /** The hash the manifest is stored under. */
  readonly hash: string;
  readonly manifest: Manifest;
  readonly at: string;
  readonly count: number;
  readonly [VERIFIED]: true;
};

function verified(hash: string, manifest: Manifest, fields: SealedFields): VerifiedSnapshot {
  return { hash, manifest, at: fields.at, count: fields.count } as VerifiedSnapshot;
}

const UTF8 = new TextEncoder();
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });

/** The hour containing `ms` (epoch milliseconds), as `YYYY-MM-DDTHH:00:00Z`. */
export function hourOf(ms: number): string {
  if (!Number.isFinite(ms)) {
    throw new RangeError("not a time");
  }
  const hour = `${new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString().slice(0, 13)}:00:00Z`;
  // Years before 0 or after 9999 print with a sign and do not fit the pattern.
  if (!HOUR_PATTERN.test(hour)) {
    throw new RangeError("the time is outside the years 0 to 9999");
  }
  return hour;
}

/** The bytes a device signs for a manifest. */
export function manifestSigningBytes(manifest: UnsignedManifest): Uint8Array {
  const { v, project, hash, root, prev, device, epoch, keyId, sealed } = manifest;
  return UTF8.encode(
    MANIFEST_SIGNING_CONTEXT +
      canonicalJson({ v, project, hash, root, prev, device, epoch, keyId, sealed }),
  );
}

function sealingData(manifest: Omit<UnsignedManifest, "sealed">) {
  const { v, project, hash, root, prev, device, epoch, keyId } = manifest;
  return {
    tag: MANIFEST_SEALING_TAG,
    fields: [UTF8.encode(canonicalJson({ v, project, hash, root, prev, device, epoch, keyId }))],
  };
}

/** The stored form of a manifest: its canonical JSON. */
export function encodeManifest(manifest: Manifest): Uint8Array {
  return UTF8.encode(canonicalJson(manifest));
}

/** The hash a manifest is stored under. */
export async function manifestHash(manifest: Manifest): Promise<string> {
  return toHex((await snapshotHash()).digest(encodeManifest(manifest)));
}

function decodeJson(bytes: Uint8Array, what: string): unknown {
  try {
    return JSON.parse(UTF8_STRICT.decode(bytes));
  } catch {
    throw new SnapshotIntegrityError(`${what} is not JSON`);
  }
}

function keyFor(projectKeyFor: ProjectKeyFor, epoch: number, keyId: string): Uint8Array {
  const key = projectKeyFor(epoch, keyId);
  if (key === undefined) {
    throw new SnapshotKeyError(`no project key ${keyId} for epoch ${epoch}`);
  }
  return key;
}

/**
 * Opens a manifest's sealed hour and count with the project key of its
 * epoch. Throws SnapshotKeyError without that key, and
 * SnapshotIntegrityError if the sealed field does not open or is not valid.
 */
export async function openSealedFields(
  manifest: Manifest,
  projectKeyFor: ProjectKeyFor,
): Promise<SealedFields> {
  const crypto = await cryptoPrimitives();
  const key = await projectSubkey(
    keyFor(projectKeyFor, manifest.epoch, manifest.keyId),
    "snapshotFields",
  );
  let plain: Uint8Array;
  try {
    plain = crypto.open(
      crypto.fromBase64Url(manifest.sealed),
      sealingData(manifest),
      key,
      "snapshotFields",
    );
  } catch {
    throw new SnapshotIntegrityError("a manifest's sealed hour and count do not open");
  } finally {
    wipeSubkey(key);
  }
  const parsed = sealedFieldsSchema.safeParse(decodeJson(plain, "a manifest's sealed field"));
  if (!parsed.success) {
    throw new SnapshotIntegrityError("a manifest's sealed hour and count are not valid");
  }
  return parsed.data;
}

/**
 * Reads the manifest stored under `manifestHashHex`, checking that its bytes
 * hash to that key, that it is a valid manifest, and that the bytes are its
 * canonical form, so one signed manifest cannot be stored under two hashes.
 * The signature and the sealed field are not checked here; `verifyChain`
 * checks them.
 */
export async function loadManifest(
  storage: SnapshotStorage,
  manifestHashHex: string,
): Promise<Manifest> {
  if (!HASH_PATTERN.test(manifestHashHex)) {
    throw new SnapshotIntegrityError(`not a manifest hash: ${JSON.stringify(manifestHashHex)}`);
  }
  const hash = await snapshotHash();
  const bytes = await storage.get(manifestKey(manifestHashHex));
  if (bytes === undefined) {
    throw new SnapshotIntegrityError(`manifest ${manifestHashHex} is missing`);
  }
  if (toHex(hash.digest(bytes)) !== manifestHashHex) {
    throw new SnapshotIntegrityError(`manifest ${manifestHashHex} does not match its hash`);
  }
  const value = decodeJson(bytes, `manifest ${manifestHashHex}`);
  checkSnapshotVersion(value, MANIFEST_VERSION, `manifest ${manifestHashHex}`);
  const parsed = manifestSchema.safeParse(value);
  if (!parsed.success) {
    throw new SnapshotIntegrityError(`manifest ${manifestHashHex} is not a valid manifest`);
  }
  const canonical = encodeManifest(parsed.data);
  if (canonical.length !== bytes.length || canonical.some((byte, i) => byte !== bytes[i])) {
    throw new SnapshotIntegrityError(`manifest ${manifestHashHex} is not in canonical form`);
  }
  return parsed.data;
}

/** The exact length of the canonical JSON of `count` event IDs. */
export function idListLength(count: number): number {
  // `[`, `]`, each ID as 64 digits in quotes, and a comma between two IDs.
  return count === 0 ? 2 : 2 + 66 * count + (count - 1);
}

/**
 * ID lists are padded to a multiple of this many IDs before they are sealed,
 * so a list's stored size gives the event count only to within this many.
 */
export const ID_LIST_BUCKET = 64;

/**
 * The stored ID list's version. Version 1 sealed the list with the project
 * key itself; version 2 uses the project key's `snapshotIdList` subkey.
 */
export const ID_LIST_VERSION = 2;

/** The domain tag of a sealed ID list's associated data. */
export const ID_LIST_SEALING_TAG = "commons/id-list/v2";

// The length of the padded plaintext for `count` IDs.
const paddedLength = (count: number) =>
  idListLength(Math.ceil(Math.max(count, 1) / ID_LIST_BUCKET) * ID_LIST_BUCKET);

// The largest stored ID list for `count` IDs: the sealed, padded text as
// base64url, plus a nonce, a tag, and the small JSON wrapper.
const sealedIdListMaxBytes = (count: number) =>
  Math.ceil(((paddedLength(count) + 64) * 4) / 3) + 512;

const sealedIdListSchema = z
  .object({
    v: z.literal(ID_LIST_VERSION),
    epoch: z.number().int().nonnegative(),
    keyId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    sealed: z.string().regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();

function idListSealingData(project: string, root: string, epoch: number, keyId: string) {
  return {
    tag: ID_LIST_SEALING_TAG,
    fields: [UTF8.encode(canonicalJson({ v: ID_LIST_VERSION, project, root, epoch, keyId }))],
  };
}

/**
 * The stored form of an ID list: the sorted IDs as canonical JSON, padded with
 * spaces to a whole bucket and sealed with the project key's `snapshotIdList`
 * subkey, bound to the project and the root. Storage learns the count only to
 * within ID_LIST_BUCKET. `sealing.key` is the project key itself.
 */
export async function sealIdList(
  ids: readonly string[],
  sealing: { project: string; root: string; epoch: number; keyId: string; key: Uint8Array },
): Promise<Uint8Array> {
  const crypto = await cryptoPrimitives();
  const text = canonicalJson([...ids]);
  const padded = text + " ".repeat(paddedLength(ids.length) - text.length);
  const key = await projectSubkey(sealing.key, "snapshotIdList");
  let sealed: Uint8Array;
  try {
    sealed = crypto.seal(
      UTF8.encode(padded),
      idListSealingData(sealing.project, sealing.root, sealing.epoch, sealing.keyId),
      key,
      "snapshotIdList",
    );
  } finally {
    wipeSubkey(key);
  }
  return UTF8.encode(
    canonicalJson({
      v: ID_LIST_VERSION,
      epoch: sealing.epoch,
      keyId: sealing.keyId,
      sealed: crypto.toBase64Url(sealed),
    }),
  );
}

// ID lists already checked against their root, per storage. A list is stored
// under its root, so once checked it is kept in memory and not read again.
// Only the most recent few per storage are kept.
const CHECKED_ID_LISTS = new WeakMap<SnapshotStorage, Map<string, readonly string[]>>();
const CHECKED_ID_LISTS_PER_STORAGE = 16;

function remember(storage: SnapshotStorage, root: string, ids: readonly string[]): void {
  let lists = CHECKED_ID_LISTS.get(storage);
  if (lists === undefined) {
    lists = new Map();
    CHECKED_ID_LISTS.set(storage, lists);
  }
  lists.delete(root);
  lists.set(root, Object.freeze([...ids]));
  if (lists.size > CHECKED_ID_LISTS_PER_STORAGE) {
    const oldest = lists.keys().next().value;
    if (oldest !== undefined) {
      lists.delete(oldest);
    }
  }
}

/** Where an ID list is read from, and the keys to open it. */
export type IdListSource = {
  storage: SnapshotStorage;
  project: string;
  projectKeyFor: ProjectKeyFor;
};

/**
 * Reads the sealed event IDs stored under Merkle root `root`, opens them
 * with the project key named in the stored wrapper, and checks that there
 * are `count` of them, sorted and unique, padded as `sealIdList` pads, and
 * that they hash to `root`. The stored size is capped from `count` before
 * the bytes are read.
 */
export async function loadEventIds(
  source: IdListSource,
  root: string,
  count: number,
): Promise<readonly string[]> {
  const { storage, project, projectKeyFor } = source;
  const cached = CHECKED_ID_LISTS.get(storage)?.get(root);
  if (cached !== undefined) {
    if (cached.length !== count) {
      throw new SnapshotIntegrityError(`the ID list for root ${root} has the wrong count`);
    }
    return cached;
  }
  const crypto = await cryptoPrimitives();
  const hash = await snapshotHash();
  const bytes = await storage.get(idsKey(root), { maxBytes: sealedIdListMaxBytes(count) });
  if (bytes === undefined) {
    throw new SnapshotIntegrityError(`the ID list for root ${root} is missing`);
  }
  const stored = decodeJson(bytes, `the ID list for root ${root}`);
  const what = `the ID list for root ${root}`;
  // The stored `v` is outside the sealed data, so it is checked only after
  // trying to open the list as this version: a list that opens is authentic,
  // and a different `v` on it is tampering, not an old format.
  const otherVersion = storedVersion(stored, ID_LIST_VERSION);
  const wrapper = sealedIdListSchema.safeParse(
    otherVersion === undefined ? stored : { ...(stored as object), v: ID_LIST_VERSION },
  );
  if (!wrapper.success) {
    if (otherVersion !== undefined) {
      throw new SnapshotVersionError(what, otherVersion, ID_LIST_VERSION);
    }
    throw new SnapshotIntegrityError(`${what} is not a sealed list`);
  }
  const { epoch, keyId, sealed } = wrapper.data;
  const key = await projectSubkey(keyFor(projectKeyFor, epoch, keyId), "snapshotIdList");
  let text: string;
  try {
    text = UTF8_STRICT.decode(
      crypto.open(
        crypto.fromBase64Url(sealed),
        idListSealingData(project, root, epoch, keyId),
        key,
        "snapshotIdList",
      ),
    );
  } catch {
    if (otherVersion !== undefined) {
      throw new SnapshotVersionError(what, otherVersion, ID_LIST_VERSION);
    }
    throw new SnapshotIntegrityError(`${what} does not open`);
  } finally {
    wipeSubkey(key);
  }
  if (otherVersion !== undefined) {
    throw new SnapshotIntegrityError(
      `${what} opens as version ${ID_LIST_VERSION}, but its stored version was changed`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SnapshotIntegrityError(`the ID list for root ${root} is not JSON`);
  }
  if (!Array.isArray(value) || value.length !== count) {
    throw new SnapshotIntegrityError(`the ID list for root ${root} has the wrong count`);
  }
  let sorted: string[];
  try {
    sorted = sortEventIds(value);
  } catch {
    throw new SnapshotIntegrityError(
      `the ID list for root ${root} holds a value that is not an event ID`,
    );
  }
  const canonical = canonicalJson(sorted);
  if (
    sorted.length !== value.length ||
    text.length !== paddedLength(count) ||
    !text.startsWith(canonical) ||
    text.slice(canonical.length).trim() !== ""
  ) {
    throw new SnapshotIntegrityError(`the ID list for root ${root} is not sorted and padded`);
  }
  if (merkleRoot(sorted, hash) !== root) {
    throw new SnapshotIntegrityError(`the ID list for root ${root} does not match the root`);
  }
  remember(storage, root, sorted);
  return CHECKED_ID_LISTS.get(storage)?.get(root) ?? sorted;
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
    throw new SnapshotIntegrityError(`the head of device ${device} is not text`);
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
  /** The current epoch's project key: the new manifest is sealed with it. */
  projectKey: CurrentProjectKey;
  /** The project keys this device holds, to open the previous manifest. */
  projectKeyFor: ProjectKeyFor;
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
  latest: VerifiedSnapshot | undefined;
};

type Previous = { snapshot: VerifiedSnapshot; ids: () => Promise<readonly string[]> };

async function readPrevious(options: WriteSnapshotOptions, headHash: string): Promise<Previous> {
  const { storage, project, signer, projectKeyFor } = options;
  const manifest = await loadManifest(storage, headHash);
  if (manifest.project !== project || manifest.device !== signer.device) {
    throw new SnapshotIntegrityError(`the head of device ${signer.device} is another chain`);
  }
  const fields = await openSealedFields(manifest, projectKeyFor);
  return {
    // The head is the device's own last manifest (checked against lastHead).
    snapshot: verified(headHash, manifest, fields),
    ids: () => loadEventIds({ storage, project, projectKeyFor }, manifest.root, fields.count),
  };
}

/**
 * Writes the device's manifest for the hour containing `at`, if its events
 * changed since its last manifest. Everything is built and checked first;
 * then it writes the ID list, then the manifest, then moves the device's
 * head, so the head never points at something missing and a failed call
 * writes nothing.
 *
 * Store each event's envelope and key record with `storeSealed` first: this
 * writes only the ID list, the manifest, and the head.
 *
 * Throws SnapshotIntegrityError if the head in storage is not `lastHead`,
 * SnapshotKeyError without the project key it needs, and SnapshotWriteError
 * if the device already wrote a manifest for this hour or a later one, or if
 * the events leave out any event in its previous manifest: events are never
 * removed, so that would rewrite history.
 */
export async function writeSnapshot(options: WriteSnapshotOptions): Promise<WriteSnapshotResult> {
  const { storage, project, signer, projectKey } = options;
  const { epoch, key } = projectKey;
  if (!PROJECT_ID_PATTERN.test(project)) {
    throw new SnapshotWriteError(`not a project ID: ${JSON.stringify(project)}`);
  }
  if (!MEMBER_ID_PATTERN.test(signer.device) || !STORAGE_NAME_PATTERN.test(signer.device)) {
    throw new SnapshotWriteError(`not a device ID: ${JSON.stringify(signer.device)}`);
  }
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new SnapshotWriteError(`not a key epoch: ${epoch}`);
  }
  const at = hourOf(options.at);
  const ids = sortEventIds(options.eventIds);
  let keyId: string;
  try {
    keyId = await projectKeyId(project, epoch, key);
  } catch {
    throw new SnapshotWriteError("the project key is not a valid key for this epoch");
  }
  const hash = await snapshotHash();
  const root = merkleRoot(ids, hash);

  const headHash = await readHead(storage, signer.device);
  if (headHash !== (options.lastHead ?? undefined)) {
    throw new SnapshotIntegrityError(
      `the head of device ${signer.device} in storage is not the last manifest it wrote`,
    );
  }
  const previous = headHash === undefined ? undefined : await readPrevious(options, headHash);
  if (previous !== undefined) {
    if (previous.snapshot.manifest.root === root) {
      return { written: false, latest: previous.snapshot };
    }
    if (at <= previous.snapshot.at) {
      throw new SnapshotWriteError(`device ${signer.device} already has a manifest for ${at}`);
    }
    const known = new Set(ids);
    const dropped = (await previous.ids()).filter((id) => !known.has(id));
    if (dropped.length > 0) {
      throw new SnapshotWriteError(
        `the events leave out ${dropped.length} event(s) of the previous manifest`,
      );
    }
  }

  const manifest = await buildManifest({
    project,
    root,
    prev: previous?.snapshot.hash ?? null,
    device: signer.device,
    epoch,
    keyId,
    fields: { at, count: ids.length },
    key,
    signer,
  });
  const bytes = encodeManifest(manifest);
  const manifestHashHex = toHex(hash.digest(bytes));
  await putOnce(storage, idsKey(root), await sealIdList(ids, { project, root, epoch, keyId, key }));
  await putOnce(storage, manifestKey(manifestHashHex), bytes);
  await storage.put(headKey(signer.device), UTF8.encode(manifestHashHex));
  remember(storage, root, ids);
  return {
    written: true,
    latest: verified(manifestHashHex, manifest, { at, count: ids.length }),
  };
}

/** What `buildManifest` needs. */
export type BuildInput = {
  project: string;
  root: string;
  prev: string | null;
  device: string;
  epoch: number;
  keyId: string;
  fields: SealedFields;
  key: Uint8Array;
  signer: ManifestSigner;
};

/**
 * Seals and signs a manifest. `writeSnapshot` calls it after its checks.
 * Exported for tests that need a validly signed manifest with chosen
 * fields; not part of the package's entry point.
 */
export async function buildManifest(input: BuildInput): Promise<Manifest> {
  const crypto = await cryptoPrimitives();
  const hash: HashFunction = await snapshotHash();
  const header = {
    v: MANIFEST_VERSION,
    project: input.project,
    hash: hash.name,
    root: input.root,
    prev: input.prev,
    device: input.device,
    epoch: input.epoch,
    keyId: input.keyId,
  } as const;
  const key = await projectSubkey(input.key, "snapshotFields");
  let sealed: string;
  try {
    sealed = crypto.toBase64Url(
      crypto.seal(
        UTF8.encode(canonicalJson(input.fields)),
        sealingData(header),
        key,
        "snapshotFields",
      ),
    );
  } finally {
    wipeSubkey(key);
  }
  const unsigned: UnsignedManifest = { ...header, sealed };
  const manifest = { ...unsigned, sig: await input.signer.sign(manifestSigningBytes(unsigned)) };
  if (!manifestSchema.safeParse(manifest).success) {
    throw new SnapshotWriteError("the signer returned a signature a manifest cannot hold");
  }
  return manifest;
}

/** What `verifyChain` needs. */
export type VerifyChainOptions = {
  storage: SnapshotStorage;
  project: string;
  device: string;
  verifier: ManifestVerifier;
  /** The project keys the caller holds, to open each manifest's hour and count. */
  projectKeyFor: ProjectKeyFor;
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
 * returns the snapshots oldest first, with their hours and counts opened.
 * Throws SnapshotIntegrityError if any manifest is missing, does not match
 * its hash, is not canonical, is signed badly, belongs to another project
 * or device, has a sealed field that does not open, is not in a later hour
 * with at least as many events as the one before it, or (with
 * `checkEventIds`) has an ID list that does not match or drops an event, or
 * if the chain does not hold `knownHead`. Throws SnapshotKeyError without a
 * project key the chain needs. A device with no head has an empty chain.
 *
 * Without `knownHead`, a head moved back to an older manifest of the same
 * chain is not detected: the head is not signed.
 */
export async function verifyChain(options: VerifyChainOptions): Promise<VerifiedSnapshot[]> {
  const { storage, project, device, verifier, projectKeyFor } = options;
  const newestFirst: VerifiedSnapshot[] = [];
  const seen = new Set<string>();
  let next = await readHead(storage, device);
  while (next !== undefined) {
    if (seen.has(next)) {
      throw new SnapshotIntegrityError(`the chain of device ${device} loops at ${next}`);
    }
    seen.add(next);
    const manifest = await loadManifest(storage, next);
    if (manifest.project !== project) {
      throw new SnapshotIntegrityError(`manifest ${next} belongs to another project`);
    }
    if (manifest.device !== device) {
      throw new SnapshotIntegrityError(`manifest ${next} belongs to another device`);
    }
    if (!(await verifier.verify(device, manifestSigningBytes(manifest), manifest.sig))) {
      throw new SnapshotIntegrityError(`manifest ${next} has a bad signature`);
    }
    const fields = await openSealedFields(manifest, projectKeyFor);
    const newer = newestFirst[newestFirst.length - 1];
    if (newer !== undefined && (newer.at <= fields.at || newer.count < fields.count)) {
      throw new SnapshotIntegrityError(`manifest ${next} is out of order in the chain`);
    }
    newestFirst.push(verified(next, manifest, fields));
    next = manifest.prev ?? undefined;
  }
  if (options.knownHead !== undefined && !seen.has(options.knownHead)) {
    throw new SnapshotIntegrityError(
      `the chain of device ${device} no longer holds manifest ${options.knownHead}`,
    );
  }
  const chain = newestFirst.reverse();
  if (options.checkEventIds ?? true) {
    let earlier: ReadonlySet<string> = new Set<string>();
    for (const snapshot of chain) {
      const ids = await loadEventIds(
        { storage, project, projectKeyFor },
        snapshot.manifest.root,
        snapshot.count,
      );
      const current = new Set(ids);
      for (const id of earlier) {
        if (!current.has(id)) {
          throw new SnapshotIntegrityError(`manifest ${snapshot.hash} drops event ${id}`);
        }
      }
      earlier = current;
    }
  }
  return chain;
}
