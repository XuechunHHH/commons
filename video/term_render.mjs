// Replays casts from video/termcast.mjs in a light terminal window and
// records the window with Playwright, for the video. The text is the
// command's real output, at its real pace or sped up by a stated factor that
// the window shows.
//
//   node video/term_render.mjs <take> <speed> <cast> [<cast> ...]
//
// Plays each cast in turn in one window: the prompt types the cast's command,
// then its output appears. Writes video/media/term/<take>.webm and
// <take>.json with the time each cast starts and ends.

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(HERE, "..", "apps", "web", "package.json"));
const { chromium } = require("@playwright/test");
const OUT = join(HERE, "media", "term");
// How long each cast stays on screen after its last line; TERM_HOLD_MS changes it.
const HOLD_MS = Number(process.env.TERM_HOLD_MS ?? 1800);

const [takeName, speedText, ...castNames] = process.argv.slice(2);
const speed = Number(speedText);
if (!takeName || !(speed > 0) || castNames.length === 0) {
  console.error("usage: node video/term_render.mjs <take> <speed> <cast> [<cast> ...]");
  process.exit(2);
}
if (castNames.includes(takeName)) {
  console.error(
    `the take "${takeName}" would overwrite the cast of the same name: pick another take name`,
  );
  process.exit(2);
}
const casts = castNames.map((n) => JSON.parse(readFileSync(join(OUT, `${n}.json`), "utf8")));

const PAGE = `<!doctype html><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;background:#faf9f6;font-family:Menlo,monospace}
  .win{position:absolute;inset:30px 56px 92px 56px;background:#fff;border:1px solid #e6e2da;border-radius:14px;
    box-shadow:0 2px 6px rgba(29,28,26,.05),0 10px 30px rgba(29,28,26,.06);overflow:hidden;display:flex;flex-direction:column}
  .bar{height:38px;border-bottom:1px solid #e6e2da;background:#e7f0f7;display:flex;align-items:center;padding:0 16px;gap:8px}
  .dot{width:11px;height:11px;border-radius:50%;border:1.5px solid #1d1c1a}
  .title{margin-left:12px;font:500 14px "Helvetica Neue",sans-serif;color:#6f6b64}
  .speed{margin-left:auto;font:500 14px "Helvetica Neue",sans-serif;color:#6f6b64}
  .screen{flex:1;padding:18px 22px;font-size:17px;line-height:1.45;color:#1d1c1a;white-space:pre-wrap;overflow:hidden;
    display:flex;flex-direction:column;justify-content:flex-end}
  .screen pre{margin:0;font:inherit;white-space:pre-wrap}
  .p{color:#a3482a}
  .dim{color:#9a958c}
</style><div class="win"><div class="bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span>
<span class="title" id="title"></span><span class="speed" id="speed"></span></div><div class="screen" id="s"></div></div>`;

mkdirSync(OUT, { recursive: true });
const dir = join(OUT, `.${takeName}`);
rmSync(dir, { recursive: true, force: true });
const browser = await chromium.launch();
// Playwright records CSS pixels: a full-size window with the page zoomed in stays sharp.
const ctx = await browser.newContext({
  viewport: { width: 1920, height: 1080 },
  recordVideo: { dir, size: { width: 1920, height: 1080 } },
});
const page = await ctx.newPage();
await page.setContent(PAGE);
await page.evaluate(() => {
  document.documentElement.style.zoom = "1.6";
});
await page.evaluate((s) => {
  document.getElementById("speed").textContent = s === 1 ? "" : `played ${s}× faster`;
}, speed);
const t0 = Date.now();
/** @type {{ cast: string, start: number, output: number, end: number }[]} */
const marks = [];
await page.waitForTimeout(600);
for (const [i, cast] of casts.entries()) {
  const start = (Date.now() - t0) / 1000;
  await page.evaluate(
    ({ cwd, id }) => {
      document.getElementById("title").textContent = cwd;
      const line = document.createElement("div");
      line.innerHTML = `<span class="p">$ </span><span id="${id}"></span>`;
      const out = document.createElement("pre");
      out.id = `${id}-out`;
      document.getElementById("s").append(line, out);
    },
    { cwd: cast.cwd.replace(/^\/private/, ""), id: `cmd${i}` },
  );
  // The prompt types the command at a steady pace.
  for (let k = 1; k <= cast.command.length; k++) {
    await page.evaluate(
      ({ id, text }) => {
        document.getElementById(id).textContent = text;
      },
      { id: `cmd${i}`, text: cast.command.slice(0, k) },
    );
    await page.waitForTimeout(14);
  }
  await page.waitForTimeout(350);
  const output = (Date.now() - t0) / 1000;
  let shown = 0;
  for (const [at, text] of cast.events) {
    const due = output * 1000 + (at * 1000) / speed;
    const wait = due - (Date.now() - t0);
    if (wait > 0) await page.waitForTimeout(wait);
    await page.evaluate(
      ({ id, chunk }) => {
        const span = document.createElement("span");
        span.textContent = chunk;
        if (/^\[(tool|sandbox|denied)\]/.test(chunk.trimStart())) span.className = "dim";
        document.getElementById(id).append(span);
      },
      { id: `cmd${i}-out`, chunk: text },
    );
    shown += 1;
  }
  await page.waitForTimeout(HOLD_MS);
  marks.push({ cast: castNames[i], start, output, end: (Date.now() - t0) / 1000 });
  console.log(
    `  ${takeName}: ${castNames[i]} ${start.toFixed(1)} to ${marks.at(-1).end.toFixed(1)} s, ${shown} chunks`,
  );
  if (i < casts.length - 1) {
    await page.evaluate(() => {
      document.getElementById("s").append(document.createTextNode("\n"));
    });
  }
}
await ctx.close();
await browser.close();
const file = readdirSync(dir).find((f) => f.endsWith(".webm"));
renameSync(join(dir, file), join(OUT, `${takeName}.webm`));
rmSync(dir, { recursive: true, force: true });
writeFileSync(join(OUT, `${takeName}.json`), `${JSON.stringify({ speed, marks }, null, 2)}\n`);
