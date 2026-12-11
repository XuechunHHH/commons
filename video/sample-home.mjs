// A temporary Commons home whose project is the committed sample store, for the video's real runs:
// device keys from a real `connect` (its scratch project's relay is a closed local port, so
// nothing syncs), and the sample's store and settings under the sample's own project ID.

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
export const CLI = join(ROOT, "apps", "daemon", "dist", "cli.js");
export const NODE = process.execPath;
export const SAMPLE = JSON.parse(
  readFileSync(join(ROOT, "data", "sample-events.json"), "utf8"),
).project;
/** The folder the runs work in, and the one the video shows. */
export const WORK = "/tmp/billing";
/** A PATH with only Node.js and the system folders, so no agent installed here appears. */
export const ENV = {
  PATH: `${dirname(NODE)}:/usr/bin:/bin`,
  HOME: tmpdir(),
  NO_COLOR: "1",
  ...(process.env.SCRIPTED_AGENT_TOOL
    ? { SCRIPTED_AGENT_TOOL: process.env.SCRIPTED_AGENT_TOOL }
    : {}),
};

/** Makes the home. Returns its path. */
export function sampleHome() {
  const home = mkdtempSync(join(tmpdir(), "commons-video-home-"));
  mkdirSync(WORK, { recursive: true });
  const run = (args, env = {}) =>
    execFileSync(NODE, [CLI, ...args], {
      env: { ...ENV, COMMONS_HOME: home, ...env },
      encoding: "utf8",
    });

  // This device's keys, made by a real `connect`. Its own scratch project never syncs: the relay
  // address is a closed local port.
  run(["connect", "--new", "Scratch", "--as", "Bob", "--relay", "ws://127.0.0.1:9"]);
  const projects = join(home, "projects");
  const scratch = readdirSync(projects).find((f) => f.endsWith(".json"));
  const template = JSON.parse(readFileSync(join(projects, scratch), "utf8")).template;
  // The sample project: the committed store, and settings with the sample's ID, name, and creator.
  cpSync(join(ROOT, "data", "billing-rewrite.rl"), join(projects, `${SAMPLE.id}.rl`), {
    recursive: true,
  });
  writeFileSync(
    join(projects, `${SAMPLE.id}.json`),
    JSON.stringify({
      id: SAMPLE.id,
      name: SAMPLE.name,
      goal: SAMPLE.goal,
      creator: SAMPLE.creator,
      template,
    }),
  );
  chmodSync(join(projects, `${SAMPLE.id}.json`), 0o600);
  return home;
}
