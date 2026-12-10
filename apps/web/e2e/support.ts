// Helpers shared by the L3 specs.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";

/** The sample project's id. */
export { SAMPLE_ID as SAMPLE } from "../src/shared/sample";

/**
 * The day the screenshots show: Dec 15 2026, 10 AM in California, inside the
 * judging window. The sample's history ends Dec 4, so this is what judges see:
 * no decisions this week, and every claim ended.
 */
export const JUDGING_DAY = new Date("2026-12-15T18:00:00Z");

/** Whether the embedding model is on the site, so search runs by meaning. */
export const HAS_MODEL = existsSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "../public/models/all-MiniLM-L6-v2/model_quantized.onnx",
  ),
);

/** The sources of a policy's `connect-src` directive, in order, or null when it has none. */
export function connectSources(policy: string | null | undefined): string[] | null {
  const directive = (policy ?? "")
    .split(";")
    .map((part) => part.trim().split(/\s+/))
    .find(([name]) => name === "connect-src");
  return directive === undefined ? null : directive.slice(1);
}

/** Opens a screen and waits until the worker has answered. */
export async function open(page: Page, hash: string): Promise<void> {
  await page.goto(`/app/${hash}`);
  await expect(page.getByRole("link", { name: "Commons" })).toBeVisible();
  await expect(page.locator("h1")).toBeVisible();
  await expect(page.locator("[data-loading]")).toHaveCount(0);
}

/** Records a decision on the Decisions tab and returns to the page it opens. */
export async function recordDecision(
  page: Page,
  options: { choice: string; reason: string; replaces?: string },
): Promise<void> {
  const form = page
    .getByRole("form", { name: "Record a decision" })
    .or(page.locator("form", { has: page.getByRole("heading", { name: "Record a decision" }) }));
  await form.getByLabel("Decision", { exact: true }).fill(options.choice);
  await form.getByLabel("Reason").fill(options.reason);
  if (options.replaces !== undefined) {
    await form.getByLabel("Replaces").selectOption({ label: options.replaces });
  }
  await form.getByRole("button", { name: "Record decision" }).click();
  await expect(page.getByRole("heading", { name: options.choice, level: 2 })).toBeVisible();
}

/**
 * Opens a card's item panel on the board. A phone shows one column at a
 * time, so it picks the card's column first.
 */
export async function openCard(page: Page, title: string, column: string): Promise<void> {
  const pick = page.getByRole("group", { name: "Column to show" });
  if (await pick.isVisible()) {
    await pick.getByRole("button", { name: new RegExp(`^${column} `) }).click();
  }
  await page.getByRole("link", { name: title }).click();
  await expect(page.getByRole("heading", { name: "What the memory knows" })).toBeVisible();
  // The panel slides in and fades up; a scan mid-animation reads faded text.
  await page.waitForFunction(() => document.getAnimations().length === 0);
}
