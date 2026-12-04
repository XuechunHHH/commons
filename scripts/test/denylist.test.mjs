import { describe, expect, it } from "vitest";
import {
  decideWhenMissing,
  findDenylistMatches,
  parseCommitLog,
  parseDenylist,
  readTrackedFiles,
} from "../lib/denylist.mjs";

// Made-up terms. The real list never appears in the repo.
const { terms } = parseDenylist("Example-Term\nprobe.invalid\n");

describe("parseDenylist", () => {
  it("reads one lower-cased term per line and ignores one trailing newline", () => {
    expect(parseDenylist("Alpha\r\nbeta\n")).toEqual({
      terms: [
        { line: 1, term: "alpha" },
        { line: 2, term: "beta" },
      ],
      errors: [],
    });
  });

  it("rejects empty and whitespace-only lines by line number", () => {
    expect(parseDenylist("alpha\n\n  \nbeta\n").errors).toEqual([
      "denylist line 2 is empty",
      "denylist line 3 is empty",
    ]);
  });

  it("rejects a list with no terms", () => {
    expect(parseDenylist("").errors).toEqual(["the denylist has no terms"]);
  });
});

describe("findDenylistMatches", () => {
  it("finds a term in file content, case-insensitively, by line", () => {
    const files = [{ path: "docs/a.md", content: "fine\nsee EXAMPLE-term here\n" }];
    expect(findDenylistMatches({ terms, files })).toEqual(["docs/a.md:2 matches denylist line 1"]);
  });

  it("finds a term in a tracked path", () => {
    const paths = ["src/ok.ts", "src/probe.invalid/x.ts"];
    expect(findDenylistMatches({ terms, paths })).toEqual([
      "src/probe.invalid/x.ts path matches denylist line 2",
    ]);
  });

  it("finds a term in commit metadata", () => {
    const commits = parseCommitLog(
      "aaaaaaa1111\0Dev dev@example.org Dev dev@example.org Fix it \x1e\n" +
        "bbbbbbb2222\0Dev someone@probe.invalid Dev dev@example.org Add x body\n\x1e\n",
    );
    expect(findDenylistMatches({ terms, commits })).toEqual([
      "commit bbbbbbb metadata matches denylist line 2",
    ]);
  });

  it("reports nothing for clean input", () => {
    const files = [{ path: "a.ts", content: "export const a = 1;\n" }];
    expect(findDenylistMatches({ terms, files, paths: ["a.ts"], commits: [] })).toEqual([]);
  });
});

describe("readTrackedFiles", () => {
  const errorWithCode = (code) => Object.assign(new Error(`${code}: test`), { code });

  it("skips a file deleted in the working tree", () => {
    const read = (path) => {
      if (path === "gone.txt") {
        throw errorWithCode("ENOENT");
      }
      return "content";
    };
    expect(readTrackedFiles(["gone.txt", "here.txt"], read)).toEqual([
      { path: "here.txt", content: "content" },
    ]);
  });

  it("rethrows any other read error", () => {
    const read = () => {
      throw errorWithCode("EACCES");
    };
    expect(() => readTrackedFiles(["locked.txt"], read)).toThrow("EACCES");
  });
});

describe("decideWhenMissing", () => {
  const ci = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "owner/repo" };
  const prFrom = (fullName) => ({ pull_request: { head: { repo: { full_name: fullName } } } });

  it("skips locally", () => {
    expect(decideWhenMissing({}, undefined)).toBe("skip");
  });

  it("fails on a push in CI", () => {
    expect(decideWhenMissing({ ...ci, GITHUB_EVENT_NAME: "push" }, undefined)).toBe("fail");
  });

  it("fails on a pull request from the same repo", () => {
    const env = { ...ci, GITHUB_EVENT_NAME: "pull_request" };
    expect(decideWhenMissing(env, prFrom("owner/repo"))).toBe("fail");
  });

  it("skips on a pull request from a fork", () => {
    const env = { ...ci, GITHUB_EVENT_NAME: "pull_request" };
    expect(decideWhenMissing(env, prFrom("someone/repo"))).toBe("skip");
  });
});
