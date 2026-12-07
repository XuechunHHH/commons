// The errors snapshot code throws.

/** Thrown when stored snapshot data fails a check: tampering, corruption, or a wrong key. */
export class SnapshotIntegrityError extends Error {
  override readonly name: string = "SnapshotIntegrityError";
}

/**
 * Thrown when stored snapshot data is of a version this code does not read:
 * an older format it no longer opens, or a newer one. The caller can tell
 * the person to upgrade or to export again.
 *
 * The version number is read before the data is authenticated: a sealed ID
 * list is first tried as this version, but a manifest's or an envelope's
 * signature can only be checked in its own format. So the message says the
 * number is unverified, and the error is still a SnapshotIntegrityError.
 */
export class SnapshotVersionError extends SnapshotIntegrityError {
  override readonly name = "SnapshotVersionError";
  readonly found: number;
  readonly reads: number;

  constructor(what: string, found: number, reads: number) {
    super(
      `${what} says it is version ${found}, ${found < reads ? "an older format" : "a newer format"}; this code reads version ${reads} (the stored version number is unverified, so this may also be tampering)`,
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
  const found = storedVersion(value, reads);
  if (found !== undefined) {
    throw new SnapshotVersionError(what, found, reads);
  }
}

/** The whole-number `v` of `value` when it is not `reads`, or undefined. */
export function storedVersion(value: unknown, reads: number): number | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const found = (value as { v?: unknown }).v;
  return typeof found === "number" && Number.isSafeInteger(found) && found !== reads
    ? found
    : undefined;
}

/** Thrown when a snapshot cannot be written as asked. */
export class SnapshotWriteError extends Error {
  override readonly name = "SnapshotWriteError";
}

/** Thrown when the caller has no project key for the epoch a manifest was sealed with. */
export class SnapshotKeyError extends Error {
  override readonly name = "SnapshotKeyError";
}
