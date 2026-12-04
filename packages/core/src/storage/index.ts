// @commons/core/storage: the storage plugin interface, the in-memory and
// OPFS plugins, and the contract every plugin passes.

export { STORAGE_CONTRACT_CASES, type StorageContractCase } from "./contract.js";
export { memoryStorage } from "./memory.js";
export {
  type OpfsDirectoryHandle,
  type OpfsFileHandle,
  type OpfsWritable,
  opfsStorage,
} from "./opfs.js";
export {
  assertStoragePrefix,
  envelopeKey,
  headKey,
  idsKey,
  keyRecordKey,
  manifestKey,
  type ParsedKey,
  parseStorageKey,
  putOnce,
  type SnapshotStorage,
  STORAGE_NAME_PATTERN,
  STORAGE_PREFIXES,
  StorageKeyError,
  type StoragePrefix,
} from "./storage.js";
