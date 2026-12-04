// Fails if a tracked path or file, a commit in the range, the branch name, or
// the pull request title or body contains a denylisted term. See
// scripts/lib/denylist.mjs for where the terms come from, what is scanned,
// and what this check cannot catch.
//
// It prints locations and denylist line numbers, never a term, because CI
// logs become public with the repo.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  commitRange,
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

const git = (...args) =>
  execFileSync("git", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

function loadDenylistText() {
  // A missing secret reaches the job as an empty string, so treat "" as unset.
  // Any other value, even whitespace, is parsed, so a bad secret is reported.
  const fromEnv = process.env[DENYLIST_ENV];
  if (fromEnv !== undefined && fromEnv !== "") {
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

function commitExists(sha) {
  try {
    git("rev-parse", "--verify", "--quiet", `${sha}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

function resolveRange() {
  const range = commitRange(process.env);
  const [from] = range.split("..");
  // A force push can name a `before` commit that this clone does not have.
  return from === "HEAD~1" || commitExists(from) ? range : "HEAD~1..HEAD";
}

function collectTexts() {
  const branch = process.env.GITHUB_HEAD_REF || git("rev-parse", "--abbrev-ref", "HEAD").trim();
  const texts = [{ name: "branch name", text: branch }];
  for (const [name, key] of [
    ["pull request title", "PR_TITLE"],
    ["pull request body", "PR_BODY"],
  ]) {
    const text = process.env[key];
    if (text) {
      texts.push({ name, text });
    }
  }
  return texts;
}

function main() {
  const text = loadDenylistText();
  if (text === undefined) {
    if (decideWhenMissing(process.env, readEvent()) === "fail") {
      console.error(`Denylist check failed: the ${DENYLIST_ENV} secret is not set.`);
      return 1;
    }
    console.warn(
      `Denylist check SKIPPED, nothing was scanned: no ${DENYLIST_ENV} variable and no .git/${DENYLIST_FILE} file.`,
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
  const range = resolveRange();
  const commits = parseCommitLog(git("log", COMMIT_FORMAT, range));
  const texts = collectTexts();

  const findings = findDenylistMatches({ terms, files, paths, commits, texts });
  if (findings.length > 0) {
    console.error("Denylisted terms found:");
    for (const finding of findings) {
      console.error(`  ${finding}`);
    }
    return 1;
  }
  const commitWord = commits.length === 1 ? "commit" : "commits";
  console.log(
    `Denylist check passed: ${paths.length} paths, ${commits.length} ${commitWord} in ${range}, ${texts.length} other texts, ${terms.length} terms.`,
  );
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`Denylist check failed: ${error.message.split("\n")[0]}`);
  process.exitCode = 1;
}
