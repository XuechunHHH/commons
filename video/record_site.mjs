// Records the live site for the video: real browser sessions on
// https://commons-memory.pages.dev, one take per shot, with Playwright.
//
//   node video/record_site.mjs [shot ...]     shots: answer board time merge (default: all)
//
// Each take writes video/media/site/<shot>.webm and <shot>.json, the times
// (in seconds from the start of the take) of the moments the edit cuts on.
// Nothing is staged: the sample is the site's own, and the merge shot makes a
// fresh project, an invite, and two browsers that sync through the live relay.
// A drawn cursor shows where each click lands, since headless video has none.

import { execFileSync, spawn } from "node:child_process";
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
const SAMPLE_URL = SAMPLE;

const OUT = join(HERE, "media", "site");
const QUESTION = "Why did we switch to Stripe invoices?";
// The December day the time slider goes back to, from video/narration.py's SLIDER_DAY.
const SLIDER_DAY = Number(
  execFileSync("python3", ["-c", "import narration; print(narration.SLIDER_DAY)"], {
    cwd: HERE,
    encoding: "utf8",
  }).trim(),
);
const SLIDER_LABEL = new RegExp(`Dec ${SLIDER_DAY},`);
// Issue #9's derived ID in the sample (video/facts.json: issue.id).
const ISSUE_9 = "1c5db6cdf1c93c45359b1a692598d66366dea3c8cdefe3c80a388eb6648019ea";

// A visible cursor and a soft ring on each click.
const CURSOR = `
  addEventListener("DOMContentLoaded", () => {
    const c = document.createElement("div");
    c.id = "rec-cursor";
    c.style.cssText = "position:fixed;left:-40px;top:-40px;width:22px;height:22px;border-radius:50%;" +
      "background:rgba(29,28,26,.18);border:2px solid #1d1c1a;z-index:2147483647;pointer-events:none;" +
      "transform:translate(-50%,-50%);transition:width .15s,height .15s";
    document.body.append(c);
    addEventListener("mousemove", (e) => { c.style.left = e.clientX + "px"; c.style.top = e.clientY + "px"; }, true);
    addEventListener("mousedown", () => { c.style.width = "34px"; c.style.height = "34px"; }, true);
    addEventListener("mouseup", () => { c.style.width = "22px"; c.style.height = "22px"; }, true);
  });
`;

/**
 * One take: a browser context that records video, and the markers the edit uses.
 * @param {any} browser
 * @param {string} name
 * @param {{ width: number, height: number, scale?: number }} size  the layout size, and the zoom to the video size
 */
async function take(browser, name, size) {
  const dir = join(OUT, `.${name}`);
  rmSync(dir, { recursive: true, force: true });
  // Playwright records CSS pixels, so the window is the video size and the page is zoomed in,
  // which lays it out as a smaller window would, at full sharpness.
  const zoom = size.scale ?? 1;
  const width = Math.round(size.width * zoom);
  const height = Math.round(size.height * zoom);
  const ctx = await browser.newContext({
    viewport: { width, height },
    recordVideo: { dir, size: { width, height } },
  });
  await ctx.addInitScript(`document.documentElement.style.zoom = "${zoom}";`);
  await ctx.addInitScript(CURSOR);
  const page = await ctx.newPage();
  const t0 = Date.now();
  /** @type {Record<string, number | string>} */
  const marks = {};
  /** @param {string} key @param {string} [value] a text to keep instead of the time */
  const mark = (key, value) => {
    marks[key] = value ?? (Date.now() - t0) / 1000;
    console.log(`  ${name}: ${key} ${value ?? `at ${marks[key].toFixed(2)} s`}`);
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

/** Moves the drawn cursor to an element in small steps, then clicks it. */
async function glideClick(page, locator, pause = 250) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 25 });
  await page.waitForTimeout(pause);
  await locator.click();
}

/** Scrolls smoothly so an element's top sits `offset` pixels below the top of the window. */
async function scrollTo(page, locator, offset = 90, ms = 900) {
  const box = await locator.boundingBox();
  await page.evaluate(([dy]) => window.scrollBy({ top: dy, behavior: "smooth" }), [box.y - offset]);
  await page.waitForTimeout(ms);
}

async function waitForAnswer(page) {
  await page.waitForTimeout(800);
  await page.waitForFunction(
    () =>
      !document.querySelector("[class*=skeleton], [class*=Skeleton]") &&
      !document.body.innerText.includes("Searching the project"),
    null,
    { timeout: 600000 },
  );
}

