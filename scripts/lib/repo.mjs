// Git and denylist helpers shared by the denylist and history checks.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DENYLIST_ENV, DENYLIST_FILE } from "./denylist.mjs";

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

// Room for `git log --all` and `git cat-file --batch` over the whole history.
export const GIT_MAX_BUFFER_BYTES = 1024 * 1024 * 1024;

/**
 * Returns a function that runs git in `cwd` and returns its stdout.
 * @param {string} cwd
 * @returns {(...args: string[]) => string}
 */
export const gitIn =
  (cwd) =>
  (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    });

/**
 * Reads the given objects with `git cat-file --batch` and returns its raw output.
 * @param {string} cwd
 * @param {string[]} shas
 * @returns {Buffer}
 */
export function gitObjects(cwd, shas) {
  if (shas.length === 0) {
    return Buffer.alloc(0);
  }
  return execFileSync("git", ["cat-file", "--batch"], {
    cwd,
    input: `${shas.join("\n")}\n`,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/**
 * Reads the denylist text from the environment, or from the untracked file in
 * the git common directory. Returns undefined when neither exists.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cwd A folder inside the repo.
 * @returns {string | undefined}
 */
export function loadDenylistText(env, cwd) {
  // A missing secret reaches the job as an empty string, so treat "" as unset.
  // Any other value, even whitespace, is parsed, so a bad secret is reported.
  const fromEnv = env[DENYLIST_ENV];
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  const commonDir = gitIn(cwd)("rev-parse", "--git-common-dir").trim();
  const file = join(isAbsolute(commonDir) ? commonDir : join(cwd, commonDir), DENYLIST_FILE);
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}
