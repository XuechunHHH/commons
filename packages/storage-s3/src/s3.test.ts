import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { STORAGE_CONTRACT_CASES } from "@commons/core/storage";
import { describe, expect, expectTypeOf, it } from "vitest";
import { type S3Command, type S3Sender, s3Storage } from "./s3.js";

// An in-memory fake of the S3 API the plugin uses. It never touches the
// network or any account. Listing returns at most two keys a page, so
// pagination is exercised, and a locked object cannot be deleted.
class FakeS3 implements S3Sender {
  readonly objects = new Map<string, { body: Uint8Array; mode?: string; until?: Date }>();
  readonly sent: S3Command[] = [];
  readonly time = Date.UTC(2026, 11, 4);

  async send(command: S3Command): Promise<unknown> {
    this.sent.push(command);
    const input = command.input as { Bucket?: string };
    if (input.Bucket !== "team-snapshots") {
      throw Object.assign(new Error("no such bucket"), { name: "NoSuchBucket" });
    }
    if (command instanceof PutObjectCommand) {
      const { Key, Body, ObjectLockMode, ObjectLockRetainUntilDate } = command.input;
      this.objects.set(String(Key), {
        body: (Body as Uint8Array).slice(),
        ...(ObjectLockMode === undefined ? {} : { mode: ObjectLockMode }),
        ...(ObjectLockRetainUntilDate === undefined
          ? {}
          : { until: new Date(ObjectLockRetainUntilDate) }),
      });
      return {};
    }
    if (command instanceof GetObjectCommand) {
      const object = this.objects.get(String(command.input.Key));
      if (object === undefined) {
        throw Object.assign(new Error("missing"), {
          name: "NoSuchKey",
          $metadata: { httpStatusCode: 404 },
        });
      }
      const copy = object.body.slice();
      return { Body: { transformToByteArray: async () => copy } };
    }
    if (command instanceof ListObjectsV2Command) {
      const { Prefix = "", ContinuationToken } = command.input;
      const keys = [...this.objects.keys()].filter((key) => key.startsWith(Prefix)).sort();
      const start = ContinuationToken === undefined ? 0 : Number(ContinuationToken);
      const page = keys.slice(start, start + 2);
      const truncated = start + 2 < keys.length;
      return {
        Contents: page.map((Key) => ({ Key })),
        IsTruncated: truncated,
        ...(truncated ? { NextContinuationToken: String(start + 2) } : {}),
      };
    }
    if (command instanceof DeleteObjectCommand) {
      const key = String(command.input.Key);
      const until = this.objects.get(key)?.until;
      if (until !== undefined && until.getTime() > this.time) {
        throw Object.assign(new Error("locked"), { name: "AccessDenied" });
      }
      this.objects.delete(key);
      return {};
    }
    throw new Error("unexpected command");
  }
}

const BUCKET = "team-snapshots";
const ID = "a".repeat(64);

describe("the storage contract on s3 (fake client)", () => {
  it.each(STORAGE_CONTRACT_CASES)("$name", async ({ run }) => {
    await run(s3Storage({ client: new FakeS3(), bucket: BUCKET, prefix: "projects/billing/" }));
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
    fake.objects.set("projects/billing/heads/stray.txt", { body: new Uint8Array() });
    fake.objects.set("projects/other/heads/x", { body: new Uint8Array() });
    expect(await storage.list("heads/")).toEqual(
      ["a", "b", "c", "d", "e"].map((n) => `heads/${n}`),
    );
    expect([...fake.objects.keys()].filter((key) => !key.startsWith("projects/"))).toEqual([]);
  });

  it("locks envelopes, manifests, and ID lists, but never key records or heads", async () => {
    const fake = new FakeS3();
    const storage = s3Storage({
      client: fake,
      bucket: BUCKET,
      objectLock: { mode: "COMPLIANCE", retainDays: 30 },
      now: () => fake.time,
    });
    for (const prefix of ["envelopes/", "manifests/", "ids/", "keys/", "heads/"]) {
      await storage.put(`${prefix}${ID}`, Uint8Array.of(1));
    }
    const lockOf = (prefix: string) => fake.objects.get(`${prefix}${ID}`);
    for (const prefix of ["envelopes/", "manifests/", "ids/"]) {
      expect(lockOf(prefix)?.mode).toBe("COMPLIANCE");
      expect(lockOf(prefix)?.until?.getTime()).toBe(fake.time + 30 * 86_400_000);
    }
    expect(lockOf("keys/")?.mode).toBeUndefined();
    expect(lockOf("heads/")?.mode).toBeUndefined();
    // Retraction still works: key records are not locked.
    await storage.delete(`keys/${ID}`);
    expect(await storage.get(`keys/${ID}`)).toBeUndefined();
    await expect(storage.delete(`manifests/${ID}`)).rejects.toThrow(/locked/);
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
    for (const retainDays of [0, 1.5, Number.NaN]) {
      expect(() =>
        s3Storage({ client, bucket: BUCKET, objectLock: { mode: "GOVERNANCE", retainDays } }),
      ).toThrow(RangeError);
    }
  });
});
