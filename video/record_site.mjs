// Records the live site for the video: real browser sessions on
// https://commons-memory.pages.dev, one take per shot, with Playwright.
//
//   node video/record_site.mjs [shot ...]     shots: morning agentlive guide assistant (default: all)
//
// Each take writes video/media/site/<shot>.webm and <shot>.json, the times (in seconds from the
// start of the take) of the moments the edit cuts on.
//
// Every shot is framed on the thing to look at. `focus` scrolls the element to the middle of the
// window, then zooms the page in on it until it fills about two thirds of the frame, and dims the
// rest behind a soft spotlight with a thin clay ring. The zoom is the browser's own, so the text
// is drawn at full sharpness, never an enlarged video. Headless video shows no mouse cursor, and
// the takes draw none. Nothing is staged: the sample is the site's own, and Bob's agent is a
// real `commons run` of the scripted agent, paired to the Agent tab.

import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI, ENV, NODE, SAMPLE as SAMPLE_PROJECT, sampleHome, WORK } from "./sample-home.mjs";
import { TASK } from "./task.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(HERE, "..", "apps", "web", "package.json"));
const { chromium } = require("@playwright/test");

const SITE = process.env.COMMONS_SITE ?? "https://commons-memory.pages.dev";
const APP = `${SITE}/app/`;
const SAMPLE = `${APP}#/p/sample-billing-rewrite`;
const OUT = join(HERE, "media", "site");
// The window: the video's own size, so nothing is scaled after the browser draws it.
const VIEW = { width: 1920, height: 1080 };

// The drift (see `focus`). `__drift_start` scales the page slowly about the window's centre, where
// the framed box sits, and grows the ring with it. `__settle` stops it where it is: the page keeps
// that zoom, and `window.__focus` learns it. A click needs that, since Playwright waits for a moving
// element to come to rest; `act` stops the drift, acts, and starts it again.
const SETTLE = `
  window.__drift_start = () => {
    const f = window.__focus;
    if (!f || window.__drift) return;
    const body = document.body;
    const k = 1.04;
    const timing = { duration: 10000, fill: "forwards", easing: "linear" };
    const bx = f.dx - scrollX;
    const by = f.dy - scrollY;
    const tx2 = (innerWidth / 2) * (1 - k) + k * (bx + f.tx) - bx;
    const ty2 = (innerHeight / 2) * (1 - k) + k * (by + f.ty) - by;
    const from = "translate(" + f.tx + "px, " + f.ty + "px) scale(" + f.s + ")";
    const to = "translate(" + tx2 + "px, " + ty2 + "px) scale(" + k * f.s + ")";
    window.__drift = [[body, body.animate([{ transform: from }, { transform: to }], timing)]];
    const ring = document.getElementById("rec-spot");
    if (ring) {
      const r0 = getComputedStyle(ring).transform;
      const base = r0 === "none" ? "" : r0 + " ";
      window.__drift.push([ring, ring.animate([{ transform: base + "scale(1)" }, { transform: base + "scale(" + k + ")" }], timing)]);
    }
  };
  window.__settle = () => {
    if (!window.__drift) return;
    for (const [el, a] of window.__drift) {
      el.style.transition = "none";
      a.commitStyles();
      a.cancel();
      el.getBoundingClientRect();
    }
    window.__drift = undefined;
    if (window.__focus) {
      const m = new DOMMatrix(getComputedStyle(document.body).transform);
      window.__focus = { ...window.__focus, s: m.a, tx: m.e, ty: m.f };
    }
  };
`;

/** Stops the drift, runs one action (a click, a choice), and starts the drift again. */
async function act(page, action) {
  await page.evaluate(() => window.__settle());
  await action();
  await page.evaluate(() => window.__drift_start?.()).catch(() => {});
}

/**
 * One take: a browser context that records video, and the markers the edit uses.
 * @param {any} browser
 * @param {string} name
 */
