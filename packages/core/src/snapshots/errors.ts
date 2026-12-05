// The errors snapshot code throws.

/** Thrown when stored snapshot data fails a check: tampering, corruption, or a wrong key. */
export class SnapshotIntegrityError extends Error {
  override readonly name: string = "SnapshotIntegrityError";
}

/**
 * Thrown when stored snapshot data is of a version this code does not read:
 * an older format it no longer opens, or a newer one. Not tampering, so the
 * caller can tell the person to upgrade or to export again.
 */
export class SnapshotVersionError extends SnapshotIntegrityError {
  override readonly name = "SnapshotVersionError";
  readonly found: number;
  readonly reads: number;

  constructor(what: string, found: number, reads: number) {
    super(
      `${what} is version ${found}, ${found < reads ? "an older format" : "a newer format"}; this code reads version ${reads}`,
    );
    this.found = found;
    this.reads = reads;
  }
}

/**
 * Throws SnapshotVersionError when `value` is an object whose `v` is a whole
 * number other than `reads`. Anything else is left to the schema.
 */
export function checkSnapshotVersion(value: unknown, reads: number, what: string): void {
  if (typeof value !== "object" || value === null) {
    return;
  }
  const found = (value as { v?: unknown }).v;
  if (typeof found === "number" && Number.isSafeInteger(found) && found !== reads) {
    throw new SnapshotVersionError(what, found, reads);
  }
}

/** Thrown when a snapshot cannot be written as asked. */
export class SnapshotWriteError extends Error {
  override readonly name = "SnapshotWriteError";
}

/** Thrown when the caller has no project key for the epoch a manifest was sealed with. */
export class SnapshotKeyError extends Error {
  override readonly name = "SnapshotKeyError";
}
