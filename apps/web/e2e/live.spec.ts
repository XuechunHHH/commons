// The agent view against a real `commons run`: the daemon from apps/daemon,
// with its stand-in ACP adapter, in a temporary home. The page pairs with
// the code the terminal prints, shows the session, and answers the share
// question, which the terminal then reports.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { open, SAMPLE } from "./support";

const DAEMON = join(dirname(fileURLToPath(import.meta.url)), "../../daemon");
const CLI = join(DAEMON, "dist/cli.js");
const FAKE_ADAPTER = join(DAEMON, "src/acp/fake-adapter.fixture.mjs");

let root: string;
let run: ChildProcessWithoutNullStreams | undefined;
let output = "";

function commons(args: string[]): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, [CLI, ...args], {
    cwd: DAEMON,
    // A relay on a closed port, so the daemon never reaches the hosted one.
    // The stand-in adapter plays a turn that reads like a real one.
    env: {
      ...process.env,
      COMMONS_HOME: join(root, "home"),
      COMMONS_RELAY: "ws://127.0.0.1:9",
      FAKE_ADAPTER_STORY: "1",
    },
  });
}

async function finished(child: ChildProcessWithoutNullStreams): Promise<string> {
  let text = "";
  child.stdout.on("data", (chunk) => {
    text += chunk;
  });
  child.stderr.on("data", (chunk) => {
    text += chunk;
  });
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  expect(code, text).toBe(0);
  return text;
}

test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "commons-live-"));
  output = "";
});

test.afterEach(async () => {
  run?.kill();
  await rm(root, { recursive: true, force: true });
});

test("pairs with `commons run`, shows the session, and answers its share question", async ({
  page,
}) => {
  const connected = commons([
    "connect",
    "--new",
    "Billing rewrite",
    "--goal",
    "Stripe",
    "--as",
    "Ana",
  ]);
  connected.stdin.end();
  await finished(connected);
  run = commons(["run", "claude", "--adapter", `${process.execPath} ${FAKE_ADAPTER}`]);
  run.stdout.on("data", (chunk) => {
    output += chunk;
  });
  // An interactive session, typed into like a terminal: it stays open after
  // the turn, so the page can connect again.
  await expect.poll(() => output).toContain("Type a prompt");
  run.stdin.write("Pick an invoice vendor\n");
  // The terminal keeps its input open, so the share question waits for the page.
  await expect
    .poll(() => /Live view: ws:\/\/127\.0\.0\.1:\d+, pairing code \w+/.exec(output)?.[0])
    .toBeTruthy();
  const line = /Live view: ws:\/\/127\.0\.0\.1:\d+, pairing code \w+/.exec(output)?.[0] ?? "";

  await open(page, `#/p/${SAMPLE}/agent`);
  // A wrong code on the right port is refused, and the page says so.
  const port = /:(\d+),/.exec(line)?.[1] ?? "";
  await page.getByLabel("Live view line").fill(`${port} ABCD2345`);
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByText(/That pairing code didn't work/)).toBeVisible();

  await page.getByLabel("Live view line").fill(line);
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByText("Live: Claude in your terminal.")).toBeVisible();
  // The terminal says which site paired.
  await expect.poll(() => output).toMatch(/Live view paired with http:\/\/127\.0\.0\.1:\d+\./);
  // Its project isn't the one on screen, and the page says so.
  await expect(page.getByText("This session works in another project")).toBeVisible();
  await expect(page.getByText("Pick an invoice vendor")).toBeVisible();
  await expect(page.getByText("Recorded a decision: Use Stripe invoices")).toBeVisible();
  // The rule rejected the .env edit: one quiet row says so, with the rule's words.
  await expect(page.getByText("Rejected by a rule")).toHaveCount(1);
  await expect(page.getByText(/The "credential-files" rule rejected: Edit \.env\./)).toBeVisible();
  await expect(page.getByText("Failed")).toHaveCount(0);
  await expect(page.getByText("Compare invoice vendors").first()).toBeVisible();
  // The share question offers both choices alike, with none the primary button.
  const keep = page.getByRole("button", { name: "Keep on this device" });
  const share = page.getByRole("button", { name: "Share all" });
  await expect(keep).toBeVisible();
  expect(await keep.getAttribute("class")).toBe(await share.getAttribute("class"));
  // Keeping comes first, and the card waits quietly.
  const choices = page.getByRole("group", {
    name: "I made 1 decision. Share it with the project?",
  });
  await expect(choices.getByRole("button").first()).toHaveText("Keep on this device");
  await expect(page.getByText("Waiting for you")).toBeVisible();
  await expect(
    page.getByText("I made 1 decision. Share it with the project?").first(),
  ).toBeVisible();
  if (process.env.SCREENSHOTS === "1") {
    // The open share card: both choices alike.
    await page.screenshot({ path: "screenshots/live-share-desktop.png", fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: "screenshots/live-share-phone.png", fullPage: true });
    await page.setViewportSize({ width: 1280, height: 720 });
  }
  await keep.click();
  await expect(page.getByText("Keep on this device")).toBeVisible();
  await expect.poll(() => output).toContain("Kept on this device.");
  // A page that connects later gets the answer from the log.
  await page.getByRole("button", { name: "Disconnect" }).click();
  const lines = [...output.matchAll(/Live view: ws:\/\/127\.0\.0\.1:\d+, pairing code \w+/g)];
  await page.getByLabel("Live view line").fill(lines.at(-1)?.[0] ?? "");
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByText("Live: Claude in your terminal.")).toBeVisible();
  await expect(page.getByText("Keep on this device")).toBeVisible();
  await expect(page.getByRole("button", { name: "Share all" })).toHaveCount(0);
  if (process.env.SCREENSHOTS === "1") {
    await page.screenshot({ path: "screenshots/live-desktop.png", fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: "screenshots/live-phone.png", fullPage: true });
  }
});
