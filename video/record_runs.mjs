// Records the scripted agent's two real runs, with no tokens and no model:
//
// - scripted-a: the agent without Commons, building from a plain note;
// - scripted-b: the same agent through `commons run`, on a project that holds
//   the sample's store, calling `check` before it builds.
//
//   npx tsc -b && node video/record_runs.mjs
//
// The home is video/sample-home.mjs's, so nothing touches ~/.commons. Writes
// video/media/term/<name>.json through video/termcast.mjs. video/chat_render
// (term_render.mjs with CHAT=1) shows run A as the agent's chat, and
// video/record_live.mjs records run B in the web app's live view.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI, ENV, NODE, SAMPLE, sampleHome, WORK } from "./sample-home.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TERM = join(HERE, "media", "term");
const home = sampleHome();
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
if (!said.includes("Commons says: Rests on") || said.includes("could not run")) {
  throw new Error(
    "run B did not get a flag from check, so it is not a take: see video/media/term/scripted-b.json",
  );
}
console.log(`recorded scripted-a and scripted-b in ${TERM}`);
