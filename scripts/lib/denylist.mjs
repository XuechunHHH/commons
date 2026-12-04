// Rules for the denylist check. The terms never live in the repo. They come
// from the DENYLIST environment variable (a CI secret) or from an untracked
// file in the git directory, one plain-text term per line.
//
// Limits: matching is case-insensitive substring search, line by line, on
// files read as UTF-8. A term split across lines, or hidden in another
// encoding, is not found. The check catches accidents, not adversaries.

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
    if (headRepo !== env.GITHUB_REPOSITORY) {
      return "skip";
    }
  }
  return "fail";
}

function matchingLines(text, terms) {
  const hits = [];
  for (const { line, term } of terms) {
    if (text.toLowerCase().includes(term)) {
      hits.push(line);
    }
  }
  return hits;
}

export function findContentMatches(files, terms) {
  const findings = [];
  for (const { path, content } of files) {
    content.split("\n").forEach((text, index) => {
      for (const line of matchingLines(text, terms)) {
        findings.push(`${path}:${index + 1} matches denylist line ${line}`);
      }
    });
  }
  return findings;
}

export function findPathMatches(paths, terms) {
  const findings = [];
  for (const path of paths) {
    for (const line of matchingLines(path, terms)) {
      findings.push(`${path} path matches denylist line ${line}`);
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

export function findDenylistMatches({ terms, files = [], paths = [], commits = [] }) {
  return [
    ...findPathMatches(paths, terms),
    ...findContentMatches(files, terms),
    ...findCommitMatches(commits, terms),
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
