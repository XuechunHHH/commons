// L3: axe-core on every screen and the states that matter, at desktop and
// phone widths, with no serious or critical violation allowed (LLD-07
// section 3). Each screen is scanned after its data has loaded. axe-core is
// MPL-2.0, a dev-only tool the owner approved.

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { open, openCard, openFlagged, SAMPLE, shareServer, shareSkill } from "./support";

/** The rule sets the scan runs: WCAG 2.0 to 2.2 A and AA, and axe's best practices. */
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];

/** The impacts that fail the scan. */
const FAILING_IMPACTS = new Set(["serious", "critical"]);

type Scan = { name: string; hash: string; prepare?: (page: Page) => Promise<void> };

const SCANS: Scan[] = [
  { name: "home", hash: "#/" },
  {
    name: "brief with an answer",
    hash: `#/p/${SAMPLE}`,
    prepare: async (page) => {
      await page.getByRole("button", { name: "Why did we switch to Stripe invoices?" }).click();
      await expect(page.getByRole("list", { name: "Decision chain" })).toBeVisible();
    },
  },
  {
    name: "brief, one decision to check",
    hash: `#/p/${SAMPLE}`,
    prepare: async (page) => {
      await expect(page.getByRole("region", { name: "To check: 1" })).toBeVisible();
    },
  },
  {
    name: "a flagged decision",
    hash: `#/p/${SAMPLE}`,
    prepare: openFlagged,
  },
  {
    name: "a flagged decision, the decide flow open",
    hash: `#/p/${SAMPLE}`,
    prepare: async (page) => {
      await openFlagged(page);
      await page.getByRole("button", { name: "Make a new decision" }).click();
      await expect(page.getByLabel("Replaces")).toBeVisible();
    },
  },
  {
    name: "a flagged decision, Still holds open",
    hash: `#/p/${SAMPLE}`,
    prepare: async (page) => {
      await openFlagged(page);
      await page.getByRole("button", { name: "Still holds" }).click();
      await expect(page.getByLabel("Why it still holds")).toBeVisible();
    },
  },
  { name: "work", hash: `#/p/${SAMPLE}/work` },
  { name: "board", hash: `#/p/${SAMPLE}/board` },
  {
    name: "board, a card's menu open",
    hash: `#/p/${SAMPLE}/board`,
    prepare: async (page) => {
      await page.getByRole("button", { name: "Actions for Webhook retries" }).click();
      await expect(page.getByRole("button", { name: /^Move to / }).first()).toBeVisible();
    },
  },
  {
    name: "item panel",
    hash: `#/p/${SAMPLE}/board`,
    prepare: async (page) => {
      await openCard(page, "Finance needs a PDF attached to each invoice", "Done");
    },
  },
  {
    name: "item panel, a task linked to an issue",
    hash: `#/p/${SAMPLE}/board`,
    prepare: async (page) => {
      await openCard(page, "Alert when a webhook event fails 6 times", "Done");
      await expect(page.getByRole("link", { name: /^Change it on GitHub/ })).toBeVisible();
    },
  },
  { name: "milestones", hash: `#/p/${SAMPLE}/milestones` },
  { name: "updates", hash: `#/p/${SAMPLE}/updates` },
  {
    name: "updates, one approved without a write token",
    hash: `#/p/${SAMPLE}/updates`,
    prepare: async (page) => {
      await page
        .getByRole("article", { name: /Alert when a webhook event fails 6 times/ })
        .getByRole("button", { name: "Approve" })
        .click();
      await expect(page.getByText("Needs a write token.")).toBeVisible();
    },
  },
  { name: "decisions", hash: `#/p/${SAMPLE}/decisions` },
  {
    name: "one decision",
    hash: `#/p/${SAMPLE}/decisions`,
    prepare: async (page) => {
      await page
        .getByRole("link", { name: "Use Stripe invoices, not our own PDFs" })
        .first()
        .click();
      await expect(page.getByRole("heading", { name: "Replaces" })).toBeVisible();
    },
  },
  {
    name: "time, comparing two hours",
    hash: `#/p/${SAMPLE}/time`,
    prepare: async (page) => {
      await page.getByLabel("Compare with another hour").check();
      await expect(page.getByRole("list", { name: "Differences" })).toBeVisible();
    },
  },
  {
    name: "agent session, finished",
    hash: `#/p/${SAMPLE}/agent`,
    prepare: async (page) => {
      await page.getByRole("button", { name: "Play a recorded example" }).click();
      await page.getByRole("button", { name: "Allow once" }).click();
      await expect(page.getByText(/Share them with the project/)).toBeVisible();
    },
  },
  {
    name: "agent, how the assistant works open",
    hash: `#/p/${SAMPLE}/agent`,
    prepare: async (page) => {
      await page.getByText("How the assistant works").click();
      await expect(page.getByRole("link", { name: "privacy policy" })).toBeVisible();
    },
  },
  { name: "settings", hash: `#/p/${SAMPLE}/settings` },
  {
    name: "settings, a shared skill and MCP server",
    hash: `#/p/${SAMPLE}/settings`,
    prepare: async (page) => {
      await shareSkill(page);
      await shareServer(page);
      await page.getByRole("list", { name: "Shared skills" }).getByText("View").click();
    },
  },
  {
    name: "settings, the share a skill dialog",
    hash: `#/p/${SAMPLE}/settings`,
    prepare: async (page) => {
      await page.getByRole("button", { name: "Share a skill" }).click();
      await expect(page.getByRole("dialog", { name: "Share a skill" })).toBeVisible();
    },
  },
  {
    name: "settings, the share an MCP server dialog",
    hash: `#/p/${SAMPLE}/settings`,
    prepare: async (page) => {
      await page.getByRole("button", { name: "Share an MCP server" }).click();
      await expect(page.getByRole("dialog", { name: "Share an MCP server" })).toBeVisible();
    },
  },
  {
    name: "new project dialog",
    hash: "#/",
    prepare: async (page) => {
      await page.getByRole("button", { name: "New project" }).first().click();
      await expect(page.getByRole("radio").first()).toBeVisible();
    },
  },
];

for (const width of [1280, 390]) {
  for (const scan of SCANS) {
    test(`axe: ${scan.name} at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await open(page, scan.hash);
      await scan.prepare?.(page);
      const result = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
      const failing = result.violations
        .filter((violation) => FAILING_IMPACTS.has(violation.impact ?? ""))
        .map((violation) => `${violation.id}: ${violation.nodes.map((n) => n.target).join(", ")}`);
      expect(failing).toEqual([]);
    });
  }
}

test("axe: the invite screen", async ({ page }) => {
  await page.goto("/#join=example.not-a-secret");
  await expect(page.getByRole("heading", { name: "You were invited to a project" })).toBeVisible();
  const result = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  expect(result.violations.filter((v) => FAILING_IMPACTS.has(v.impact ?? ""))).toEqual([]);
});
