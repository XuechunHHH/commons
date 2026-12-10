// Runs one real command and records what it prints, with the time of each
// chunk, so video/term_render.mjs can replay it in a terminal window at the
// same pace. Nothing is typed in by hand: the cast is the command's output.
//
//   node video/termcast.mjs <name> <cwd> <shown command> -- <program> [args...]
//
// <shown command> is the line the terminal shows at its prompt, and
// TERMCAST_TITLE, if set, replaces <cwd> in the window's title bar. Writes
// video/media/term/<name>.json: { command, cwd, events: [[seconds, text], ...], exit }.

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "media", "term");

const [name, cwd, shown, sep, program, ...args] = process.argv.slice(2);
if (sep !== "--" || program === undefined) {
  console.error(
    "usage: node video/termcast.mjs <name> <cwd> <shown command> -- <program> [args...]",
  );
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });
const t0 = Date.now();
/** @type {[number, string][]} */
const events = [];
const child = spawn(program, args, { cwd, env: { ...process.env, NO_COLOR: "1", TERM: "dumb" } });
const take = (chunk) => {
  const text = chunk.toString("utf8");
  events.push([(Date.now() - t0) / 1000, text]);
  process.stdout.write(text);
};
child.stdout.on("data", take);
child.stderr.on("data", take);
child.on("close", (code) => {
  writeFileSync(
    join(OUT, `${name}.json`),
    `${JSON.stringify({ command: shown, cwd: process.env.TERMCAST_TITLE ?? cwd, events, exit: code }, null, 1)}\n`,
  );
  console.error(
    `\n[termcast] ${name}: ${events.length} chunks, ${((Date.now() - t0) / 1000).toFixed(1)} s, exit ${code}`,
  );
});
