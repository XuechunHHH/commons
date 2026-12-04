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
  checkSize,
  DELETABLE_PREFIX,
  envelopeKey,
  type GetOptions,
  headKey,
  idsKey,
  keyRecordKey,
  manifestKey,
  type ParsedKey,
  parseDeletableKey,
  parseStorageKey,
  putOnce,
  readLimit,
  type SnapshotStorage,
  STORAGE_MAX_BYTES,
  STORAGE_NAME_PATTERN,
  STORAGE_PREFIXES,
  StorageKeyError,
  type StoragePrefix,
  StorageSizeError,
  tombstoneKey,
} from "./storage.js";
