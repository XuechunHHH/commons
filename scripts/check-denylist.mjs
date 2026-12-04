// Fails if a tracked file's path or content, or the metadata of a commit in
// the branch range, contains a denylisted term. See scripts/lib/denylist.mjs
// for where the terms come from and what this check cannot catch.
//
// It prints the file, line, or commit and the denylist line number, never the
// term itself, because CI logs become public with the repo.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DENYLIST_ENV,
  DENYLIST_FILE,
  decideWhenMissing,
  findDenylistMatches,
  parseCommitLog,
  parseDenylist,
  readTrackedFiles,
} from "./lib/denylist.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const COMMIT_FORMAT = "--format=%H%x00%an %ae %cn %ce %s %b%x1e";

const git = (...args) => execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });

function loadDenylistText() {
  const fromEnv = process.env[DENYLIST_ENV];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return fromEnv;
  }
  const commonDir = git("rev-parse", "--git-common-dir").trim();
  const file = join(isAbsolute(commonDir) ? commonDir : join(REPO_ROOT, commonDir), DENYLIST_FILE);
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

function readEvent() {
  const path = process.env.GITHUB_EVENT_PATH;
  return path && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

function main() {
  const text = loadDenylistText();
  if (text === undefined) {
    if (decideWhenMissing(process.env, readEvent()) === "fail") {
      console.error(`Denylist check failed: the ${DENYLIST_ENV} secret is not set.`);
      return 1;
    }
    console.log(
      `Denylist check skipped: no ${DENYLIST_ENV} variable and no .git/${DENYLIST_FILE} file.`,
    );
    return 0;
  }

  const { terms, errors } = parseDenylist(text);
  if (errors.length > 0) {
    console.error(`Denylist check failed: ${errors.join("; ")}.`);
    return 1;
  }

  const paths = git("ls-files", "-z")
    .split("\0")
    .filter((path) => path.length > 0);
  const files = readTrackedFiles(paths, (path) => readFileSync(join(REPO_ROOT, path), "utf8"));
  const baseRef = `origin/${process.env.GITHUB_BASE_REF || "main"}`;
  const commits = parseCommitLog(git("log", COMMIT_FORMAT, `${baseRef}..HEAD`));

  const findings = findDenylistMatches({ terms, files, paths, commits });
  if (findings.length > 0) {
    console.error("Denylisted terms found:");
    for (const finding of findings) {
      console.error(`  ${finding}`);
    }
    return 1;
  }
  console.log(
    `Denylist check passed: ${paths.length} paths, ${commits.length} commits since ${baseRef}, ${terms.length} terms.`,
  );
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`Denylist check failed: ${error.message.split("\n")[0]}`);
  process.exitCode = 1;
}
