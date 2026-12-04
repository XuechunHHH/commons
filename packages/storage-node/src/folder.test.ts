import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STORAGE_CONTRACT_CASES } from "@commons/core/storage";
import { afterEach, describe, expect, it } from "vitest";
import { folderStorage } from "./folder.js";

const folders: string[] = [];

async function freshFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "commons-folder-"));
  folders.push(folder);
  return folder;
}

afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true })));
});

describe("the storage contract on folder", () => {
  it.each(STORAGE_CONTRACT_CASES)("$name", async ({ run }) => {
    await run(folderStorage(join(await freshFolder(), "project")));
  });
});

describe("folderStorage", () => {
  it("writes owner-only files under root and leaves no temporary files", async () => {
    const root = await freshFolder();
    const storage = folderStorage(root);
    await storage.put("heads/laptop", Uint8Array.of(1));
    await storage.put("heads/laptop", Uint8Array.of(2));
    expect(await readdir(join(root, "heads"))).toEqual(["laptop"]);
    expect((await stat(join(root, "heads", "laptop"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, "heads"))).mode & 0o777).toBe(0o700);
  });

  it("lists only names it could have written", async () => {
    const root = await freshFolder();
    const storage = folderStorage(root);
    await storage.put("heads/laptop", Uint8Array.of(1));
    await writeFile(join(root, "heads", ".laptop.1234.tmp"), "partial");
    await writeFile(join(root, "heads", "notes.txt"), "stray");
    expect(await storage.list("heads/")).toEqual(["heads/laptop"]);
  });
});
