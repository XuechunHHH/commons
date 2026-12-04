import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { STORAGE_CONTRACT_CASES, StorageKeyError, StorageSizeError } from "@commons/core/storage";
import { describe, expect, expectTypeOf, it } from "vitest";
import { DAY_MS, MAX_RETAIN_DAYS, type S3Command, type S3Sender, s3Storage } from "./s3.js";

const BUCKET = "team-snapshots";

// An in-memory fake of the S3 API the plugin uses. It never touches the
// network or any account. It models what matters for retraction and Object
// Lock: on a versioned bucket a put adds a version, a delete without a
// version ID adds a delete marker, and only a delete with a version ID
// removes a version, which fails while that version is locked. Listings
// return at most two entries a page, so pagination is exercised.
type Version = { id: string; body?: Uint8Array; until?: Date; mode?: string };

class FakeS3 implements S3Sender {
  readonly versions = new Map<string, Version[]>();
  readonly time = Date.UTC(2026, 11, 4);
  #next = 0;

  constructor(readonly versioned = false) {}

  // The current version of a key, unless it is missing or a delete marker.
  current(key: string): Version | undefined {
    const latest = this.versions.get(key)?.at(-1);
    return latest?.body === undefined ? undefined : latest;
  }

  #add(key: string, version: Omit<Version, "id">) {
    const list = this.versioned ? (this.versions.get(key) ?? []) : [];
    list.push({ id: this.versioned ? `v${this.#next++}` : "null", ...version });
    this.versions.set(key, list);
  }

  async send(command: S3Command): Promise<unknown> {
    const input = command.input as { Bucket?: string };
    if (input.Bucket !== BUCKET) {
      throw Object.assign(new Error("no such bucket"), {
        name: "NoSuchBucket",
        $metadata: { httpStatusCode: 404 },
      });
    }
    if (command instanceof PutObjectCommand) {
      const { Key, Body, IfNoneMatch, ObjectLockMode, ObjectLockRetainUntilDate } = command.input;
      if (IfNoneMatch === "*" && this.current(String(Key)) !== undefined) {
        throw Object.assign(new Error("precondition failed"), {
          name: "PreconditionFailed",
          $metadata: { httpStatusCode: 412 },
        });
      }
      this.#add(String(Key), {
        body: (Body as Uint8Array).slice(),
        ...(ObjectLockMode === undefined ? {} : { mode: ObjectLockMode }),
        ...(ObjectLockRetainUntilDate === undefined
          ? {}
          : { until: new Date(ObjectLockRetainUntilDate) }),
      });
      return {};
    }
    if (command instanceof GetObjectCommand) {
      const object = this.current(String(command.input.Key));
      if (object?.body === undefined) {
        throw Object.assign(new Error("missing"), {
          name: "NoSuchKey",
          $metadata: { httpStatusCode: 404 },
        });
      }
      const copy = object.body.slice();
      return { ContentLength: copy.length, Body: { transformToByteArray: async () => copy } };
    }
    if (command instanceof ListObjectsV2Command) {
      const { Prefix = "", ContinuationToken } = command.input;
      const keys = [...this.versions.keys()]
        .filter((key) => key.startsWith(Prefix) && this.current(key) !== undefined)
        .sort();
      return page(keys, ContinuationToken, (Key) => ({ Key }), "Contents");
    }
    if (command instanceof ListObjectVersionsCommand) {
      const { Prefix = "", KeyMarker } = command.input;
      const entries = [...this.versions.entries()]
        .filter(([key]) => key.startsWith(Prefix))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .flatMap(([Key, list]) => list.map((version) => ({ Key, version })));
      const start = KeyMarker === undefined ? 0 : Number(KeyMarker);
      const slice = entries.slice(start, start + 2);
      const truncated = start + 2 < entries.length;
      const pick = (markers: boolean) =>
        slice
          .filter(({ version }) => (version.body === undefined) === markers)
          .map(({ Key, version }) => ({ Key, VersionId: version.id }));
      return {
        Versions: pick(false),
        DeleteMarkers: pick(true),
        IsTruncated: truncated,
        ...(truncated ? { NextKeyMarker: String(start + 2), NextVersionIdMarker: "x" } : {}),
      };
    }
    if (command instanceof DeleteObjectCommand) {
      const key = String(command.input.Key);
      const { VersionId } = command.input;
      if (VersionId === undefined) {
        if (this.versioned) {
          this.#add(key, {});
        } else {
          this.versions.delete(key);
        }
        return {};
      }
      const list = this.versions.get(key) ?? [];
      const version = list.find((v) => v.id === VersionId);
      if (version?.until !== undefined && version.until.getTime() > this.time) {
        throw Object.assign(new Error("the version is locked"), { name: "AccessDenied" });
      }
      const rest = list.filter((v) => v.id !== VersionId);
      if (rest.length === 0) {
        this.versions.delete(key);
      } else {
        this.versions.set(key, rest);
      }
      return {};
    }
    throw new Error("unexpected command");
  }
}

