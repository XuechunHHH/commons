// Records the video's terminal takes with real runs, no tokens, and no model:
//
// - scripted-a: the scripted agent without Commons, building from a plain note;
// - scripted-b: the same agent through `commons run`, on a project that holds
//   the sample's store, calling `check` before it builds;
// - agents: `commons agents`, the agents `commons run` knows.
//
//   npx tsc -b && node video/record_runs.mjs
//
// Each run is a temporary Commons home under the system temp folder, so
// nothing touches ~/.commons. The sample project is the committed store,
// data/billing-rewrite.rl, under the sample's own project ID. The runs see a
// PATH with only Node.js and the system folders, so no agent installed on
// this computer appears. Writes video/media/term/<name>.json through
// video/termcast.mjs; video/term_render.mjs turns them into video.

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
const CLI = join(ROOT, "apps", "daemon", "dist", "cli.js");
const NODE = process.execPath;
const SAMPLE = JSON.parse(readFileSync(join(ROOT, "data", "sample-events.json"), "utf8")).project;
const TERM = join(HERE, "media", "term");
// The folder the runs work in, and the one the terminal shows.
const WORK = "/tmp/billing";
const ENV = {
  PATH: `${dirname(NODE)}:/usr/bin:/bin`,
  HOME: tmpdir(),
  NO_COLOR: "1",
  ...(process.env.SCRIPTED_AGENT_TOOL
    ? { SCRIPTED_AGENT_TOOL: process.env.SCRIPTED_AGENT_TOOL }
    : {}),
};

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
execFileSync(NODE, [join(HERE, "write-note.mjs"), join(WORK, "NOTES.md")], { stdio: "ignore" });

/** Runs one command through termcast. `shown` is the line the terminal shows. */
function cast(name, shown, program, args, env = {}) {
  execFileSync(NODE, [join(HERE, "termcast.mjs"), name, WORK, shown, "--", program, ...args], {
    env: { ...ENV, COMMONS_HOME: home, TERMCAST_TITLE: WORK, ...env },
    stdio: ["ignore", "inherit", "inherit"],
  });
  // The live view's one-time pairing code is not part of the story; show it as dots.
  const file = join(TERM, `${name}.json`);
  const data = JSON.parse(readFileSync(file, "utf8"));
  data.events = data.events.map(([at, text]) => [
    at,
    text.replace(/pairing code \w+/g, "pairing code ••••••••"),
  ]);
  writeFileSync(file, `${JSON.stringify(data, null, 1)}\n`);
}

const adapter = `${NODE} ${join(HERE, "scripted-agent.mjs")}`;
cast("scripted-a", "node scripted-agent.mjs --note NOTES.md", NODE, [
  join(HERE, "scripted-agent.mjs"),
  "--note",
  join(WORK, "NOTES.md"),
]);
cast(
  "scripted-b",
  'commons run scripted --adapter "node scripted-agent.mjs" --prompt "Build the invoice PDF"',
  NODE,
  [
    CLI,
    "run",
    "scripted",
    "--project",
    SAMPLE.id,
    "--cwd",
    WORK,
    "--adapter",
    adapter,
    "--prompt",
    "Build the invoice PDF for the December run.",
  ],
);
// Run B is only a take if the tool really flagged the decision.
const b = JSON.parse(readFileSync(join(TERM, "scripted-b.json"), "utf8"));
const said = b.events.map(([, text]) => text).join("");
if (!said.includes("Commons says:") || said.includes("could not run")) {
  throw new Error(
    "run B did not get a flag from check, so it is not a take: see video/media/term/scripted-b.json",
  );
}
cast("agents", "commons agents", NODE, [CLI, "agents"]);
console.log(`recorded scripted-a, scripted-b, and agents in ${TERM}`);
