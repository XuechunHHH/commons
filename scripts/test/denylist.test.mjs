import { describe, expect, it } from "vitest";
import {
  commitRange,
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

  it("finds a term in a tracked path and hides that path in every finding", () => {
    const paths = ["src/ok.ts", "src/probe.invalid/x.ts"];
    const files = [{ path: "src/probe.invalid/x.ts", content: "example-term\n" }];
    expect(findDenylistMatches({ terms, paths, files })).toEqual([
      "tracked path #2 path matches denylist line 2",
      "tracked path #2:1 matches denylist line 1",
    ]);
  });

  it("finds a term in the branch name or pull request text", () => {
    const texts = [
      { name: "branch name", text: "lld-01-example-term" },
      { name: "pull request body", text: "line one\nsee probe.invalid" },
    ];
    expect(findDenylistMatches({ terms, texts })).toEqual([
      "branch name matches denylist line 1",
      "pull request body matches denylist line 2",
    ]);
  });

  it("never prints a term in any finding", () => {
    const paths = ["example-term.md", "docs/probe.invalid.txt"];
    const findings = findDenylistMatches({
      terms,
      paths,
      files: paths.map((path) => ({ path, content: "Example-Term probe.invalid" })),
      commits: [{ sha: "c".repeat(40), text: "probe.invalid" }],
      texts: [{ name: "pull request title", text: "example-term" }],
    });
    expect(findings.length).toBeGreaterThan(0);
    for (const finding of findings) {
      for (const { term } of terms) {
        expect(finding.toLowerCase()).not.toContain(term);
      }
    }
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
  const errorWithCode = (/** @type {string} */ code) =>
    Object.assign(new Error(`${code}: test`), { code });

  it("skips a file deleted in the working tree", () => {
    const read = (/** @type {string} */ path) => {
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
  const prFrom = (/** @type {string} */ fullName) => ({
    pull_request: { head: { repo: { full_name: fullName } } },
  });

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

  it("fails on a pull request whose event payload is missing", () => {
    const env = { ...ci, GITHUB_EVENT_NAME: "pull_request" };
    expect(decideWhenMissing(env, undefined)).toBe("fail");
  });

  it("skips on a pull request from a fork", () => {
    const env = { ...ci, GITHUB_EVENT_NAME: "pull_request" };
    expect(decideWhenMissing(env, prFrom("someone/repo"))).toBe("skip");
  });
});

describe("commitRange", () => {
  it("scans the pushed range on a push", () => {
    expect(commitRange({ GITHUB_EVENT_NAME: "push", PUSH_BEFORE: "abc123" })).toBe("abc123..HEAD");
  });

  it("scans the last commit when a push has no previous commit", () => {
    const before = "0".repeat(40);
    expect(commitRange({ GITHUB_EVENT_NAME: "push", PUSH_BEFORE: before })).toBe("HEAD~1..HEAD");
    expect(commitRange({ GITHUB_EVENT_NAME: "push" })).toBe("HEAD~1..HEAD");
  });

  it("scans the branch since its base otherwise", () => {
    expect(commitRange({ GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" })).toBe(
      "origin/main..HEAD",
    );
    expect(commitRange({})).toBe("origin/main..HEAD");
  });
});
