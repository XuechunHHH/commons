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
// commits outside the range are not scanned. The check catches accidents,
// not adversaries.
//
// Findings name a location and a denylist line number, never a term. A path
// that itself matches is shown only by its index in `git ls-files`.

export const DENYLIST_ENV = "DENYLIST";
export const DENYLIST_FILE = "info/denylist";

export function parseDenylist(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const terms = [];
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
export function commitRange(env) {
  if (env.GITHUB_EVENT_NAME === "push") {
    const before = env.PUSH_BEFORE ?? "";
    return before !== "" && !ZERO_SHA_PATTERN.test(before) ? `${before}..HEAD` : "HEAD~1..HEAD";
  }
  return `origin/${env.GITHUB_BASE_REF || "main"}..HEAD`;
}

function matchingLines(text, terms) {
  const lower = text.toLowerCase();
  const hits = [];
  for (const { line, term } of terms) {
    if (lower.includes(term)) {
      hits.push(line);
    }
  }
  return hits;
}

// Returns a function that names a path in findings without revealing a term.
export function pathLabeler(paths, terms) {
  const hidden = new Map();
  paths.forEach((path, index) => {
    if (matchingLines(path, terms).length > 0) {
      hidden.set(path, `tracked path #${index + 1}`);
    }
  });
  return (path) => hidden.get(path) ?? path;
}

export function findContentMatches(files, terms, label = (path) => path) {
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

export function findPathMatches(paths, terms, label = (path) => path) {
  const findings = [];
  for (const path of paths) {
    for (const line of matchingLines(path, terms)) {
      findings.push(`${label(path)} path matches denylist line ${line}`);
    }
  }
  return findings;
}

// Scans named pieces of text, such as the branch name or a pull request title.
export function findTextMatches(texts, terms) {
  const findings = [];
  for (const { name, text } of texts) {
    for (const line of matchingLines(text.replace(/\n/g, " "), terms)) {
      findings.push(`${name} matches denylist line ${line}`);
    }
  }
  return findings;
}

export function findCommitMatches(commits, terms) {
  const findings = [];
  for (const { sha, text } of commits) {
    for (const line of matchingLines(text.replace(/\n/g, " "), terms)) {
      findings.push(`commit ${sha.slice(0, 7)} metadata matches denylist line ${line}`);
    }
  }
  return findings;
}

export function findDenylistMatches({ terms, files = [], paths = [], commits = [], texts = [] }) {
  const label = pathLabeler(paths, terms);
  return [
    ...findPathMatches(paths, terms, label),
    ...findContentMatches(files, terms, label),
    ...findCommitMatches(commits, terms),
    ...findTextMatches(texts, terms),
  ];
}

// Reads each path with `read`. A path deleted in the working tree is skipped;
// any other read error is thrown.
export function readTrackedFiles(paths, read) {
  const files = [];
  for (const path of paths) {
    try {
      files.push({ path, content: read(path) });
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
  }
  return files;
}

// Parses `git log --format=%H%x00%an %ae %cn %ce %s %b%x1e` output.
export function parseCommitLog(output) {
  return output
    .split("\x1e")
    .map((record) => record.replace(/^\n/, ""))
    .filter((record) => record.includes("\0"))
    .map((record) => {
      const [sha, text] = record.split("\0");
      return { sha, text };
    });
}
