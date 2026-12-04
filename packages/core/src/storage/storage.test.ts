import { describe, expect, it } from "vitest";
import { STORAGE_CONTRACT_CASES } from "./contract.js";
import { memoryStorage } from "./memory.js";
import { opfsStorage } from "./opfs.js";
import { envelopeKey, headKey, parseStorageKey, StorageKeyError } from "./storage.js";
import { FakeOpfsDirectory } from "./test-support.js";

const PLUGINS = [
  { name: "memory", open: memoryStorage },
  // The OPFS plugin runs on a fake of the OPFS API in Node.js. A browser run
  // comes with the web app's Playwright tests (LLD-07).
  { name: "opfs (fake OPFS)", open: () => opfsStorage(new FakeOpfsDirectory()) },
];

describe.each(PLUGINS)("the storage contract on $name", ({ open }) => {
  it.each(STORAGE_CONTRACT_CASES)("$name", async ({ run }) => {
    await run(open());
  });
});

describe("storage keys", () => {
  it("builds and parses keys", () => {
    expect(envelopeKey("a".repeat(64))).toBe(`envelopes/${"a".repeat(64)}`);
    expect(parseStorageKey("heads/laptop")).toEqual({ prefix: "heads/", name: "laptop" });
    expect(() => headKey("../x")).toThrow(StorageKeyError);
  });
});

describe("opfsStorage", () => {
  it("skips files it did not write, such as a swap file", async () => {
    const root = new FakeOpfsDirectory();
    const storage = opfsStorage(root);
    await storage.put("heads/laptop", Uint8Array.of(1));
    const folder = await root.getDirectoryHandle("heads");
    await folder.getFileHandle("laptop.crswap", { create: true });
    expect(await storage.list("heads/")).toEqual(["heads/laptop"]);
  });
});
