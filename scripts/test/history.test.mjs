import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCatFileBatch, refTexts } from "../lib/denylist.mjs";

const SCRIPT = fileURLToPath(new URL("../check-history.mjs", import.meta.url));
// Made-up terms. The real list never appears in the repo.
const DENYLIST = "Example-Term\nprobe.invalid\n";
// Keep the developer's git config out of the temporary repos.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

describe("refTexts", () => {
  it("numbers branches, remote branches, tags, and other refs per kind", () => {
    expect(
      refTexts([
        "refs/heads/main",
        "refs/remotes/origin/main",
        "refs/tags/v1",
        "refs/notes/commits",
      ]).map(({ name }) => name),
    ).toEqual(["branch #1", "branch #2", "tag #1", "other ref #1"]);
  });
});

describe("parseCatFileBatch", () => {
  it("reads each object and skips missing ones", () => {
    const output = Buffer.from("a1 blob 3\nabc\nb2 missing\nc3 tag 0\n\n");
    expect(
      parseCatFileBatch(output).map(({ sha, type, content }) => [sha, type, content.toString()]),
    ).toEqual([
      ["a1", "blob", "abc"],
      ["c3", "tag", ""],
    ]);
  });
});

describe("check-history", () => {
  /** @type {string} */
  let repo;
  /** @param {string[]} args */
  const git = (...args) => execFileSync("git", args, { cwd: repo, env: GIT_ENV, stdio: "pipe" });
  /** @param {string | undefined} denylist */
  const run = (denylist) =>
    spawnSync(process.execPath, [SCRIPT, repo], {
      encoding: "utf8",
      env: { ...GIT_ENV, DENYLIST: denylist ?? "" },
    });

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "commons-history-"));
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "Start");
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("passes on clean history and counts what it scanned", () => {
    git("tag", "v1");
    const result = run(DENYLIST);
    expect(result.stdout).toContain(
      "History check passed: 1 commits, 0 files, 0 tag messages, 1 branches, 1 tags",
    );
    expect(result.status).toBe(0);
  });

  it("finds a term in a commit on a branch other than the current one", () => {
    git("checkout", "-q", "-b", "side");
    git("commit", "-q", "--allow-empty", "-m", "Mention example-term");
    git("checkout", "-q", "main");
    const result = run(DENYLIST);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/commit [0-9a-f]{7} metadata matches denylist line 1/);
    expect(result.stderr.toLowerCase()).not.toContain("example-term");
  });

  it("finds a term in a branch name and a tag name without printing them", () => {
    git("branch", "probe.invalid-branch");
    git("tag", "EXAMPLE-TERM-1");
    const result = run(DENYLIST);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("branch #2 matches denylist line 2");
    expect(result.stderr).toContain("tag #1 matches denylist line 1");
    expect(result.stderr.toLowerCase()).not.toContain("probe.invalid");
    expect(result.stderr.toLowerCase()).not.toContain("example-term");
  });

  it("finds a term in a file that a later commit removed, without printing the path", () => {
    writeFileSync(join(repo, "probe.invalid.txt"), "fine\nsee example-term here\n");
    git("add", ".");
    git("commit", "-q", "-m", "Add a file");
    git("rm", "-q", "probe.invalid.txt");
    git("commit", "-q", "-m", "Remove the file");
    const result = run(DENYLIST);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/blob [0-9a-f]{7}:2 matches denylist line 1/);
    expect(result.stderr.toLowerCase()).not.toContain("probe.invalid");
    expect(result.stderr.toLowerCase()).not.toContain("example-term");
  });

  it("finds a term in an annotated tag message", () => {
    git("tag", "-a", "v1", "-m", "Release with example-term");
    const result = run(DENYLIST);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/tag [0-9a-f]{7}:\d+ matches denylist line 1/);
  });

  it("fails when no denylist is found, because nothing was scanned", () => {
    const result = run(undefined);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("nothing was scanned");
  });
});