async function take(browser, name) {
  const dir = join(OUT, `.${name}`);
  rmSync(dir, { recursive: true, force: true });
  const ctx = await browser.newContext({ viewport: VIEW, recordVideo: { dir, size: VIEW } });
  await ctx.addInitScript(SETTLE);
  const page = await ctx.newPage();
  const t0 = Date.now();
  /** @type {Record<string, number | string>} */
  const marks = {};
  /** @param {string} key */
  const mark = (key) => {
    marks[key] = (Date.now() - t0) / 1000;
    console.log(`  ${name}: ${key} at ${marks[key].toFixed(2)} s`);
  };
  const finish = async () => {
    await ctx.close();
    const file = readdirSync(dir).find((f) => f.endsWith(".webm"));
    renameSync(join(dir, file), join(OUT, `${name}.webm`));
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(join(OUT, `${name}.json`), `${JSON.stringify(marks, null, 2)}\n`);
  };
  return { page, mark, finish };
}

/**
 * Frames one element, or several as one box: scrolls it to the middle, zooms the page in on it
 * over `ms` until it fills `fill` of the frame (at most `most` times), and dims the rest with a
 * clay-ringed spotlight. `extra` widens the box, in CSS pixels, to keep a little context; with
 * `text`, a block is framed on its words, not its full width; with `ring: false` nothing is dimmed.
 * Framing again while zoomed moves the zoom and the ring from where they are, so the page never
 * jumps back to its normal size. Once framed, the view keeps drifting in, about 4% over 12 s, so
 * no frame holds still while the narration speaks.
 */
