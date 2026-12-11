// Shows run A of the scripted agent, the one without Commons, as the agent's own chat: the task
// the person gave it, then what it said, line by line. The text is run A's real output, from
// video/media/term/scripted-a.json (video/record_runs.mjs). It printed everything at once, so the
// lines appear one by one at a reading pace, PACE_MS apart.
//
//   node video/chat_render.mjs
//
// Writes video/media/term/chat-a.webm, 960 by 1080, the left half of the side-by-side shot, and
// chat-a.json with the time the last line appears.

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TASK } from "./task.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(HERE, "..", "apps", "web", "package.json"));
const { chromium } = require("@playwright/test");
const OUT = join(HERE, "media", "term");
const PACE_MS = 650;

const cast = JSON.parse(readFileSync(join(OUT, "scripted-a.json"), "utf8"));
const lines = cast.events
  .map(([, text]) => text)
  .join("")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line !== "" && !line.startsWith("Task:"));

const PAGE = `<!doctype html><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;background:#faf9f6;font-family:"Helvetica Neue",sans-serif;color:#1d1c1a}
  .win{position:absolute;inset:120px 36px 150px 36px;background:#fff;border:1px solid #e6e2da;border-radius:16px;
    box-shadow:0 2px 6px rgba(29,28,26,.05),0 10px 30px rgba(29,28,26,.06);overflow:hidden;display:flex;flex-direction:column}
  .bar{padding:16px 22px;border-bottom:1px solid #e6e2da;background:#e7f0f7;font-weight:600;font-size:18px}
  .bar span{font-weight:400;color:#6f6b64}
  .body{flex:1;padding:20px 22px;display:flex;flex-direction:column;gap:12px;font-size:19px;line-height:1.45;overflow:hidden}
  .you{align-self:flex-end;background:#f1efea;border-radius:14px;padding:10px 14px;max-width:80%}
  .agent{max-width:92%}
  .note{color:#6f6b64;border-left:2px solid #e6e2da;padding-left:10px}
</style><div class="win"><div class="bar">Bob's agent <span>· its own notes, no Commons</span></div><div class="body" id="b"></div></div>`;

mkdirSync(OUT, { recursive: true });
const dir = join(OUT, ".chat-a");
rmSync(dir, { recursive: true, force: true });
const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 960, height: 1080 },
  recordVideo: { dir, size: { width: 960, height: 1080 } },
});
const page = await ctx.newPage();
await page.setContent(PAGE);
const t0 = Date.now();
const add = (cls, text) =>
  page.evaluate(
    ([c, t]) => {
      const div = document.createElement("div");
      div.className = c;
      div.textContent = t;
      document.getElementById("b").append(div);
    },
    [cls, text],
  );
await page.waitForTimeout(500);
await add("you", TASK);
await page.waitForTimeout(PACE_MS);
for (const line of lines) {
  // The note's lines are what the agent read; the rest is what it said.
  await add(/^(Decision|Why|Based on)/.test(line) ? "agent note" : "agent", line);
  await page.waitForTimeout(PACE_MS);
}
const done = (Date.now() - t0) / 1000;
await page.waitForTimeout(2500);
await ctx.close();
await browser.close();
const file = readdirSync(dir).find((f) => f.endsWith(".webm"));
renameSync(join(dir, file), join(OUT, "chat-a.webm"));
rmSync(dir, { recursive: true, force: true });
writeFileSync(
  join(OUT, "chat-a.json"),
  `${JSON.stringify({ done, lines: lines.length }, null, 2)}\n`,
);
console.log(`chat-a: ${lines.length} lines, the last at ${done.toFixed(1)} s`);
