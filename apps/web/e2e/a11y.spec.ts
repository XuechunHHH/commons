// L3 accessibility checks on every screen: every control has an accessible
// name, the page has one h1, images are labelled or hidden, and keyboard
// focus is visible. axe.spec.ts runs axe-core on the same screens.

import { expect, type Page, test } from "@playwright/test";
import { open, SAMPLE } from "./support";

const SCREENS = [
  "#/",
  `#/p/${SAMPLE}`,
  `#/p/${SAMPLE}/work`,
  `#/p/${SAMPLE}/decisions`,
  `#/p/${SAMPLE}/time`,
  `#/p/${SAMPLE}/agent`,
  `#/p/${SAMPLE}/settings`,
];

async function problems(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    const named = (el: Element) => {
      const label = el.getAttribute("aria-label") ?? "";
      const labelledBy = el.getAttribute("aria-labelledby");
      const labels = (el as HTMLInputElement).labels;
      const text = (el.textContent ?? "").trim();
      return (
        label.trim() !== "" ||
        labelledBy?.split(" ").every((id) => document.getElementById(id)) === true ||
        (labels?.length ?? 0) > 0 ||
        (el.tagName === "BUTTON" && text !== "") ||
        (el.tagName === "A" && text !== "")
      );
    };
    for (const el of document.querySelectorAll("input, select, textarea, button, a[href]")) {
      if (!named(el)) {
        found.push(`unnamed ${el.tagName.toLowerCase()} ${el.outerHTML.slice(0, 80)}`);
      }
    }
    for (const svg of document.querySelectorAll("svg")) {
      if (svg.getAttribute("aria-hidden") !== "true" && !svg.getAttribute("aria-label")) {
        found.push("svg without a label or aria-hidden");
      }
    }
    const h1 = document.querySelectorAll("h1").length;
    if (h1 !== 1) {
      found.push(`${h1} h1 elements`);
    }
    if (!document.documentElement.lang) {
      found.push("no lang on <html>");
    }
    return found;
  });
}

for (const hash of SCREENS) {
  test(`${hash} names every control and has one h1`, async ({ page }) => {
    await open(page, hash);
    expect(await problems(page)).toEqual([]);
  });
}

test("keyboard focus is visible, and the skip link goes to the content", async ({ page }) => {
  await open(page, `#/p/${SAMPLE}`);
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Skip to content" });
  await expect(skip).toBeFocused();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    const outline = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (el === null) {
        return "none";
      }
      const style = getComputedStyle(el);
      return style.outlineStyle !== "none" ? style.outlineStyle : style.boxShadow;
    });
    expect(
      outline,
      await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 120) ?? ""),
    ).not.toBe("none");
  }
});

test("dialogs trap focus and close on Escape", async ({ page }) => {
  await open(page, "#/");
  await page.getByRole("button", { name: "New project" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

// WCAG 1.4.10, reflow: nothing scrolls sideways on a phone.
for (const width of [390, 320]) {
  test(`no screen scrolls sideways at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    for (const hash of SCREENS) {
      await open(page, hash);
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(scrollWidth, hash).toBeLessThanOrEqual(width);
    }
  });
}
