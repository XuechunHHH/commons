// A storage plugin on an S3-compatible bucket. The caller builds the S3Client
// with the endpoint and credentials the team supplies; this code never reads
// credentials itself. Every object it stores is already encrypted (envelopes
// and key records) or holds only hashes (manifests, ID lists, heads).
//
// With Object Lock, the objects that must never change (envelopes,
// manifests, and ID lists) are written with a retention date, so not even
// the bucket's owner can delete or overwrite them before it. Key records and
// heads are never locked: retraction deletes key records, and heads move.

import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  type ObjectLockMode,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import {
  assertStoragePrefix,
  parseStorageKey,
  type SnapshotStorage,
  type StoragePrefix,
} from "@commons/core/storage";

/** The commands the plugin sends. */
export type S3Command =
  | PutObjectCommand
  | GetObjectCommand
  | ListObjectsV2Command
  | DeleteObjectCommand;

/** The part of an S3Client the plugin uses. A real S3Client fits it. */
export type S3Sender = { send(command: S3Command): Promise<unknown> };

/** Object Lock retention for the objects that must never change. */
export type S3ObjectLock = {
  /** COMPLIANCE: no one can shorten it. GOVERNANCE: users with a special permission can. */
  mode: Extract<ObjectLockMode, "COMPLIANCE" | "GOVERNANCE">;
  /** Days each object is kept from when it is written, a whole number from 1. */
  retainDays: number;
};

/** What `s3Storage` needs. */
export type S3StorageOptions = {
  client: S3Sender;
  bucket: string;
  /** Put before every key, such as `projects/billing/`. Empty, or segments ending in `/`. */
  prefix?: string;
  /** Lock envelopes, manifests, and ID lists. The bucket must have Object Lock enabled. */
  objectLock?: S3ObjectLock;
  /** The time, in epoch milliseconds, for retention dates. Defaults to Date.now. */
  now?: () => number;
};

/** The shape of `prefix`: empty, or segments of letters, digits, `_`, or `-`, each ending in `/`. */
export const S3_PREFIX_PATTERN = /^(?:[A-Za-z0-9_-]+\/)*$/;

/** The prefixes whose objects are locked when Object Lock is on. */
export const OBJECT_LOCKED_PREFIXES: readonly StoragePrefix[] = [
  "envelopes/",
  "manifests/",
  "ids/",
];

const DAY_MS = 86_400_000;

// S3 reports a missing key as NoSuchKey, and some compatible stores only as
// a 404 status.
function isMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const { name, $metadata } = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return name === "NoSuchKey" || name === "NotFound" || $metadata?.httpStatusCode === 404;
}

type GetOutput = { Body?: { transformToByteArray(): Promise<Uint8Array> } };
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
    (!Number.isSafeInteger(objectLock.retainDays) || objectLock.retainDays < 1)
  ) {
    throw new RangeError("retainDays must be a whole number from 1");
  }
  return {
    async put(key, bytes) {
      const { prefix } = parseStorageKey(key);
      const lock =
        objectLock !== undefined && OBJECT_LOCKED_PREFIXES.includes(prefix)
          ? {
              ObjectLockMode: objectLock.mode,
              ObjectLockRetainUntilDate: new Date(now() + objectLock.retainDays * DAY_MS),
            }
          : {};
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: base + key,
          Body: bytes,
          ContentType: "application/octet-stream",
          ...lock,
        }),
      );
    },
    async get(key) {
      parseStorageKey(key);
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
        return new Uint8Array();
      }
      return output.Body.transformToByteArray();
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
      parseStorageKey(key);
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: base + key }));
    },
  };
}

function isStorageKey(key: string, prefix: StoragePrefix): boolean {
  try {
    return parseStorageKey(key).prefix === prefix;
  } catch {
    return false;
  }
}
