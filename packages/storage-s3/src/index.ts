// @commons/storage-s3: snapshot storage in an S3-compatible bucket, through
// the AWS SDK for JavaScript v3. Runs in Node.js and the browser.

export {
  DAY_MS,
  MAX_RETAIN_DAYS,
  OBJECT_LOCKED_PREFIXES,
  S3_PREFIX_PATTERN,
  type S3Command,
  type S3ObjectLock,
  type S3Sender,
  type S3StorageOptions,
  s3Storage,
} from "./s3.js";
