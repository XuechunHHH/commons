// @commons/core/snapshots: signed, hash-chained snapshot manifests over a
// Merkle tree of event IDs, the time slider's as-of and diff builders, and
// import of an exported `.rl` file.

export { importProject, readStoredEventIds, readStoredEvents } from "./export.js";
export {
  concatBytes,
  DIGEST_LENGTH,
  DigestLengthError,
  digest,
  fromHex,
  type HashFunction,
  SHA256,
  toHex,
} from "./hash.js";
export {
  encodeManifest,
  HASH_PATTERN,
  HOUR_MS,
  HOUR_PATTERN,
  hourOf,
  listDevices,
  loadEventIds,
  loadManifest,
  MANIFEST_SIGNING_CONTEXT,
  MANIFEST_VERSION,
  MAX_MANIFEST_SIG_LENGTH,
  type Manifest,
  type ManifestSigner,
  type ManifestVerifier,
  manifestHash,
  manifestSchema,
  manifestSigningBytes,
  readHead,
  type SnapshotEntry,
  SnapshotIntegrityError,
  SnapshotWriteError,
  type UnsignedManifest,
  type VerifyChainOptions,
  verifyChain,
  type WriteSnapshotOptions,
  type WriteSnapshotResult,
  writeSnapshot,
} from "./manifest.js";
export { EventIdError, merkleRoot, sortEventIds } from "./merkle.js";
export { retractKeyRecord, storeEnvelope, storeKeyRecord } from "./records.js";
export {
  type DiffSnapshotsOptions,
  diffSnapshots,
  type EventLoader,
  type EventsByKind,
  type OpenedSnapshot,
  type OpenSnapshotOptions,
  openSnapshot,
  type SnapshotDiff,
  UNREADABLE,
} from "./slider.js";
