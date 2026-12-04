// The errors snapshot code throws.

/** Thrown when stored snapshot data fails a check: tampering, corruption, or a wrong key. */
export class SnapshotIntegrityError extends Error {
  override readonly name = "SnapshotIntegrityError";
}

/** Thrown when a snapshot cannot be written as asked. */
export class SnapshotWriteError extends Error {
  override readonly name = "SnapshotWriteError";
}

/** Thrown when the caller has no project key for the epoch a manifest was sealed with. */
export class SnapshotKeyError extends Error {
  override readonly name = "SnapshotKeyError";
}