async function focus(
  page,
  target,
  { fill = 0.66, most = 2.6, ms = 1400, extra = 18, text = false, ring: showRing = true } = {},
) {
  const locators = Array.isArray(target) ? target : [target];
  const zoomed = await page.evaluate(() => Boolean(window.__focus));
  if (!zoomed) await locators[0].scrollIntoViewIfNeeded();
  const handles = await Promise.all(locators.map((l) => l.elementHandle()));
  await page.evaluate(
    async ([els, fill, most, ms, extra, text, showRing]) => {
      const body = document.body;
      // A drift in progress stops where it is, and the frame moves on from there.
      window.__settle();
      // The page's transform: translate(tx, ty) scale(s) about the body's top left, which is kept
      // in document coordinates, since a click may scroll the page while it is zoomed. Rectangles
      // are measured on screen and mapped back to the page's own coordinates.
      let f = window.__focus && {
        ...window.__focus,
        bx: window.__focus.dx - scrollX,
        by: window.__focus.dy - scrollY,
      };
      const back = (r) =>
        f
          ? {
              left: f.bx + (r.left - f.bx - f.tx) / f.s,
              top: f.by + (r.top - f.by - f.ty) / f.s,
              right: f.bx + (r.right - f.bx - f.tx) / f.s,
              bottom: f.by + (r.bottom - f.by - f.ty) / f.s,
            }
          : r;
      const rect = (el) => {
        if (!text) return back(el.getBoundingClientRect());
        const range = document.createRange();
        range.selectNodeContents(el);
        return back(range.getBoundingClientRect());
      };
      const union = () => {
        const rs = els.map(rect);
        const x = Math.min(...rs.map((r) => r.left)) - extra;
        const y = Math.min(...rs.map((r) => r.top)) - extra;
        const w = Math.max(...rs.map((r) => r.right)) + extra - x;
        const h = Math.max(...rs.map((r) => r.bottom)) + extra - y;
        return { x, y, w, h };
      };
      if (!f) {
        const b0 = union();
        window.scrollBy({ top: b0.y + b0.h / 2 - innerHeight / 2 });
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      const box = union();
      const s = Math.min((fill * innerWidth) / box.w, (fill * innerHeight) / box.h, most);
      if (!f) {
        const rb = body.getBoundingClientRect();
        f = {
          bx: rb.left,
          by: rb.top,
          dx: rb.left + scrollX,
          dy: rb.top + scrollY,
          s: 1,
          tx: 0,
          ty: 0,
        };
      }
      // The box's centre goes to the window's centre.
      const tx = innerWidth / 2 - f.bx - s * (box.x + box.w / 2 - f.bx);
      const ty = innerHeight / 2 - f.by - s * (box.y + box.h / 2 - f.by);
      window.__focus = { ...f, s, tx, ty };
      body.style.transformOrigin = "0 0";
      body.style.transition = `transform ${ms}ms cubic-bezier(.45,0,.25,1)`;
      // The ring sits on the root element, outside the scaled body, and moves to the box's final place.
      let ring = showRing ? document.getElementById("rec-spot") : null;
      const place = (x, y, w, h) => {
        ring.style.left = `${x}px`;
        ring.style.top = `${y}px`;
        ring.style.width = `${w}px`;
        ring.style.height = `${h}px`;
      };
      if (showRing && !ring) {
        ring = document.createElement("div");
        ring.id = "rec-spot";
        ring.style.cssText =
          "position:fixed;box-sizing:border-box;border-radius:16px;border:2px solid rgba(163,72,42,.85);" +
          "box-shadow:0 0 0 6000px rgba(250,249,246,.68);pointer-events:none;z-index:2147483646;opacity:0";
        place(box.x, box.y, box.w, box.h);
        document.documentElement.append(ring);
        ring.getBoundingClientRect();
      }
      if (ring) ring.style.transition = `all ${ms}ms cubic-bezier(.45,0,.25,1)`;
      requestAnimationFrame(() => {
        body.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`;
        if (ring) {
          place((innerWidth - box.w * s) / 2, (innerHeight - box.h * s) / 2, box.w * s, box.h * s);
          ring.style.transform = "none";
          ring.style.opacity = "1";
        }
      });
      setTimeout(() => window.__drift_start(), ms + 30);
    },
    [handles, fill, most, ms, extra, text, showRing],
  );
  await page.waitForTimeout(ms + 150);
}

/** Zooms back out and removes the spotlight. */
async function unfocus(page, ms = 700) {
  await page.evaluate((ms) => {
    for (const [, a] of window.__drift ?? []) a.cancel();
    window.__drift = undefined;
    window.__focus = undefined;
    document.getElementById("rec-spot")?.remove();
    document.body.style.transition = ms ? `transform ${ms}ms ease` : "";
    document.body.style.transform = "";
  }, ms);
  if (ms) await page.waitForTimeout(ms + 100);
}

/**
 * Hides, for the rest of the take, the box around any line of text that starts with one of
 * `starts`: notices that belong to the recording machine, not the product. An observer hides each
 * one the moment it appears, so no frame shows it.
 */
async function hideAlways(page, starts) {
  await page.evaluate((starts) => {
    const hide = () => {
      for (const el of document.body.querySelectorAll("*")) {
        const own = [...el.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
        if (own && starts.some((t) => own.textContent.trim().startsWith(t)) && el.parentElement) {
          el.parentElement.style.display = "none";
        }
      }
    };
    hide();
    new MutationObserver(hide).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }, starts);
}

/** Moves the mouse to an element in small steps, then clicks it. */
async function glideClick(page, locator, pause = 250) {
  await page.evaluate(() => window.__settle());
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 25 });
  await page.waitForTimeout(pause);
  await locator.click();
  await page.evaluate(() => window.__drift_start?.()).catch(() => {});
}

const SHOTS = {
  // Ana's morning: the To check card, the flagged decision, and a new decision.
  async morning(browser) {
    const { page, mark, finish } = await take(browser, "morning");
    await page.goto(SAMPLE);
    const card = page
      .locator("section, div")
      .filter({ has: page.getByRole("heading", { name: /To check/ }) })
      .last();
    await card.waitFor({ timeout: 120000 });
    await page.waitForTimeout(400);
    mark("brief");
    // The Brief, pushed in a little while the narration asks what Ana sees.
    await focus(page, page.locator("main"), {
      fill: 1,
      most: 1.05,
      ms: 1800,
      extra: 0,
      ring: false,
    });
    await focus(page, card);
    mark("card");
    await page.waitForTimeout(3000);
    const row = card
      .locator("a")
      .filter({ hasText: "Use Stripe invoices, not our own PDFs" })
      .first();
    await glideClick(page, row, 400);
    await unfocus(page, 0);
    const flagCard = page
      .locator("section, div, aside")
      .filter({ has: page.getByRole("heading", { name: "The source now" }) })
      .last();
    await flagCard.waitFor();
    await page.waitForTimeout(600);
    mark("flagged");
    await focus(page, flagCard, { fill: 0.72 });
    mark("used-now");
    await page.waitForTimeout(4200);
    await glideClick(page, page.getByRole("button", { name: "Make a new decision" }), 300);
    const choice = page.getByRole("textbox", { name: "Decision" });
    await choice.waitFor();
    const form = page.locator("form").filter({ has: choice }).first();
    await focus(page, form, { fill: 0.7, ms: 900 });
    mark("decide");
    await choice.pressSequentially("Use Stripe invoices, with the VAT number on each PDF", {
      delay: 28,
    });
    const reason = page.getByRole("textbox", { name: "Reason" });
    await act(page, () => reason.click());
    await reason.pressSequentially(
      "The finance team changed the request on Dec 10: each PDF must show the VAT number.",
      { delay: 16 },
    );
    await act(page, () => page.getByRole("button", { name: "Record decision" }).click());
    await page.waitForTimeout(1200);
    mark("decided");
    await unfocus(page, 0);
    await page.getByRole("link", { name: "Brief", exact: true }).first().click();
    const clean = page.getByText(/decisions hold/).first();
    await clean.waitFor({ timeout: 30000 });
    await focus(page, clean, { fill: 0.6, most: 2.4, ms: 900, extra: 30, text: true });
    mark("clean");
    await page.waitForTimeout(3000);
    mark("end");
    await finish();
  },

  // Bob's agent in the web app: a real `commons run` of the scripted agent on the sample, paired
  // to the Agent tab's live view, calling `check` before it builds. The shot is framed on the
  // conversation, from "You asked" through the agent's message.
  async agentlive(browser) {
    const home = sampleHome();
    const go = join(WORK, "go");
    rmSync(go, { force: true });
    // `commons run` gives the adapter a clean environment, so the go file is passed through env(1).
    const adapter = `/usr/bin/env SCRIPTED_AGENT_GO=${go} ${NODE} ${join(HERE, "scripted-agent.mjs")}`;
    const child = spawn(
      NODE,
      [
        CLI,
        "run",
        "scripted",
        "--project",
        SAMPLE_PROJECT.id,
        "--cwd",
        WORK,
        "--adapter",
        adapter,
        "--prompt",
        TASK,
      ],
      { env: { ...ENV, COMMONS_HOME: home }, stdio: ["pipe", "pipe", "inherit"] },
    );
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
    });
    const deadline = Date.now() + 60000;
    while (!/Live view: \S+, pairing code \w+/.test(out)) {
      if (Date.now() > deadline)
        throw new Error(`commons run never printed its live view line:\n${out}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const liveLine = out.match(/Live view: \S+, pairing code \w+/)[0];
    const { page, mark, finish } = await take(browser, "agentlive");
    try {
      await page.goto(`${SAMPLE}/agent`);
      const field = page.getByLabel("Live view line");
      await field.waitFor({ timeout: 120000 });
      await field.fill(liveLine);
      await page.getByRole("button", { name: "Connect" }).click();
      const asked = page.getByText("You asked").first();
      await asked.waitFor({ timeout: 60000 });
      // The built-in assistant's card is not part of this shot; the recording hides it.
      await page.evaluate(() => {
        for (const h of document.querySelectorAll("h2, h3")) {
          if (h.textContent?.trim() === "Built-in assistant") {
            const card = h.closest("section, div");
            if (card) card.style.visibility = "hidden";
          }
        }
      });
      // The conversation: what Bob asked and the agent's messages. Its end-of-run summary is not
      // part of this shot.
      const talk = page.locator("div[class*=_view_]").filter({ has: asked }).first();
      // The site's CSP allows no inline style sheet, so an observer hides the summary as it appears.
      await page.evaluate(() => {
        const hide = () => {
          for (const d of document.querySelectorAll("section[class*=_digest_]"))
            d.style.display = "none";
        };
        hide();
        new MutationObserver(hide).observe(document.body, { childList: true, subtree: true });
      });
      await focus(page, talk, { fill: 0.6, most: 2.0, ms: 1000, extra: 40 });
      mark("paired");
      await page.waitForTimeout(1500);
      writeFileSync(go, "go");
      await page
        .getByText(/So I won't build on it yet/)
        .first()
        .waitFor({ timeout: 30000 });
      // Frame the whole conversation once the agent's message is in.
      await focus(page, talk, { fill: 0.72, most: 2.0, ms: 700, extra: 40 });
      mark("checked");
      // The scripted agent keeps its turn open a few seconds after its last message, so the live
      // view stays on screen for the hold.
      await page.waitForTimeout(4000);
      mark("end");
    } finally {
      child.stdin.end();
      child.kill();
      await finish();
    }
  },

  // The judge's guide: the landing page, the sample, and copying it into a real project.
  async guide(browser) {
    const { page, mark, finish } = await take(browser, "guide");
    await page.goto(SITE);
    const sample = page.getByRole("link", { name: "Try the sample" }).first();
    await sample.waitFor({ timeout: 60000 });
    await page.waitForTimeout(1000);
    mark("landing");
    const start = page.getByRole("link", { name: "Start a project" }).first();
    await focus(page, [sample, start], { fill: 0.55, most: 2.4, ms: 1200, extra: 26 });
    mark("ctas");
    await page.waitForTimeout(2600);
    // The landing page opens the app in a new tab; the take keeps one tab.
    await page.evaluate(() => {
      for (const link of document.querySelectorAll("a[target]")) link.removeAttribute("target");
    });
    await glideClick(page, sample, 300);
    await unfocus(page, 0);
    const copy = page.getByRole("button", { name: "Copy into a real project" });
    await copy.waitFor({ timeout: 60000 });
    await page.waitForTimeout(300);
    mark("brief");
    await focus(page, copy, { fill: 0.4, most: 2.6, ms: 1100, extra: 12 });
    mark("copy");
    await page.waitForTimeout(3200);
    mark("end");
    await finish();
  },

  // Settings, Assistant: OpenAI picked, with its API key field shown and left empty (no key is
  // ever typed), then Ollama, which takes no key, and Test connection.
  async assistant(browser) {
    const { page, mark, finish } = await take(browser, "assistant");
    await page.goto(`${SAMPLE}/settings`);
    const select = page.getByLabel("Provider");
    await select.waitFor({ timeout: 60000 });
    // "No provider set" says the assistant is off; the shot is about turning it on. Ollama isn't
    // running on the recording machine, so its how-to-start notice is hidden too.
    await hideAlways(page, ["No provider set", "Ollama isn't answering"]);
    await select.selectOption({ label: "OpenAI" });
    const key = page.getByLabel("OpenAI API key");
    await key.waitFor({ timeout: 20000 });
    const model = page.getByLabel("Model", { exact: true });
    const sent = page.getByText(/^Sent only to/).first();
    await focus(
      page,
      [page.getByText("Provider", { exact: true }).last(), select, model, key, sent],
      {
        fill: 0.62,
        most: 2.2,
        ms: 1100,
        extra: 24,
      },
    );
    mark("openai");
    if ((await key.inputValue()) !== "") throw new Error("the API key field must stay empty");
    await page.waitForTimeout(3800);
    await act(page, () => select.selectOption({ label: "Ollama" }));
    mark("ollama");
    // Ollama stays on screen for its whole line.
    await page.waitForTimeout(3200);
    const save = page.getByRole("button", { name: "Save" }).last();
    await act(page, () => save.click());
    const test = page.getByRole("button", { name: "Test connection" });
    await test.waitFor({ timeout: 20000 });
    // Saving changes the cards above the buttons; the frame waits for the page to settle.
    await page.waitForTimeout(900);
    await focus(page, [save, test], { fill: 0.45, most: 2.4, ms: 1000, extra: 36 });
    mark("test");
    await page.waitForTimeout(2600);
    mark("end");
    await finish();
  },
};

mkdirSync(OUT, { recursive: true });
// The Agent tab's live view reaches `commons run` on 127.0.0.1. A person's browser asks to allow
// local network access; the recording's browser allows it ahead.
const browser = await chromium.launch({
  args: [
    "--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights",
  ],
});
try {
  for (const name of process.argv.slice(2).length > 0
    ? process.argv.slice(2)
    : Object.keys(SHOTS)) {
    console.log(`recording ${name}`);
    await SHOTS[name](browser);
  }
} finally {
  await browser.close();
}
