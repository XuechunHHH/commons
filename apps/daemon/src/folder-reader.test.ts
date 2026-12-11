// Reading a local markdown folder (LLD-10): only markdown, no dot-folders or
// node_modules, the size limit, and no symlink followed out of the folder.
// The reader never changes the folder.

import { link, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_IMPORT_DOC_BYTES } from "@commons/core/sources";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FolderReadError, readFolder } from "./folder-reader.js";

let base: string;
let root: string;
let outside: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "commons-folder-"));
  root = join(base, "docs");
  outside = join(base, "outside");
  await mkdir(join(root, "adr"), { recursive: true });
  await mkdir(join(root, ".obsidian"), { recursive: true });
  await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(root, "README.md"), "# Docs\n");
  await writeFile(join(root, "adr", "0001.markdown"), "# ADR 1\n");
  await writeFile(join(root, "notes.txt"), "not markdown");
  await writeFile(join(root, ".hidden.md"), "# hidden");
  await writeFile(join(root, ".obsidian", "workspace.md"), "# settings");
  await writeFile(join(root, "node_modules", "pkg", "README.md"), "# dependency");
  await writeFile(join(root, "big.md"), "x".repeat(MAX_IMPORT_DOC_BYTES + 1));
  await writeFile(join(outside, "secret.md"), "# Outside the folder");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("readFolder", () => {
  it("reads only markdown files, skipping dot-folders, node_modules, and large files", async () => {
    const read = await readFolder(root);
    expect(read.files.map((file) => file.path)).toEqual(["README.md", "adr/0001.markdown"]);
    expect(read.files[0]?.text).toBe("# Docs\n");
    expect(read.tooLarge).toBe(1);
    expect(read.tooMany).toBe(0);
    expect(read.modifiedAt).toBe((await stat(root)).mtimeMs);
  });

  it("never follows a symlink out of the folder, or into a folder", async () => {
    await symlink(join(outside, "secret.md"), join(root, "escape.md"));
    await symlink(outside, join(root, "linked-dir"));
    await symlink(join(root, "README.md"), join(root, "alias.md"));
    const read = await readFolder(root);
    const paths = read.files.map((file) => file.path);
    expect(paths).not.toContain("escape.md");
    expect(paths.some((path) => path.startsWith("linked-dir"))).toBe(false);
    expect(read.files.map((file) => file.text).join("")).not.toContain("Outside the folder");
    // A link to a file inside is read once, under the first path.
    expect(paths.filter((path) => path === "README.md" || path === "alias.md")).toEqual([
      "README.md",
    ]);
    expect(read.links).toBe(1);
  });

  it("never reads a dot-file, .git, or node_modules through a file symlink inside the folder", async () => {
    await writeFile(join(root, ".env"), "SECRET_PASSWORD=local-only");
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git", "config"), "[remote] url = https://u:p@example.com");
    await symlink(join(root, ".env"), join(root, "setup.md"));
    await symlink(join(root, ".git", "config"), join(root, "git.md"));
    await symlink(join(root, "node_modules", "pkg", "README.md"), join(root, "dep.md"));
    await symlink(join(root, "notes.txt"), join(root, "text.md"));
    const read = await readFolder(root);
    expect(read.files.map((file) => file.path)).toEqual(["README.md", "adr/0001.markdown"]);
    expect(read.links).toBe(4);
  });

  it("does not read a file with a second hard link, which may be outside the folder", async () => {
    await link(join(outside, "secret.md"), join(root, "hard.md"));
    const read = await readFolder(root);
    expect(read.files.map((file) => file.path)).not.toContain("hard.md");
  });

  it("reads a folder given through a symlink, by its real contents", async () => {
    await symlink(root, join(base, "docs-link"));
    const read = await readFolder(join(base, "docs-link"));
    expect(read.files.map((file) => file.path)).toEqual(["README.md", "adr/0001.markdown"]);
  });

  it("names no absolute path, and changes nothing in the folder", async () => {
    const before = (await readdir(root, { recursive: true })).sort();
    const read = await readFolder(root);
    expect(JSON.stringify(read)).not.toContain(base);
    expect((await readdir(root, { recursive: true })).sort()).toEqual(before);
  });

  it("refuses a path that is not a folder, without naming it", async () => {
    await expect(readFolder(join(root, "README.md"))).rejects.toThrow(FolderReadError);
    const missing = readFolder(join(base, "missing"));
    await expect(missing).rejects.toThrow(FolderReadError);
    await expect(missing).rejects.not.toThrow(base);
  });
});
