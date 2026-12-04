// A storage plugin on an S3-compatible bucket. The caller builds the S3Client
// with the endpoint and credentials the team supplies; this code never reads
// credentials itself. Every object it stores is already encrypted (envelopes
// and key records) or holds only hashes (manifests, ID lists, heads).
//
// Object Lock needs a versioned bucket, and it protects versions, not keys.
// With it on, envelopes, retraction tombstones, manifests, and ID lists are written with a retention
// date: in COMPLIANCE mode no one, the bucket owner included, can delete or
// replace a locked version before that date; in GOVERNANCE mode users with
// the bypass permission can. A later put or delete still adds a new version
// or a delete marker that readers see, and the hash checks in core catch a
// changed manifest or ID list. Key records and heads are never locked.
//
// On a versioned bucket, a delete without a version ID only hides the object
// behind a delete marker. So `delete` removes every version of the key, and
// fails if any is left, because retraction must leave no readable copy of a
// key record. That needs `s3:ListBucketVersions` and `s3:DeleteObjectVersion`.
// A bucket whose default retention locks every object would lock key records
// too; their delete then fails rather than reporting a retraction that did
// not happen.

import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  type ObjectLockMode,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import {
  assertStoragePrefix,
  checkSize,
  parseDeletableKey,
  parseStorageKey,
  readLimit,
  type SnapshotStorage,
  type StoragePrefix,
} from "@commons/core/storage";

/** The commands the plugin sends. */
export type S3Command =
  | PutObjectCommand
  | GetObjectCommand
  | ListObjectsV2Command
  | ListObjectVersionsCommand
  | DeleteObjectCommand;

/** The part of an S3Client the plugin uses. A real S3Client fits it. */
export type S3Sender = { send(command: S3Command): Promise<unknown> };

/** Object Lock retention for the objects that must never change. */
export type S3ObjectLock = {
  /** COMPLIANCE: no one can shorten it. GOVERNANCE: users with a special permission can. */
  mode: Extract<ObjectLockMode, "COMPLIANCE" | "GOVERNANCE">;
  /** Days each object is kept from when it is written, a whole number from 1 to MAX_RETAIN_DAYS. */
  retainDays: number;
};

/** What `s3Storage` needs. */
export type S3StorageOptions = {
  client: S3Sender;
  bucket: string;
  /** Put before every key, such as `projects/billing/`. Empty, or segments ending in `/`. */
  prefix?: string;
  /** Lock envelopes, tombstones, manifests, and ID lists. The bucket must have Object Lock enabled. */
  objectLock?: S3ObjectLock;
  /** The time, in epoch milliseconds, for retention dates. Defaults to Date.now. */
  now?: () => number;
};

/** The shape of `prefix`: empty, or segments of letters, digits, `_`, or `-`, each ending in `/`. */
export const S3_PREFIX_PATTERN = /^(?:[A-Za-z0-9_-]+\/)*$/;

/** The prefixes whose objects are locked when Object Lock is on. */
export const OBJECT_LOCKED_PREFIXES: readonly StoragePrefix[] = [
  "envelopes/",
  "retracted/",
  "manifests/",
  "ids/",
];

/** One day, in milliseconds. */
export const DAY_MS = 86_400_000;

/**
 * The longest retention, about ten years. COMPLIANCE retention cannot be
 * shortened, so a typo such as 36500 for 365 would lock objects for a century.
 */
export const MAX_RETAIN_DAYS = 3_650;

type S3Error = { name?: unknown; $metadata?: { httpStatusCode?: unknown } };

function errorParts(error: unknown): S3Error {
  return typeof error === "object" && error !== null ? (error as S3Error) : {};
}

// S3 reports a missing key as NoSuchKey, and some compatible stores only as
// a 404 status. A missing bucket is also a 404, but it is a setup error, not
// an empty storage: treating it as missing would start a new chain.
function isMissing(error: unknown): boolean {
  const { name, $metadata } = errorParts(error);
  if (name === "NoSuchBucket") {
    return false;
  }
  return name === "NoSuchKey" || name === "NotFound" || $metadata?.httpStatusCode === 404;
}

// A conditional write (`If-None-Match: *`) that found the key already there.
function isAlreadyThere(error: unknown): boolean {
  const { name, $metadata } = errorParts(error);
  return name === "PreconditionFailed" || $metadata?.httpStatusCode === 412;
}

type GetOutput = {
  ContentLength?: number;
  Body?: { transformToByteArray(): Promise<Uint8Array> };
};
type VersionsOutput = {
  Versions?: { Key?: string; VersionId?: string }[];
  DeleteMarkers?: { Key?: string; VersionId?: string }[];
  IsTruncated?: boolean;
  NextKeyMarker?: string;
  NextVersionIdMarker?: string;
};
type ListOutput = {
  Contents?: { Key?: string }[];
  IsTruncated?: boolean;
  NextContinuationToken?: string;
};

