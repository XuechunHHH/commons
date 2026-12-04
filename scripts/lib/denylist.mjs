// Rules for the denylist check. The terms never live in the repo. They come
// from the DENYLIST environment variable (a CI secret) or from an untracked
// file in the git directory, one plain-text term per line.
//
// What it scans: tracked paths and file contents, the author, committer,
// subject, and body of each commit in the range, the branch name, and, on
// pull requests, the title and body.
//
// Limits: matching is case-insensitive substring search, line by line, on
// text read as UTF-8. A term split across lines, or in a file that is not
// UTF-8 text (UTF-16, PDF, images), is not found. Git notes, tags, and
// commits outside the range are not scanned; scripts/check-history.mjs scans
// all of history and every ref name once, before the repo goes public. The check
// catches accidents, not adversaries.
//
// Findings name a location and a denylist line number, never a term. A path
// that itself matches is shown only by its index in `git ls-files`.

export const DENYLIST_ENV = "DENYLIST";
export const DENYLIST_FILE = "info/denylist";
// The `git log` format that parseCommitLog reads.
export const COMMIT_FORMAT = "--format=%H%x00%an %ae %cn %ce %s %b%x1e";

/** @typedef {{ line: number, term: string }} Term */
/** @typedef {{ path: string, content: string }} TrackedFile */
/** @typedef {{ sha: string, text: string }} Commit */
/** @typedef {{ name: string, text: string }} NamedText */

/**
 * @param {string} text
 * @returns {{ terms: Term[], errors: string[] }}
 */
export function parseDenylist(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  /** @type {Term[]} */
  const terms = [];
  /** @type {string[]} */
  const errors = [];
  lines.forEach((raw, index) => {
    const line = index + 1;
    const term = raw.trim();
    if (term === "") {
      errors.push(`denylist line ${line} is empty`);
    } else {
      terms.push({ line, term: term.toLowerCase() });
    }
  });
  if (lines.length === 0) {
    errors.push("the denylist has no terms");
  }
  return { terms, errors };
}

// Returns "fail" when the terms must be present, or "skip" when a missing
// list is expected: local runs and pull requests from forks, which get no secrets.
/**
 * @param {NodeJS.ProcessEnv} env
 * @param {{ pull_request?: { head?: { repo?: { full_name?: string } } } } | undefined} event
 * @returns {"fail" | "skip"}
 */
export function decideWhenMissing(env, event) {
  if (env.GITHUB_ACTIONS !== "true") {
    return "skip";
  }
  if (env.GITHUB_EVENT_NAME === "pull_request") {
    const headRepo = event?.pull_request?.head?.repo?.full_name;
    // Without the event payload the source of the pull request is unknown, so fail closed.
    if (headRepo !== undefined && headRepo !== env.GITHUB_REPOSITORY) {
      return "skip";
    }
  }
  return "fail";
}

export const ZERO_SHA_PATTERN = /^0+$/;

// The commits to scan. On a push it is the pushed range, so the commit that
// lands on the branch (such as a squash merge) is scanned. Otherwise it is
// everything on the branch since the base branch.
/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
export function commitRange(env) {
  if (env.GITHUB_EVENT_NAME === "push") {
    const before = env.PUSH_BEFORE ?? "";
    return before !== "" && !ZERO_SHA_PATTERN.test(before) ? `${before}..HEAD` : "HEAD~1..HEAD";
  }
  return `origin/${env.GITHUB_BASE_REF || "main"}..HEAD`;
}

/**
 * @param {string} text
 * @param {Term[]} terms
 * @returns {number[]}
 */
function matchingLines(text, terms) {
  const lower = text.toLowerCase();
  /** @type {number[]} */
  const hits = [];
  for (const { line, term } of terms) {
    if (lower.includes(term)) {
      hits.push(line);
    }
  }
  return hits;
}

/**
 * Returns a function that names a path in findings without revealing a term.
 * @param {string[]} paths
 * @param {Term[]} terms
 * @returns {(path: string) => string}
 */
export function pathLabeler(paths, terms) {
  /** @type {Map<string, string>} */
  const hidden = new Map();
  paths.forEach((path, index) => {
    if (matchingLines(path, terms).length > 0) {
      hidden.set(path, `tracked path #${index + 1}`);
    }
  });
  return (path) => hidden.get(path) ?? path;
}

/**
 * @param {TrackedFile[]} files
 * @param {Term[]} terms
 * @param {(path: string) => string} [label]
 * @returns {string[]}
 */
export function findContentMatches(files, terms, label = (path) => path) {
  /** @type {string[]} */
  const findings = [];
  for (const { path, content } of files) {
    content.split("\n").forEach((text, index) => {
      for (const line of matchingLines(text, terms)) {
        findings.push(`${label(path)}:${index + 1} matches denylist line ${line}`);
      }
    });
  }
  return findings;
}

/**
 * @param {string[]} paths
 * @param {Term[]} terms
 * @param {(path: string) => string} [label]
 * @returns {string[]}
 */
