// Writes packages/core/src/queries/index.ts from the .cypher files beside
// it: `npm run queries`. See scripts/lib/queries.mjs.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { QUERIES_DIR, QUERIES_MODULE, QUERY_EXTENSION, renderQueries } from "./lib/queries.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * The query files, by name.
 * @param {string} root The repo root.
 * @returns {{ name: string, text: string }[]}
 */
export function readQueryFiles(root) {
  const dir = join(root, QUERIES_DIR);
  return readdirSync(dir)
    .filter((name) => name.endsWith(QUERY_EXTENSION))
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = readQueryFiles(REPO_ROOT);
  writeFileSync(join(REPO_ROOT, QUERIES_MODULE), renderQueries(files));
  console.log(`Wrote ${QUERIES_MODULE} from ${files.length} query files.`);
}
