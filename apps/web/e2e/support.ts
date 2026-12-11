// Helpers shared by the L3 specs.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";

/** The sample project's id. */
export { SAMPLE_ID as SAMPLE } from "../src/shared/sample";

/**
 * The day the screenshots show: Dec 11 2026, 10 AM in California, the day
 * after the sample's launch on Dec 10. This is what judges see: the switch
 * to Stripe this week, and every claim ended.
 */
export const JUDGING_DAY = new Date("2026-12-11T18:00:00Z");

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

/** Opens the sample's flagged decision from the Brief's "To check" card (LLD-14). */
export async function openFlagged(page: Page): Promise<void> {
  await page
    .getByRole("region", { name: "To check: 1" })
    .getByRole("link", { name: /Use Stripe invoices, not our own PDFs/ })
    .click();
  await expect(page.getByRole("list", { name: "Why chain" })).toBeVisible();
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

/** A skill the shared setup specs share. */
export const SETUP_SKILL = [
  "---",
  "name: release-notes",
  "description: How we write release notes",
  "---",
  "",
  "# Release notes",
  "",
  "- Lead with what changed for the reader.",
  "- One line per change, in plain words.",
].join("\n");

/** Shares the skill above through the Share a skill dialog. */
export async function shareSkill(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Share a skill" }).click();
  const dialog = page.getByRole("dialog", { name: "Share a skill" });
  await expect(dialog.getByText("Share only skills you trust.")).toBeVisible();
  await dialog.getByLabel("SKILL.md").fill(SETUP_SKILL);
  await dialog.getByRole("button", { name: "Share skill" }).click();
  await expect(page.getByText("Shared release-notes.")).toBeVisible();
}

/**
 * Shares a stdio MCP server through the Share an MCP server dialog, saving
 * a picture of the filled dialog in `shots` when given.
 */
export async function shareServer(page: Page, shots?: string): Promise<void> {
  await page.getByRole("button", { name: "Share an MCP server" }).click();
  const dialog = page.getByRole("dialog", { name: "Share an MCP server" });
  await dialog.getByLabel("Name").fill("linear");
  await dialog.getByLabel("Description").fill("Our Linear workspace");
  await dialog.getByLabel("Command or URL").fill("npx -y @acme/linear-mcp");
  await dialog.getByLabel("Environment variables").fill("LINEAR_API_KEY");
  if (shots !== undefined) {
    await dialog.screenshot({ path: `${shots}/share-server-dialog.png` });
  }
  await dialog.getByRole("button", { name: "Share server" }).click();
  await expect(page.getByText("Shared linear.")).toBeVisible();
}