const SHOTS = {
  // The cold open and the demo's first beat: the sample answers why, with its chain.
  async landing(browser) {
    const { page, mark, finish } = await take(browser, "landing", {
      width: 1200,
      height: 675,
      scale: 1.6,
    });
    await page.goto(SITE);
    await page.getByRole("link", { name: "Try the sample" }).first().waitFor();
    await page.waitForTimeout(1500);
    mark("landing");
    await page.waitForTimeout(4000);
    await page.mouse.move(380, 520, { steps: 30 });
    await page.waitForTimeout(3500);
    mark("end");
    await finish();
  },

  async answer(browser) {
    const { page, mark, finish } = await take(browser, "answer", {
      width: 1200,
      height: 675,
      scale: 1.6,
    });
    await page.goto(SAMPLE);
    await page.getByRole("heading", { name: "Billing rewrite" }).waitFor({ timeout: 120000 });
    await page.waitForTimeout(2500);
    mark("ready");
    const box = page.getByRole("textbox").first();
    await page.waitForTimeout(800);
    await glideClick(page, box);
    await box.pressSequentially(QUESTION, { delay: 45 });
    await page.waitForTimeout(300);
    mark("asked");
    await glideClick(page, page.getByRole("button", { name: "Ask", exact: true }), 150);
    await waitForAnswer(page);
    mark("answer");
    await page.waitForTimeout(1500);
    await scrollTo(page, page.getByText("Ask the project").first(), 40, 1200);
    mark("chain");
    await page.waitForTimeout(3500);
    await page.mouse.wheel(0, 380);
    await page.waitForTimeout(1200);
    mark("replaced");
    await page.waitForTimeout(2500);
    // The other two questions of the before-and-after, each held on its first answer.
    for (const [key, q] of [
      ["refund", "What blocks the refund flow?"],
      ["cents", "Who decided to store money as integer cents?"],
    ]) {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
      await page.waitForTimeout(900);
      await box.fill("");
      await glideClick(page, box, 100);
      await box.pressSequentially(q, { delay: 35 });
      await page.getByRole("button", { name: "Ask", exact: true }).click();
      await waitForAnswer(page);
      await scrollTo(page, page.getByText("Ask the project").first(), 40, 900);
      mark(key);
      await page.waitForTimeout(3500);
    }
    mark("end");
    await finish();
  },

  // The board across Commons, GitHub, and Notion; issue #9; its decision and what it rests on.
  async board(browser) {
    const { page, mark, finish } = await take(browser, "board", {
      width: 1200,
      height: 675,
      scale: 1.6,
    });
    await page.goto(`${SAMPLE}/board`);
    await page.getByText("cards, from").first().waitFor({ timeout: 120000 });
    await page.waitForTimeout(1000);
    mark("board");
    await page.waitForTimeout(1200);
    await scrollTo(page, page.getByText("cards, from").first(), 70, 1200);
    mark("cards");
    await page.waitForTimeout(2500);
    const card = page.locator(`a[href*="item=${ISSUE_9}"]`).first();
    await glideClick(page, card, 400);
    await page.getByText("What the memory knows").waitFor();
    mark("item");
    await page.waitForTimeout(3500);
    await glideClick(
      page,
      page.getByRole("link", { name: "Use Stripe invoices, not our own PDFs" }).first(),
      400,
    );
    await page.getByRole("heading", { name: "Based on" }).waitFor();
    await page.waitForTimeout(600);
    mark("decision");
    await page.waitForTimeout(2500);
    await scrollTo(
      page,
      page.getByRole("heading", { name: "Use Stripe invoices, not our own PDFs" }).first(),
      60,
      1200,
    );
    mark("based-on");
    await page.waitForTimeout(3500);
    mark("end");
    await finish();
  },

  // The Updates tab: a proposal that Commons made when a task was done, and a person approving it.
  async updates(browser) {
    const { page, mark, finish } = await take(browser, "updates", {
      width: 1200,
      height: 675,
      scale: 1.6,
    });
    await page.goto(`${SAMPLE}/updates`);
    await page.getByRole("heading", { name: "Waiting for you" }).waitFor({ timeout: 120000 });
    await page.waitForTimeout(1200);
    await scrollTo(page, page.getByRole("heading", { name: "Waiting for you" }), 40, 900);
    mark("updates");
    await page.waitForTimeout(2200);
    // The GitHub proposal: close issue #15. With no write token, the site says it needs one.
    const card = page
      .locator("article, li, section, div")
      .filter({ hasText: "Alert when a webhook event fails 6 times" })
      .filter({ has: page.getByRole("button", { name: "Approve" }) })
      .last();
    await scrollTo(page, card, 120, 900);
    await glideClick(page, card.getByRole("button", { name: "Approve" }), 500);
    await page
      .getByText(/write token/i)
      .first()
      .waitFor({ timeout: 20000 });
    await page.waitForTimeout(600);
    mark("approved");
    await page.waitForTimeout(2500);
    mark("end");
    await finish();
  },

  // The integrity beat: the Brief's To check card, the flagged decision, and a person deciding again.
  async integrity(browser) {
    const { page, mark, finish } = await take(browser, "integrity", {
      width: 1200,
      height: 675,
      scale: 1.6,
    });
    await page.goto(SAMPLE);
    const toCheck = page.getByRole("heading", { name: /To check/ });
    await toCheck.waitFor({ timeout: 120000 });
    await page.waitForTimeout(800);
    await scrollTo(page, toCheck, 30, 600);
    mark("brief");
    // Long enough for the narration to say what Ana sees before she opens it.
    await page.waitForTimeout(6800);
    const row = page
      .locator("a")
      .filter({ hasText: "Use Stripe invoices, not our own PDFs" })
      .first();
    await glideClick(page, row, 400);
    await page.getByRole("heading", { name: "The source now" }).waitFor();
    await page.waitForTimeout(500);
    mark("flagged");
    await scrollTo(page, page.getByRole("heading", { name: /which changed on/ }), 60, 900);
    mark("used-now");
    await page.waitForTimeout(3200);
    await scrollTo(page, page.getByRole("heading", { name: "Why", exact: true }), 40, 900);
    mark("why");
    await page.waitForTimeout(3000);
    await scrollTo(page, page.getByRole("heading", { name: /which changed on/ }), 60, 700);
    await glideClick(page, page.getByRole("button", { name: "Make a new decision" }), 400);
    const choice = page.getByRole("textbox", { name: "Decision" });
    await choice.waitFor();
    mark("decide");
    await choice.pressSequentially("Use Stripe invoices, with the VAT number on each PDF", {
      delay: 30,
    });
    const reason = page.getByRole("textbox", { name: "Reason" });
    await glideClick(page, reason, 100);
    await reason.pressSequentially(
      "Finance changed #9 on Dec 10: the PDF must show the VAT number.",
      { delay: 20 },
    );
    await glideClick(page, page.getByRole("button", { name: "Record decision" }), 300);
    await page.waitForTimeout(1500);
    mark("decided");
    // Back on the Brief, the card's clean line replaces the flag.
    await page.getByRole("link", { name: "Brief", exact: true }).first().click();
    const clean = page.getByText(/decisions hold/).first();
    await clean.waitFor({ timeout: 30000 });
    await scrollTo(page, clean, 160, 600);
    mark("clean");
    await page.waitForTimeout(3000);
    mark("end");
    await finish();
  },

  // Settings, Sources: where GitHub and Notion connect.
  async sources(browser) {
    const { page, mark, finish } = await take(browser, "sources", {
      width: 1200,
      height: 675,
      scale: 1.6,
    });
    await page.goto(`${SAMPLE}/settings`);
    const heading = page.getByRole("heading", { name: "Sources", exact: true });
    await heading.waitFor({ timeout: 120000 });
    await scrollTo(page, heading, 30, 800);
    mark("sources");
    await page.waitForTimeout(3000);
    mark("end");
    await finish();
  },

  // Bob's agent in the web app: a real `commons run` of the scripted agent on the sample, paired to
  // the Agent tab's live view, calling `check` before it builds.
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
      {
        env: { ...ENV, COMMONS_HOME: home, SCRIPTED_AGENT_GO: go },
        stdio: ["pipe", "pipe", "inherit"],
      },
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
    const { page, mark, finish } = await take(browser, "agentlive", {
      width: 1200,
      height: 675,
      scale: 1.6,
    });
    try {
      await page.goto(`${SAMPLE_URL}/agent`);
      const field = page.getByLabel("Live view line");
      await field.waitFor({ timeout: 120000 });
      await field.fill(liveLine);
      await page.getByRole("button", { name: "Connect" }).click();
      await page
        .getByText(/Build the invoice PDF/)
        .first()
        .waitFor({ timeout: 60000 })
        .catch(() => undefined);
      await page.waitForTimeout(2500);
      await page.screenshot({ path: join(OUT, "agentlive-paired.png") });
      mark("paired");
      await page.waitForTimeout(1200);
      writeFileSync(go, "go");
      await page
        .getByText(/to check|Commons says/i)
        .first()
        .waitFor({ timeout: 30000 })
        .catch(async (error) => {
          await page.screenshot({ path: join(OUT, "agentlive-failed.png"), fullPage: true });
          throw error;
        });
      await page.waitForTimeout(800);
      mark("checked");
      await page.screenshot({ path: join(OUT, "agentlive-checked.png") });
      await page.waitForTimeout(3500);
      const why = page.getByRole("link", { name: /See why/ }).first();
      if ((await why.count()) > 0) {
        await glideClick(page, why, 400);
        await page.waitForTimeout(2500);
        mark("why");
      }
      await page.waitForTimeout(1500);
      mark("end");
    } finally {
      child.stdin.end();
      child.kill();
      await finish();
    }
  },

  // The landing page's "Works with" list, for the montage.
  async workswith(browser) {
    const { page, mark, finish } = await take(browser, "workswith", {
      width: 1200,
      height: 675,
      scale: 1.6,
    });
    await page.goto(SITE);
    const heading = page.getByRole("heading", { name: "Works with" });
    await heading.waitFor({ timeout: 60000 });
    await scrollTo(page, heading, 120, 800);
    mark("workswith");
    await page.waitForTimeout(3000);
    mark("end");
    await finish();
  },

  // Settings, Shared setup: the skills and MCP servers every agent in the project gets.
  async shared(browser) {
    const { page, mark, finish } = await take(browser, "shared", {
      width: 1200,
      height: 675,
      scale: 1.6,
    });
    await page.goto(`${SAMPLE}/settings`);
    const heading = page.getByRole("heading", { name: "Shared setup" });
    await heading.waitFor({ timeout: 60000 });
    await scrollTo(page, heading, 40, 800);
    mark("shared");
    await page.waitForTimeout(3000);
    mark("end");
    await finish();
  },

  // The time slider, from the last hour back to SLIDER_DAY.
  async time(browser) {
    const { page, mark, finish } = await take(browser, "time", {
      width: 1200,
      height: 675,
      scale: 1.6,
    });
    await page.goto(`${SAMPLE}/time`);
    const slider = page.getByRole("slider").first();
    await slider.waitFor({ timeout: 120000 });
    await slider.focus();
    await page.keyboard.press("End");
    await page.waitForTimeout(800);
    await scrollTo(page, page.getByRole("heading", { name: "Time slider" }), 60, 800);
    mark("time");
    await page.waitForTimeout(1500);
    const box = await slider.boundingBox();
    await page.mouse.move(box.x + box.width - 10, box.y + box.height / 2, { steps: 20 });
    await page.waitForTimeout(300);
    // The slider says the hour it shows in aria-valuetext, such as "Thu, Dec 3, 2 PM".
    const asOf = async () => (await slider.getAttribute("aria-valuetext")) ?? "";
    // Drag the handle back one step at a time, as a person would, until the view is SLIDER_DAY.
    for (let i = 0; i < 400 && !SLIDER_LABEL.test(await asOf()); i++) {
      await slider.evaluate((el) => {
        const input = /** @type {HTMLInputElement} */ (el);
        const step = Number(input.step) || 1;
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        set.call(input, String(Number(input.value) - step));
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const b = await slider.boundingBox();
      const value = await slider.evaluate((el) => {
        const input = /** @type {HTMLInputElement} */ (el);
        return (Number(input.value) - Number(input.min)) / (Number(input.max) - Number(input.min));
      });
      await page.mouse.move(b.x + b.width * value, b.y + b.height / 2);
      await page.waitForTimeout(70);
    }
    if (!SLIDER_LABEL.test(await asOf()))
      throw new Error(`the time slider never reached Dec ${SLIDER_DAY}`);
    mark("label", await asOf());
    mark("dec3");
    await page.waitForTimeout(1500);
    await scrollTo(page, page.locator("text=/As of /").first(), 120, 1200);
    mark("as-of");
    await page.waitForTimeout(3500);
    mark("end");
    await finish();
  },

  // Two browsers on a fresh project: both pause sync, each records a decision, then both merge.
  async merge(browser) {
    const size = { width: 680, height: 765, scale: 1.4118 };
    const a = await take(browser, "merge-a", size);
    const b = await take(browser, "merge-b", size);
    const A = a.page;
    const B = b.page;
    await A.goto(`${APP}#/new`);
    await A.getByLabel("Name", { exact: true }).fill("Launch plan");
    await A.getByLabel("Goal", { exact: true }).fill("Ship the beta on Friday");
    await A.getByRole("button", { name: "Create project" }).click();
    // The new project opens by itself, or is listed with a link to it.
    await A.waitForTimeout(4000);
    let project;
    if (/#\/p\/(?!sample)/.test(A.url())) {
      project = A.url().replace(/(#\/p\/[^/?]+).*/, "$1");
    } else {
      const href = await A.locator("a:has-text('Launch plan')").first().getAttribute("href");
      project = `${APP}${href}`;
    }
    await A.goto(`${project}/settings`);
    await A.getByLabel("Your name").fill("Ana");
    await A.getByRole("button", { name: "Save" }).first().click();
    await A.getByRole("button", { name: "Make an invite link" }).click();
    const link = await A.getByLabel("Invite link").inputValue();
    await B.goto(link);
    await B.getByRole("button", { name: "Join the project" }).click();
    await B.waitForURL(/#\/p\//, { timeout: 120000 });
    await B.goto(`${project}/settings`);
    await B.getByLabel("Your name").fill("Bob");
    await B.getByRole("button", { name: "Save" }).first().click();
    await A.waitForTimeout(3000);
    // The take starts here: both browsers on Settings, in sync.
    a.mark("start");
    b.mark("start");
    await A.waitForTimeout(1500);
    await Promise.all([
      glideClick(A, A.getByLabel("Pause sync on this device")),
      glideClick(B, B.getByLabel("Pause sync on this device")),
    ]);
    // Both devices must really be paused, or the take shows nothing.
    for (const page of [A, B]) {
      const box = page.getByLabel("Pause sync on this device");
      if (!(await box.isChecked())) await box.check();
      await page
        .getByText(/Sync paused/)
        .first()
        .waitFor({ timeout: 20000 });
    }
    await A.waitForTimeout(1200);
    a.mark("paused");
    b.mark("paused");
    await Promise.all([A.goto(`${project}/decisions`), B.goto(`${project}/decisions`)]);
    await A.waitForTimeout(1500);
    const write = async (page, choice, reason) => {
      const decision = page.getByRole("textbox", { name: "Decision" });
      await glideClick(page, decision);
      await decision.pressSequentially(choice, { delay: 40 });
      const why = page.getByRole("textbox", { name: "Reason" });
      await glideClick(page, why, 100);
      await why.pressSequentially(reason, { delay: 25 });
      await glideClick(page, page.getByRole("button", { name: "Record decision" }));
    };
    await Promise.all([
      write(A, "Launch on Friday", "The pricing page is ready, and support is staffed."),
      write(B, "Keep the free plan", "Most beta users said they would leave without it."),
    ]);
    await A.waitForTimeout(2500);
    a.mark("offline-writes");
    b.mark("offline-writes");
    // Offline means offline: neither browser has the other's decision yet.
    if (
      (await B.getByText("Launch on Friday").count()) > 0 ||
      (await A.getByText("Keep the free plan").count()) > 0
    ) {
      throw new Error("a decision crossed while both devices were paused");
    }
    await Promise.all([A.goto(`${project}/settings`), B.goto(`${project}/settings`)]);
    await A.waitForTimeout(1000);
    await Promise.all([
      glideClick(A, A.getByLabel("Pause sync on this device")),
      glideClick(B, B.getByLabel("Pause sync on this device")),
    ]);
    for (const page of [A, B]) {
      const box = page.getByLabel("Pause sync on this device");
      if (await box.isChecked()) await box.uncheck();
    }
    a.mark("resumed");
    b.mark("resumed");
    await A.waitForTimeout(3000);
    await Promise.all([A.goto(`${project}/decisions`), B.goto(`${project}/decisions`)]);
    await Promise.all([
      A.getByText("Keep the free plan").first().waitFor({ timeout: 60000 }),
      B.getByText("Launch on Friday").first().waitFor({ timeout: 60000 }),
    ]);
    a.mark("merged");
    b.mark("merged");
    await A.waitForTimeout(4000);
    a.mark("end");
    b.mark("end");
    await Promise.all([a.finish(), b.finish()]);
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
