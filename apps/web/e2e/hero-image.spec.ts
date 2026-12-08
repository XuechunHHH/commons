// Writes the landing page's product image, public/why-chain.png: the sample's
// brief, asked "Why did we switch to Stripe invoices?", from the built app.
// Runs only with HERO_IMAGE=1, through `npm run hero-image -w apps/web`, so
// the committed image always comes from the real screen.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { HERO_IMAGE } from "../src/landing/config";
import { open, SAMPLE } from "./support";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "public", HERO_IMAGE.slice(1));

/** The image's size in CSS pixels. It is written at twice this, which the landing page's img declares. */
const HERO_IMAGE_SIZE = { width: 640, height: 880 } as const;

/** Inside the judging window, as screenshots.spec.ts shows it. */
const JUDGING_DAY = new Date("2026-12-15T18:00:00Z");

test.skip(process.env.HERO_IMAGE !== "1", "set HERO_IMAGE=1 to write the landing page's image");

test("the sample's why chain, for the landing page", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1400 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await page.clock.setFixedTime(JUDGING_DAY);
  await open(page, `#/p/${SAMPLE}`);
  await page.getByRole("button", { name: "Why did we switch to Stripe invoices?" }).click();
  const chain = page.getByRole("list", { name: "Decision chain" });
  await expect(chain).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
  // The "Ask the project" card, from its top, trimmed to a fixed height.
  const card = page.getByRole("region", { name: "Ask the project" });
  const box = await card.boundingBox();
  expect(box).not.toBeNull();
  const x = Math.round(box?.x ?? 0);
  const y = Math.round(box?.y ?? 0);
  await page.screenshot({
    path: OUT,
    animations: "disabled",
    clip: {
      x: x + Math.round(((box?.width ?? 0) - HERO_IMAGE_SIZE.width) / 2),
      y,
      ...HERO_IMAGE_SIZE,
    },
  });
  await context.close();
});