export function findPathMatches(paths, terms, label = (path) => path) {
  /** @type {string[]} */
  const findings = [];
  for (const path of paths) {
    for (const line of matchingLines(path, terms)) {
      findings.push(`${label(path)} path matches denylist line ${line}`);
    }
  }
  return findings;
}

/**
 * Scans named pieces of text, such as the branch name or a pull request title.
 * @param {NamedText[]} texts
 * @param {Term[]} terms
 * @returns {string[]}
 */
export function findTextMatches(texts, terms) {
  /** @type {string[]} */
  const findings = [];
  for (const { name, text } of texts) {
    for (const line of matchingLines(text.replace(/\n/g, " "), terms)) {
      findings.push(`${name} matches denylist line ${line}`);
    }
  }
  return findings;
}

/**
 * @param {Commit[]} commits
 * @param {Term[]} terms
 * @returns {string[]}
 */
export function findCommitMatches(commits, terms) {
  /** @type {string[]} */
  const findings = [];
  for (const { sha, text } of commits) {
    for (const line of matchingLines(text.replace(/\n/g, " "), terms)) {
      findings.push(`commit ${sha.slice(0, 7)} metadata matches denylist line ${line}`);
    }
  }
  return findings;
}

/**
 * @param {{ terms: Term[], files?: TrackedFile[], paths?: string[], commits?: Commit[], texts?: NamedText[] }} input
 * @returns {string[]}
 */
export function findDenylistMatches({ terms, files = [], paths = [], commits = [], texts = [] }) {
  const label = pathLabeler(paths, terms);
  return [
    ...findPathMatches(paths, terms, label),
    ...findContentMatches(files, terms, label),
    ...findCommitMatches(commits, terms),
    ...findTextMatches(texts, terms),
  ];
}

/**
 * Reads each path with `read`. A path deleted in the working tree is skipped;
 * any other read error is thrown.
 * @param {string[]} paths
 * @param {(path: string) => string} read
 * @returns {TrackedFile[]}
 */
export function readTrackedFiles(paths, read) {
  /** @type {TrackedFile[]} */
  const files = [];
  for (const path of paths) {
    try {
      files.push({ path, content: read(path) });
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== "ENOENT") {
        throw error;
      }
    }
  }
  return files;
}

/**
 * Parses `git log` output in COMMIT_FORMAT.
 * @param {string} output
 * @returns {Commit[]}
 */
export function parseCommitLog(output) {
  return output
    .split("\x1e")
    .map((record) => record.replace(/^\n/, ""))
    .filter((record) => record.includes("\0"))
    .map((record) => {
      const [sha = "", text = ""] = record.split("\0");
      return { sha, text };
    });
}

/**
 * Names each ref for findings without revealing it: `branch #2`, `tag #1`, or
 * `other ref #1`, numbered in the order given, which is `git for-each-ref` order.
 * Remote-tracking refs count as branches.
 * @param {string[]} refnames Full ref names, such as `refs/heads/main`.
 * @returns {NamedText[]}
 */
export function refTexts(refnames) {
  /** @type {Record<string, number>} */
  const counts = {};
  return refnames.map((ref) => {
    const kind =
      ref.startsWith("refs/heads/") || ref.startsWith("refs/remotes/")
        ? "branch"
        : ref.startsWith("refs/tags/")
          ? "tag"
          : "other ref";
    counts[kind] = (counts[kind] ?? 0) + 1;
    return { name: `${kind} #${counts[kind]}`, text: ref };
  });
}

/** @typedef {{ sha: string, type: string, content: Buffer }} GitObject */

/**
 * Parses `git cat-file --batch` output: for each object, a
 * `<sha> <type> <size>` line, then <size> bytes, then a newline. A `missing`
 * line has no content.
 * @param {Buffer} output
 * @returns {GitObject[]}
 */
export function parseCatFileBatch(output) {
  /** @type {GitObject[]} */
  const objects = [];
  let offset = 0;
  while (offset < output.length) {
    const end = output.indexOf(0x0a, offset);
    if (end === -1) {
      throw new Error("git cat-file output ended inside a header");
    }
    const [sha = "", type = "", size] = output.subarray(offset, end).toString("utf8").split(" ");
    offset = end + 1;
    if (type === "missing" || size === undefined) {
      continue;
    }
    const length = Number(size);
    objects.push({ sha, type, content: output.subarray(offset, offset + length) });
    offset += length + 1;
  }
  return objects;
}

/**
 * Scans file contents (blobs) and annotated tag objects, line by line. A blob
 * with a NUL byte is binary and is skipped, like any file that is not UTF-8
 * text. Findings name the object's short SHA, never its path.
 * @param {GitObject[]} objects
 * @param {Term[]} terms
 * @returns {string[]}
 */
export function findObjectMatches(objects, terms) {
  /** @type {string[]} */
  const findings = [];
  for (const { sha, type, content } of objects) {
    if ((type !== "blob" && type !== "tag") || content.includes(0)) {
      continue;
    }
    content
      .toString("utf8")
      .split("\n")
      .forEach((text, index) => {
        for (const line of matchingLines(text, terms)) {
          findings.push(`${type} ${sha.slice(0, 7)}:${index + 1} matches denylist line ${line}`);
        }
      });
  }
  return findings;
}