function page<T>(
  keys: string[],
  token: string | undefined,
  entry: (key: string) => T,
  field: string,
) {
  const start = token === undefined ? 0 : Number(token);
  const truncated = start + 2 < keys.length;
  return {
    [field]: keys.slice(start, start + 2).map(entry),
    IsTruncated: truncated,
    ...(truncated ? { NextContinuationToken: String(start + 2) } : {}),
  };
}

const ID = "a".repeat(64);

describe.each([
  { bucket: "unversioned", versioned: false },
  { bucket: "versioned", versioned: true },
])("the storage contract on s3 (fake client, $bucket bucket)", ({ versioned }) => {
  it.each(STORAGE_CONTRACT_CASES)("$name", async ({ run }) => {
    await run(
      s3Storage({ client: new FakeS3(versioned), bucket: BUCKET, prefix: "projects/billing/" }),
    );
  });
});

describe("s3Storage", () => {
  it("accepts a real S3Client", () => {
    expectTypeOf<S3Client>().toExtend<S3Sender>();
  });

  it("stores every key under the prefix, and lists across pages", async () => {
    const fake = new FakeS3();
    const storage = s3Storage({ client: fake, bucket: BUCKET, prefix: "projects/billing/" });
    for (const name of ["a", "b", "c", "d", "e"]) {
      await storage.put(`heads/${name}`, Uint8Array.of(1));
    }
    fake.versions.set("projects/billing/heads/stray.txt", [{ id: "null", body: new Uint8Array() }]);
    fake.versions.set("projects/other/heads/x", [{ id: "null", body: new Uint8Array() }]);
    expect(await storage.list("heads/")).toEqual(
      ["a", "b", "c", "d", "e"].map((n) => `heads/${n}`),
    );
    expect([...fake.versions.keys()].filter((key) => !key.startsWith("projects/"))).toEqual([]);
  });

  it("locks envelopes, tombstones, manifests, and ID lists, but never key records or heads", async () => {
    const fake = new FakeS3(true);
    const storage = s3Storage({
      client: fake,
      bucket: BUCKET,
      objectLock: { mode: "COMPLIANCE", retainDays: 30 },
      now: () => fake.time,
    });
    for (const prefix of ["envelopes/", "retracted/", "manifests/", "ids/", "keys/", "heads/"]) {
      await storage.put(`${prefix}${ID}`, Uint8Array.of(1));
    }
    const lockOf = (prefix: string) => fake.current(`${prefix}${ID}`);
    for (const prefix of ["envelopes/", "retracted/", "manifests/", "ids/"]) {
      expect(lockOf(prefix)?.mode).toBe("COMPLIANCE");
      expect(lockOf(prefix)?.until?.getTime()).toBe(fake.time + 30 * DAY_MS);
    }
    expect(lockOf("keys/")?.mode).toBeUndefined();
    expect(lockOf("heads/")?.mode).toBeUndefined();
    // Only key records can be deleted at all.
    await expect(storage.delete(`manifests/${ID}`)).rejects.toThrow(StorageKeyError);
  });

  it("retraction on a versioned bucket leaves no version of the key record", async () => {
    const fake = new FakeS3(true);
    const storage = s3Storage({
      client: fake,
      bucket: BUCKET,
      objectLock: { mode: "COMPLIANCE", retainDays: 30 },
      now: () => fake.time,
    });
    const key = `keys/${ID}`;
    // Several versions, and a delete marker from an earlier plain delete.
    await storage.put(key, Uint8Array.of(1));
    await storage.put(key, Uint8Array.of(2));
    await fake.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
    await storage.put(key, Uint8Array.of(3));
    expect(fake.versions.get(key)).toHaveLength(4);
    await storage.delete(key);
    expect(fake.versions.has(key)).toBe(false);
    expect(await storage.get(key)).toBeUndefined();
    // A neighbor whose key starts with the same characters is left alone.
    const neighbor = `keys/${ID}x`;
    await storage.put(neighbor, Uint8Array.of(4));
    await storage.put(key, Uint8Array.of(5));
    await storage.delete(key);
    expect(fake.current(neighbor)?.body).toEqual(Uint8Array.of(4));
  });

  it("fails a retraction that leaves a version behind", async () => {
    const fake = new FakeS3(true);
    // A bucket whose default retention also locks key records.
    const storage = s3Storage({ client: fake, bucket: BUCKET });
    await storage.put(`keys/${ID}`, Uint8Array.of(1));
    const version = fake.versions.get(`keys/${ID}`)?.[0];
    if (version !== undefined) {
      version.until = new Date(fake.time + 86_400_000);
    }
    await expect(storage.delete(`keys/${ID}`)).rejects.toThrow(/locked/);
  });

  it("does not stack a new version on a locked key", async () => {
    const fake = new FakeS3(true);
    const storage = s3Storage({
      client: fake,
      bucket: BUCKET,
      objectLock: { mode: "COMPLIANCE", retainDays: 30 },
      now: () => fake.time,
    });
    await storage.put(`manifests/${ID}`, Uint8Array.of(1));
    await storage.put(`manifests/${ID}`, Uint8Array.of(2));
    expect(fake.versions.get(`manifests/${ID}`)).toHaveLength(1);
    expect(await storage.get(`manifests/${ID}`)).toEqual(Uint8Array.of(1));
    // Heads are not locked, so they still move.
    await storage.put("heads/laptop", Uint8Array.of(1));
    await storage.put("heads/laptop", Uint8Array.of(2));
    expect(await storage.get("heads/laptop")).toEqual(Uint8Array.of(2));
  });

  it("treats a missing bucket as an error, not as empty storage", async () => {
    const storage = s3Storage({ client: new FakeS3(), bucket: "other-bucket" });
    await expect(storage.get("heads/laptop")).rejects.toThrow(/no such bucket/);
  });

  it("refuses a response with no body", async () => {
    const client: S3Sender = { send: async () => ({}) };
    const storage = s3Storage({ client, bucket: BUCKET });
    await expect(storage.get("heads/laptop")).rejects.toThrow(/no body/);
  });

  it("checks the length the store reports before reading the body", async () => {
    let read = false;
    const client: S3Sender = {
      send: async () => ({
        ContentLength: 10_000,
        Body: {
          transformToByteArray: async () => {
            read = true;
            return new Uint8Array(10_000);
          },
        },
      }),
    };
    const storage = s3Storage({ client, bucket: BUCKET });
    await expect(storage.get("heads/laptop")).rejects.toThrow(StorageSizeError);
    expect(read).toBe(false);
  });

  it("passes on errors other than a missing key", async () => {
    const storage = s3Storage({ client: new FakeS3(), bucket: "other-bucket" });
    await expect(storage.get(`keys/${ID}`)).rejects.toThrow(/no such bucket/);
  });

  it("refuses bad options", () => {
    const client = new FakeS3();
    expect(() => s3Storage({ client, bucket: "" })).toThrow(TypeError);
    for (const prefix of ["../", "a", "/a/", "a//"]) {
      expect(() => s3Storage({ client, bucket: BUCKET, prefix })).toThrow(TypeError);
    }
    for (const retainDays of [0, 1.5, Number.NaN, MAX_RETAIN_DAYS + 1]) {
      expect(() =>
        s3Storage({ client, bucket: BUCKET, objectLock: { mode: "GOVERNANCE", retainDays } }),
      ).toThrow(RangeError);
    }
  });
});
