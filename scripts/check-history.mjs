// A one-time scan before the repo goes public. It runs the denylist matching
// from scripts/lib/denylist.mjs over everything that every ref reaches: the
// metadata of each commit, the contents of each file in every commit (each
// blob, so a term added and later removed is found), each annotated tag
// message and tagger, and each ref name (local and remote-tracking branches,
// tags, notes, and any other ref). Binary files are skipped. It is not part
// of `npm run check`. AGENTS.md says how to fetch every ref before running it.
//
// Usage: node scripts/check-history.mjs [repo-folder]
//
// Unlike the denylist check, it fails when no denylist is found, because a
// skipped scan would look like a clean one. It prints ref numbers, short
// commit and object SHAs, and denylist line numbers, never a term, a ref
// name, or a path.

import { resolve } from "node:path";
import {
  COMMIT_FORMAT,
  DENYLIST_ENV,
  DENYLIST_FILE,
  findCommitMatches,
  findObjectMatches,
  findTextMatches,
  parseCatFileBatch,
  parseCommitLog,
  parseDenylist,
  refTexts,
} from "./lib/denylist.mjs";
import { gitIn, gitObjects, loadDenylistText, REPO_ROOT } from "./lib/repo.mjs";

const REF_FORMAT = "--format=%(refname)";

function main() {
  const repo = resolve(process.argv[2] ?? REPO_ROOT);
  const git = gitIn(repo);
  const text = loadDenylistText(process.env, repo);
  if (text === undefined) {
    console.error(
      `History check failed: no ${DENYLIST_ENV} variable and no .git/${DENYLIST_FILE} file, so nothing was scanned.`,
    );
    return 1;
  }
  const { terms, errors } = parseDenylist(text);
  if (errors.length > 0) {
    console.error(`History check failed: ${errors.join("; ")}.`);
    return 1;
  }

  const refnames = git("for-each-ref", REF_FORMAT)
    .split("\n")
    .filter((ref) => ref.length > 0);
  const refs = refTexts(refnames);
  const commits = refnames.length > 0 ? parseCommitLog(git("log", "--all", COMMIT_FORMAT)) : [];
  // Every object any ref reaches, once each. Each line is `<sha>` or `<sha> <path>`.
  const shas = new Set(
    refnames.length > 0
      ? git("rev-list", "--all", "--objects")
          .split("\n")
          .map((line) => line.split(" ")[0] ?? "")
          .filter((sha) => sha.length > 0)
      : [],
  );
  const objects = parseCatFileBatch(gitObjects(repo, [...shas]));

  const findings = [
    ...findCommitMatches(commits, terms),
    ...findObjectMatches(objects, terms),
    ...findTextMatches(refs, terms),
  ];
  if (findings.length > 0) {
    console.error("Denylisted terms found in history:");
    for (const finding of findings) {
      console.error(`  ${finding}`);
    }
    console.error(`Ref numbers follow \`git for-each-ref ${REF_FORMAT}\` order, per kind.`);
    console.error("Find the commits that hold an object with `git log --all --find-object=<sha>`.");
    return 1;
  }
  const count = (/** @type {string} */ kind) =>
    refs.filter(({ name }) => name.startsWith(`${kind} #`)).length;
  const blobs = objects.filter(({ type }) => type === "blob").length;
  const tagObjects = objects.filter(({ type }) => type === "tag").length;
  console.log(
    `History check passed: ${commits.length} commits, ${blobs} files, ${tagObjects} tag messages, ${count("branch")} branches, ${count("tag")} tags, ${count("other ref")} other refs, ${terms.length} terms.`,
  );
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`History check failed: ${message.split("\n")[0]}`);
  process.exitCode = 1;
}
