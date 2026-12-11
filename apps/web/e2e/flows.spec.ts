// L3: the LLD-07 flows that exist in this build, in Chromium against the
// production build. Sync between two browsers needs the relay (LLD-04), so
// it is not here; the invite and join screens are checked for their
// "not available" state instead.

import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { RELAY_PORT } from "../playwright.config";
import { DEFAULT_RELAY_URL } from "../src/shared/relay";
import { HAS_MODEL, open, recordDecision, SAMPLE } from "./support";

test("the sample project answers why we switched to Stripe, with sources", async ({ page }) => {
  await open(page, `#/p/${SAMPLE}`);
  await page
    .getByRole("textbox", { name: "Ask the project" })
    .fill("Why did we switch to Stripe invoices?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  const chain = page.getByRole("list", { name: "Decision chain" });
  await expect(
    chain.getByRole("link", { name: "Use Stripe invoices, not our own PDFs" }),
  ).toBeVisible();
  await expect(
    chain.getByRole("link", { name: "Render invoice PDFs ourselves with headless Chromium" }),
  ).toBeVisible();
  await expect(
    chain.getByRole("link", { name: "Email invoices as HTML, with no PDF" }),
  ).toBeVisible();
  await expect(
    chain.getByRole("link", { name: "docs.stripe.com/invoicing" }).first(),
  ).toBeVisible();
  if (HAS_MODEL) {
    await expect(page.getByText(/Found by meaning with an embedding model/)).toBeVisible();
  }
});

test("create a project, record a decision that replaces another, and ask why", async ({ page }) => {
  await open(page, "#/");
  await page.getByRole("button", { name: "New project" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  await dialog.getByLabel("Name").fill("Launch site");
  await dialog.getByLabel("Goal").fill("Put the product on the web.");
  await dialog.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { name: "Launch site", level: 1 })).toBeVisible();

  await page
    .getByRole("navigation", { name: "Project" })
    .getByRole("link", { name: "Decisions" })
    .click();
  await recordDecision(page, { choice: "Host on our own server", reason: "We already run one." });
  await page
    .getByRole("navigation", { name: "Project" })
    .getByRole("link", { name: "Decisions" })
    .click();
  await recordDecision(page, {
    choice: "Host as a static site",
    reason: "Nothing runs on a server, so a static host is enough and costs nothing.",
    replaces: "Host on our own server",
  });
  await expect(page.getByRole("heading", { name: "Replaces" })).toBeVisible();
  await expect(
    page.getByRole("complementary").getByRole("link", { name: "Host on our own server" }),
  ).toBeVisible();

  await page
    .getByRole("navigation", { name: "Project" })
    .getByRole("link", { name: "Brief" })
    .click();
  await page.getByRole("textbox", { name: "Ask the project" }).fill("Why a static site?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  const chain = page.getByRole("list", { name: "Decision chain" });
  await expect(chain.getByRole("link", { name: "Host as a static site" })).toBeVisible();
  await expect(chain.getByRole("link", { name: "Host on our own server" })).toBeVisible();
});

test("the time slider shows what the team knew on Dec 8, and the difference to Dec 9", async ({
  page,
}) => {
  await open(page, `#/p/${SAMPLE}/time`);
  const slider = page.getByLabel("Show the project at");
  // The end of the hour 22:00 UTC on Dec 8, before the switch to Stripe on Dec 9.
  await slider.fill(String(Date.UTC(2026, 11, 8, 23) - 1));
  const then = page
    .getByRole("region", { name: /As of/ })
    .or(page.locator("section", { has: page.getByRole("heading", { name: "Decisions then" }) }));
  await expect(page.getByRole("heading", { name: /As of Tue, Dec 8/ })).toBeVisible();
  await expect(
    then.getByRole("link", { name: "Render invoice PDFs ourselves with headless Chromium" }),
  ).toBeVisible();
  await expect(
    then.getByRole("link", { name: "Use Stripe invoices, not our own PDFs" }),
  ).toHaveCount(0);

  await page.getByLabel("Compare with another hour").check();
  await expect(
    page
      .getByRole("list", { name: "Differences" })
      .getByRole("link", { name: "Use Stripe invoices, not our own PDFs" }),
  ).toBeVisible();
});

test("a new project exports a sealed .commons file that only a member's browser opens", async ({
  page,
  browser,
}) => {
  await open(page, "#/");
  await page.getByRole("button", { name: "New project" }).first().click();
  await page.getByRole("dialog").getByLabel("Name").fill("Shared plan");
  await page.getByRole("dialog").getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { name: "Shared plan", level: 1 })).toBeVisible();
  await page
    .getByRole("navigation", { name: "Project" })
    .getByRole("link", { name: "Decisions" })
    .click();
  await recordDecision(page, {
    choice: "Ship on Fridays",
    reason: "The team reviews on Thursdays.",
  });
  await page
    .getByRole("navigation", { name: "Project" })
    .getByRole("link", { name: "Settings" })
    .click();

  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export this project" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("shared-plan.commons");
  const file = await download.path();
  // Sealed: the decision's text is nowhere in the file.
  expect(readFileSync(file, "utf8")).not.toContain("Ship on Fridays");

  // Another browser, which isn't a member, can't open it.
  const other = await browser.newContext();
  const second = await other.newPage();
  await open(second, "#/");
  await second.getByTestId("import-file").first().setInputFiles(file);
  await expect(second.getByText(/Join the project with its invite link first/)).toBeVisible();
  await other.close();

  // Its own browser merges it, adding nothing it already has, and opens the project.
  await page.getByTestId("import-file").first().setInputFiles(file);
  await expect(page.getByRole("heading", { name: "Shared plan", level: 1 })).toBeVisible();
  await page
    .getByRole("navigation", { name: "Project" })
    .getByRole("link", { name: "Decisions" })
    .click();
  await expect(page.getByRole("link", { name: "Ship on Fridays" })).toHaveCount(1);
});

