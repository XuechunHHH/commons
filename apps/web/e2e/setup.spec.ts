// L3: shared setup in Settings (LLD-13). A fresh project shares a skill
// through the form and lists it; the sample shares one of each, and with
// SETUP_SCREENSHOTS set the spec saves pictures of the section for review.

import { expect, test } from "@playwright/test";
import { open, SAMPLE, SETUP_SKILL, shareServer, shareSkill } from "./support";

const SHOTS = process.env.SETUP_SCREENSHOTS;

test("a fresh project shares a skill from Settings and lists it", async ({ page }) => {
  await open(page, "#/");
  await page.getByRole("button", { name: "New project" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  await dialog.getByLabel("Name").fill("Setup check");
  await dialog.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { name: "Setup check", level: 1 })).toBeVisible();
  await page
    .getByRole("navigation", { name: "Project" })
    .getByRole("link", { name: "Settings" })
    .click();
  await expect(page.getByRole("heading", { name: "Shared setup" })).toBeVisible();
  await expect(page.getByText("No shared skills yet.")).toBeVisible();
  await shareSkill(page);
  const skills = page.getByRole("list", { name: "Shared skills" });
  await expect(skills.getByText("release-notes")).toBeVisible();
  await expect(skills.getByText("How we write release notes")).toBeVisible();
  await skills.getByText("View").click();
  await expect(skills.getByText("Lead with what changed for the reader.")).toBeVisible();
});

test("screenshots of the shared setup", async ({ page }) => {
  test.skip(!SHOTS, "Set SETUP_SCREENSHOTS to a folder to save the pictures.");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await open(page, `#/p/${SAMPLE}/settings`);
    const section = page.locator("section", {
      has: page.getByRole("heading", { name: "Shared setup" }),
    });
    if (width === 1280) {
      await page.getByRole("button", { name: "Share a skill" }).click();
      const dialog = page.getByRole("dialog", { name: "Share a skill" });
      await dialog.getByLabel("SKILL.md").fill(SETUP_SKILL);
      await dialog.screenshot({ path: `${SHOTS}/share-skill-dialog.png` });
      await dialog.getByRole("button", { name: "Share skill" }).click();
      await shareServer(page, SHOTS);
      await section.getByText("View").click();
    }
    await section.screenshot({ path: `${SHOTS}/setup-${width}.png` });
  }
});
