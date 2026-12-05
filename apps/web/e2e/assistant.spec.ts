// L3: the built-in assistant (LLD-09) in Chromium against the production
// build. A fake provider on 127.0.0.1 streams scripted responses with tool
// calls. The browser still sends its requests to https://api.anthropic.com,
// which the site's policy allows, and Playwright hands each one to the fake
// provider, so the build is the one judges get and no real key or provider
// is used.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { PROVIDER_INFO } from "../src/shared/assistant";
import {
  anthropic,
  type FakeProvider,
  startFakeProvider,
} from "../src/worker/assistant/test-support";
import { open, SAMPLE } from "./support";

const KEY = "sk-ant-e2e-fake-key-0123456789abcdef";

const SCREENSHOTS = join(dirname(fileURLToPath(import.meta.url)), "..", "screenshots");

/** With SCREENSHOTS=1, saves the page at desktop and phone widths for the design review. */
async function shoot(page: Page, name: string) {
  if (process.env.SCREENSHOTS !== "1") {
    return;
  }
  for (const [label, width, height] of [
    ["desktop", 1280, 860],
    ["phone", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: join(SCREENSHOTS, `${name}-${label}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 720 });
}

let fake: FakeProvider | undefined;

test.afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

/** Sends every request for the Anthropic API to the fake provider, and records every request. */
async function routeProvider(context: BrowserContext, provider: FakeProvider) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  context.on("request", (request) => {
    seen.push({ url: request.url(), headers: request.headers() });
  });
  await context.route(`${PROVIDER_INFO.anthropic.origin}/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") {
      await route.fulfill({
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "*",
          "access-control-allow-methods": "POST",
        },
      });
      return;
    }
    const url = new URL(request.url());
    const response = await route.fetch({ url: `${provider.origin}${url.pathname}` });
    await route.fulfill({
      response,
      headers: { ...response.headers(), "access-control-allow-origin": "*" },
    });
  });
  return seen;
}

async function scan(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  return results.violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map(
      (violation) => `${violation.id}: ${violation.nodes.map((node) => node.target).join(", ")}`,
    );
}

test("with no key the assistant is clearly off, and the rest of the product works", async ({
  page,
}) => {
  await open(page, `#/p/${SAMPLE}/agent`);
  const panel = page.getByRole("region", { name: "Built-in assistant" });
  await expect(panel.getByText("The assistant is off")).toBeVisible();
  await expect(panel).toContainText(PROVIDER_INFO.anthropic.defaultModel);
  await expect(panel).toContainText(PROVIDER_INFO.openai.defaultModel);
  await expect(panel).toContainText("Settings, under Assistant");
  await expect(page.getByRole("button", { name: "Ask", exact: true })).toHaveCount(0);
  expect(await scan(page)).toEqual([]);
  await shoot(page, "assistant-off");
  await page.getByRole("button", { name: "Play a recorded example" }).click();
  await expect(page.getByText(/Recorded example/)).toBeVisible();
  await open(page, `#/p/${SAMPLE}/decisions`);
  await expect(page.getByText("Use Stripe invoices, not our own PDFs").first()).toBeVisible();
});

test("a turn streams into the live view, writes to the project, and the key goes only to the provider", async ({
  page,
  context,
}) => {
  fake = await startFakeProvider([
    anthropic.reply({
      thought: "Read the brief first.",
      tools: [
        { id: "toolu_1", name: "brief", input: {} },
        {
          id: "toolu_2",
          name: "update_plan",
          input: {
            entries: [
              { content: "Read the brief", priority: "high", status: "completed" },
              { content: "Record the decision", priority: "medium", status: "in_progress" },
            ],
          },
        },
      ],
    }),
    anthropic.reply({
      tools: [
        {
          id: "toolu_3",
          name: "decide",
          input: {
            choice: "Retry webhooks from a queue",
            reason: "Handlers time out under load",
          },
        },
      ],
    }),
    anthropic.reply({ text: "Recorded the decision to retry webhooks from a queue." }),
  ]);
  const seen = await routeProvider(context, fake);

  await open(page, `#/p/${SAMPLE}/settings`);
  await page.getByLabel("Anthropic API key").fill(KEY);
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(
    page.getByText("Your Anthropic key is saved, using claude-sonnet-5-5"),
  ).toBeVisible();
  await expect(page.getByLabel("Anthropic API key")).toHaveValue("");
  expect(await scan(page)).toEqual([]);
  await page.getByRole("form", { name: "Assistant settings" }).scrollIntoViewIfNeeded();
  await shoot(page, "assistant-settings");

  await open(page, `#/p/${SAMPLE}/agent`);
  await page.getByLabel("Your request").fill("Record that we retry webhooks from a queue.");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.getByText(/Everything it recorded is already in this project/)).toBeVisible();
  await expect(page.getByText(/Live: the built-in assistant, using Anthropic/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Plan" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Plan" }).getByText(/Record the decision/),
  ).toBeVisible();
  await page.getByText("Thinking", { exact: true }).click();
  await expect(page.getByText("Read the brief first.")).toBeVisible();
  const timeline = page.getByRole("list", { name: "Tool calls and memory actions" });
  await expect(timeline.getByText("Read what changed in the project")).toBeVisible();
  await expect(
    timeline.getByText("Recorded a decision: Retry webhooks from a queue"),
  ).toBeVisible();
  await expect(page.getByText(/I learned 0 things, made 1 decision/)).toBeVisible();
  expect(await scan(page)).toEqual([]);
  await shoot(page, "assistant-session");

  // The key went to the provider in its header, and in no other request.
  expect(fake.requests).toHaveLength(3);
  for (const request of fake.requests) {
    expect(request.headers["x-api-key"]).toBe(KEY);
    expect(request.headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
  }
  const carrying = seen.filter((request) => JSON.stringify(request.headers).includes(KEY));
  expect(carrying.length).toBeGreaterThan(0);
  for (const request of carrying) {
    expect(request.url).toBe(`${PROVIDER_INFO.anthropic.origin}/v1/messages`);
  }
  expect(
    seen.every(
      (request) =>
        request.url.startsWith("http://127.0.0.1:") ||
        request.url.startsWith(PROVIDER_INFO.anthropic.origin) ||
        request.url.startsWith("data:") ||
        request.url.startsWith("blob:"),
    ),
  ).toBe(true);

  // The decision is in the project, by the assistant.
  await open(page, `#/p/${SAMPLE}/decisions`);
  await expect(page.getByText("Retry webhooks from a queue").first()).toBeVisible();
});