test("projects survive a reload, because the worker keeps them in OPFS", async ({ page }) => {
  await open(page, "#/");
  await page.getByRole("button", { name: "New project" }).first().click();
  await page.getByRole("dialog").getByLabel("Name").fill("Kept after reload");
  await page.getByRole("dialog").getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { name: "Kept after reload", level: 1 })).toBeVisible();
  await page
    .getByRole("navigation", { name: "Project" })
    .getByRole("link", { name: "Work" })
    .click();
  await page.getByRole("button", { name: "New work item" }).first().click();
  await page.getByRole("dialog").getByLabel("Title").fill("First work item");
  await page.getByRole("dialog").getByRole("button", { name: "Open work item" }).click();
  await expect(page.getByRole("heading", { name: "First work item" })).toBeVisible();

  await page.reload();
  await expect(page.getByRole("heading", { name: "First work item" })).toBeVisible();
  await open(page, "#/");
  await expect(page.getByRole("link", { name: /Kept after reload/ })).toBeVisible();
});

test("a second tab uses the first tab's worker, and sees its changes", async ({
  page,
  context,
}) => {
  await open(page, `#/p/${SAMPLE}/work`);
  const second = await context.newPage();
  await open(second, `#/p/${SAMPLE}/work`);
  await expect(second.getByRole("heading", { name: "Launch invoices" })).toBeVisible();

  const add = second.getByLabel("New task").first();
  await add.fill("Written in the second tab");
  await add.press("Enter");
  await expect(page.getByText("Written in the second tab", { exact: true })).toBeVisible();

  // Closing the owning tab hands the worker to the other tab, which keeps
  // working without a reload: it starts its own worker and writes through it.
  await page.close();
  const next = second.getByLabel("New task").first();
  await next.fill("Written after the handover");
  await next.press("Enter");
  await expect(second.getByText("Written after the handover", { exact: true })).toBeVisible();
});

test("a task can be claimed, blocked with a reason, and shows on the home page", async ({
  page,
}) => {
  await open(page, `#/p/${SAMPLE}/work`);
  await page.getByRole("button", { name: "Claim Webhook retries for 2 hours" }).click();
  // A new device is named Commons-user-NNNN until the person renames it (#71).
  await expect(page.getByText(/Claimed by Commons-user-\d{4}('s| until)/)).toBeVisible();
  await page.getByLabel("Status of Webhook retries").selectOption("blocked");
  await page
    .getByRole("dialog")
    .getByLabel("Reason")
    .fill("Waiting for the payment provider's sandbox.");
  await page.getByRole("dialog").getByRole("button", { name: "Mark blocked" }).click();
  await open(page, "#/");
  await expect(page.getByText("Waiting for the payment provider's sandbox.")).toBeVisible();
});

test("the sample can't be shared, and a broken invite link says so", async ({ page }) => {
  await open(page, `#/p/${SAMPLE}/settings`);
  await expect(
    page.getByText(/This is the sample project. It stays in this browser/),
  ).toBeVisible();
  await page.goto("/#join=not-a-project.not-a-secret");
  // The secret left the address bar before anything ran.
  expect(new URL(page.url()).hash).toBe("#join");
  await page.getByRole("button", { name: "Join the project" }).click();
  await expect(page.getByText("That isn't a Commons invite link.")).toBeVisible();
});

test("the recorded agent session runs to its share digest, with a permission card", async ({
  page,
}) => {
  await open(page, `#/p/${SAMPLE}/agent`);
  await expect(page.getByRole("heading", { name: "An agent in your terminal" })).toBeVisible();
  await page.getByRole("button", { name: "Play a recorded example" }).click();
  await page.getByRole("button", { name: "Allow once" }).click();
  await expect(
    page.getByText(/I learned 3 things, made 1 decision, finished 1 task/),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Share with the project" })).toBeDisabled();
});

test("the page reaches only this computer, and the worker's own policy adds the relay", async ({
  page,
}) => {
  const response = await page.goto("/app/");
  const policy = response?.headers()["content-security-policy"] ?? "";
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).toContain("connect-src 'self' ws://127.0.0.1:*;");
  expect(policy).not.toContain(DEFAULT_RELAY_URL);
  await open(page, "#/");
  const worker = page.workers()[0];
  expect(worker).toBeDefined();
  // The L3 build syncs through the local relay, so the worker's policy names it.
  const script = await page.request.get(worker?.url() ?? "");
  expect(script.headers()["content-security-policy"] ?? "").toContain(
    `connect-src 'self' ws://127.0.0.1:${RELAY_PORT} ws://127.0.0.1:*`,
  );
  // no-cors: without a CSP this resolves to an opaque response, so only the
  // policy can make it fail. A CORS fetch would fail even with no policy.
  const outcome = await worker?.evaluate(() =>
    fetch("https://example.com/", { mode: "no-cors" }).then(
      () => "fetched",
      () => "blocked",
    ),
  );
  expect(outcome).toBe("blocked");
});

test("every bundled component's license ships with the site", async ({ page }) => {
  await page.goto("/licenses/index.html");
  for (const name of [
    "react",
    "zod",
    "@relate/relate-wasm",
    "onnxruntime-web",
    "@fontsource-variable/newsreader",
  ]) {
    await expect(page.getByRole("cell", { name, exact: true })).toBeVisible();
  }
  const text = await (await page.request.get("/licenses/relate-relate-wasm.txt")).text();
  expect(text).toContain("Apache License");
});
