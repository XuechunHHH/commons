// Writes the sample project's two committed files:
//
// - `data/sample-events.json`, the events, built from scripts/sample/story.ts;
// - `data/billing-rewrite.rl`, a single-file Relate store built from that
//   JSON with Relate's Node.js build, for judges to open in any Relate install.
//
// The web app loads the same JSON file and applies the same events, because
// Relate's WebAssembly build cannot open a `.rl` file.
//
// Run with `npm run sample -w apps/web`. `--check` only verifies that the
// committed JSON matches the story, and writes nothing.

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_EVENTS_PER_CALL, Projector, relateNodeStore } from "@commons/core";
import { Database } from "@relate/relate";
import { buildSampleFile, type SampleFile } from "./sample/story.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

/** Where the committed events file lives, relative to the repo root. */
export const SAMPLE_EVENTS_PATH = "data/sample-events.json";

/** Where the committed Relate store lives, relative to the repo root. */
export const SAMPLE_STORE_PATH = "data/billing-rewrite.rl";

function eventsText(file: SampleFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

async function buildStore(file: SampleFile, path: string): Promise<void> {
  // A Relate file can't be reopened in the same process, so start fresh.
  rmSync(path, { force: true, recursive: true });
  const database = Database.open(path);
  const store = relateNodeStore(database.connect());
  const projector = await Projector.open(store, {
    project: file.project.id,
    creator: file.project.creator,
  });
  // The events are already in clock order, so plain batches keep it.
  const outcomes = [];
  for (let start = 0; start < file.events.length; start += MAX_EVENTS_PER_CALL) {
    const batch = file.events.slice(start, start + MAX_EVENTS_PER_CALL);
    outcomes.push(...(await projector.apply(batch)).outcomes);
  }
  const notApplied = outcomes.filter((outcome) => outcome.status !== "applied");
  if (notApplied.length > 0) {
    throw new Error(`${notApplied.length} sample events were not applied`);
  }
  // The project's name and goal are not events yet, so the store records them
  // on its Project node for anyone who opens the file.
  await store.run("MATCH (p:Project {id: $id}) SET p.name = $name, p.goal = $goal", {
    id: file.project.id,
    name: file.project.name,
    goal: file.project.goal,
  });
  database.checkpoint();
  console.log(`Wrote ${path}: ${outcomes.length} events applied.`);
}

async function main(): Promise<void> {
  const file = await buildSampleFile();
  const eventsPath = join(REPO_ROOT, SAMPLE_EVENTS_PATH);
  const text = eventsText(file);
  if (process.argv.includes("--check")) {
    const committed = existsSync(eventsPath) ? readFileSync(eventsPath, "utf8") : "";
    if (committed !== text) {
      console.error(`${SAMPLE_EVENTS_PATH} is out of date. Run npm run sample -w apps/web.`);
      process.exit(1);
    }
    console.log(`${SAMPLE_EVENTS_PATH} matches the story (${file.events.length} events).`);
    return;
  }
  writeFileSync(eventsPath, text);
  console.log(`Wrote ${SAMPLE_EVENTS_PATH}: ${file.events.length} events.`);
  // The store is built from the JSON as written, not from memory.
  const written = JSON.parse(readFileSync(eventsPath, "utf8")) as SampleFile;
  await buildStore(written, join(REPO_ROOT, SAMPLE_STORE_PATH));
}

await main();
