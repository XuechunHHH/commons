// @commons/core/snapshots: signed, hash-chained snapshot manifests over a
// Merkle tree of event IDs, with the hour and count sealed by the project
// key; the time slider's as-of and diff builders; the portable `.commons`
// event-log export and import; and import of a daemon's `.rl` file.

export {
  SnapshotIntegrityError,
  SnapshotKeyError,
  SnapshotVersionError,
  SnapshotWriteError,
} from "./errors.js";
export {
  EVENT_LOG_EXTENSION,
  EVENT_LOG_FORMAT,
  EVENT_LOG_VERSION,
  type EventLog,
  EventLogFormatError,
  EventLogVersionError,
  exportEventLog,
  type ImportEventLogOptions,
  type ImportEventLogResult,
  importEventLog,
  MAX_EVENT_LOG_BYTES,
  readEventLog,
  storeEventLog,
} from "./eventlog.js";
export { applyInBatches, importProject, readStoredEventIds, readStoredEvents } from "./export.js";
export { HASH_NAMES, type HashFunction, type HashName, snapshotHash } from "./hash.js";
export {
  type CurrentProjectKey,
  HOUR_MS,
  hourOf,
  listDevices,
  MANIFEST_VERSION,
  type Manifest,
  type ManifestSigner,
  type ManifestVerifier,
  type ProjectKeyFor,
  readHead,
  type VerifiedSnapshot,
  type VerifyChainOptions,
  verifyChain,
  type WriteSnapshotOptions,
  type WriteSnapshotResult,
  writeSnapshot,
} from "./manifest.js";
export { EventIdError, merkleRoot } from "./merkle.js";
export {
  isTombstoned,
  readSealed,
  retractKeyRecord,
  type StoredSealed,
  storeSealed,
} from "./records.js";
export {
  type DiffSnapshotsOptions,
  diffSnapshots,
  type EventLoader,
  type EventsByKind,
  type OpenedSnapshot,
  type OpenSnapshotOptions,
  openSnapshot,
  RETRACTED,
  type RetractedCheck,
  type SealedEventLoaderOptions,
  type SnapshotDiff,
  sealedEventLoader,
  snapshotsAt,
} from "./slider.js";