/** A storage on an S3-compatible bucket. */
export function s3Storage(options: S3StorageOptions): SnapshotStorage {
  const { client, bucket, objectLock } = options;
  const base = options.prefix ?? "";
  const now = options.now ?? Date.now;
  if (bucket.length === 0) {
    throw new TypeError("the bucket name is empty");
  }
  if (!S3_PREFIX_PATTERN.test(base)) {
    throw new TypeError(`not a key prefix: ${JSON.stringify(base)}`);
  }
  if (
    objectLock !== undefined &&
    (!Number.isSafeInteger(objectLock.retainDays) ||
      objectLock.retainDays < 1 ||
      objectLock.retainDays > MAX_RETAIN_DAYS)
  ) {
    throw new RangeError(`retainDays must be a whole number from 1 to ${MAX_RETAIN_DAYS}`);
  }
  return {
    async put(key, bytes) {
      const { prefix } = parseStorageKey(key);
      const locked = objectLock !== undefined && OBJECT_LOCKED_PREFIXES.includes(prefix);
      // A locked key is written once: `If-None-Match: *` makes S3 refuse a
      // second write, so no one can stack a new current version on top of it.
      const lock = locked
        ? {
            IfNoneMatch: "*",
            ObjectLockMode: objectLock.mode,
            ObjectLockRetainUntilDate: new Date(now() + objectLock.retainDays * DAY_MS),
          }
        : {};
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: base + key,
            Body: bytes,
            ContentType: "application/octet-stream",
            ...lock,
          }),
        );
      } catch (error) {
        // These keys are content-addressed, so the stored copy is the one to keep.
        if (!(locked && isAlreadyThere(error))) {
          throw error;
        }
      }
    },
    async get(key, options) {
      const limit = readLimit(key, options);
      let output: GetOutput;
      try {
        output = (await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: base + key }),
        )) as GetOutput;
      } catch (error) {
        if (isMissing(error)) {
          return undefined;
        }
        throw error;
      }
      if (output.Body === undefined) {
        throw new Error(`the store returned no body for ${key}`);
      }
      // The length is known before the body is read, when the store sends it.
      if (output.ContentLength !== undefined) {
        checkSize(key, output.ContentLength, limit);
      }
      const bytes = await output.Body.transformToByteArray();
      checkSize(key, bytes.length, limit);
      return bytes;
    },
    async list(prefix) {
      assertStoragePrefix(prefix);
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const output = (await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: base + prefix,
            ...(token === undefined ? {} : { ContinuationToken: token }),
          }),
        )) as ListOutput;
        for (const { Key } of output.Contents ?? []) {
          const key = Key?.startsWith(base) ? Key.slice(base.length) : undefined;
          // Skip objects this plugin would not have written.
          if (key !== undefined && isStorageKey(key, prefix)) {
            keys.push(key);
          }
        }
        token = output.IsTruncated ? output.NextContinuationToken : undefined;
      } while (token !== undefined);
      return keys.sort();
    },
    async delete(key) {
      parseDeletableKey(key);
      const target = base + key;
      const versionIds = await listVersionIds(client, bucket, target);
      if (versionIds.length === 0) {
        // An unversioned store that lists no versions: a plain delete removes the object.
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: target }));
        return;
      }
      for (const VersionId of versionIds) {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: target, VersionId }));
      }
      if ((await listVersionIds(client, bucket, target)).length > 0) {
        throw new Error(`a version of ${key} is still stored after deleting every version`);
      }
    },
  };
}

// Every version and delete marker of exactly `target`, across pages.
async function listVersionIds(client: S3Sender, bucket: string, target: string) {
  const ids: string[] = [];
  let keyMarker: string | undefined;
  let versionMarker: string | undefined;
  let truncated = false;
  do {
    const output = (await client.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: target,
        ...(keyMarker === undefined ? {} : { KeyMarker: keyMarker }),
        ...(versionMarker === undefined ? {} : { VersionIdMarker: versionMarker }),
      }),
    )) as VersionsOutput;
    for (const entry of [...(output.Versions ?? []), ...(output.DeleteMarkers ?? [])]) {
      if (entry.Key === target && entry.VersionId !== undefined) {
        ids.push(entry.VersionId);
      }
    }
    truncated = output.IsTruncated === true;
    keyMarker = output.NextKeyMarker;
    versionMarker = output.NextVersionIdMarker;
  } while (truncated);
  return ids;
}

function isStorageKey(key: string, prefix: StoragePrefix): boolean {
  try {
    return parseStorageKey(key).prefix === prefix;
  } catch {
    return false;
  }
}
