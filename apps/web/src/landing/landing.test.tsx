// @vitest-environment happy-dom
// L1 tests of the landing page: what it shows, that its sentences stay short,
// an axe scan, its policy, and how old app addresses find their way to /app/.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { INVITE_PATH } from "@commons/core";
import { render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it } from "vitest";
import { parseRoute } from "../app/router";
import { APP_PATH } from "../shared/routes";
import { SAMPLE_ID } from "../shared/sample";
import {
  HEADLINE,
  HERO_IMAGE,
  HERO_IMAGE_SCALE,
  HERO_IMAGE_SIZE,
  PITCH,
  README_URL,
  VIDEO,
} from "./config";
import {
  AGENTS_ASK,
  ASSISTANT_NOTE,
  CHECKS,
  CHECKS_SCOPE,
  CRITERIA,
  IS_AND_IS_NOT,
  LAYERS,
  Landing,
  MEMORY,
  PRIVATE,
  PROBLEM,
  ROADMAP,
  START_URL,
  STEPS,
  sampleUrl,
  TRY_URL,
  WORKS_WITH,
} from "./Landing";
import { isExternal, linkTarget, NEW_TAB } from "./links";
import { landingPolicy } from "./policy";
import { appAddress, isAppRoute } from "./redirect";
import { MAX_SENTENCE_WORDS, sentences, words } from "./sentences";

describe("the landing page", () => {
  it("leads with the headline, one short line, one filled button to the sample, and Start a project", () => {
    render(<Landing />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(HEADLINE);
    expect(screen.getByText(PITCH).tagName).toBe("P");
    const main = screen.getByRole("main");
    expect(within(main).getByRole("link", { name: "Try the sample" }).getAttribute("href")).toBe(
      TRY_URL,
    );
    const hero = screen.getByRole("region", { name: HEADLINE });
    const start = within(hero).getByRole("link", { name: "Start a project" });
    expect(start.getAttribute("href")).toBe(START_URL);
    expect(parseRoute(START_URL.slice(APP_PATH.length))).toEqual({ name: "home", create: true });
    // The header's link to the app is outlined, not a second filled button.
    const header = screen.getByRole("banner");
    expect(within(header).getByRole("link", { name: "Try Commons" }).className).not.toBe(
      within(main).getByRole("link", { name: "Try the sample" }).className,
    );
    // A real screen of the sample, from the site itself.
    const image = within(main).getByRole("img");
    expect(image.getAttribute("src")).toBe(HERO_IMAGE);
    expect(image.getAttribute("alt")).toContain("Why did we switch to Stripe invoices?");
    expect(image.getAttribute("width")).toBe(String(HERO_IMAGE_SIZE.width));
    expect(image.getAttribute("height")).toBe(String(HERO_IMAGE_SIZE.height));
  });

  it("commits a product image of the size the page declares", () => {
    // A PNG's IHDR chunk holds its width and height at bytes 16 and 20.
    // A path, not a URL: happy-dom replaces the global URL, which node:fs doesn't take.
    const png = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../../public", HERO_IMAGE),
    );
    expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([
      HERO_IMAGE_SIZE.width * HERO_IMAGE_SCALE,
      HERO_IMAGE_SIZE.height * HERO_IMAGE_SCALE,
    ]);
  });

  it("plays the video from the site itself, with its poster and captions", () => {
    render(<Landing />);
    expect(screen.getByRole("link", { name: "Watch the video" })?.getAttribute("href")).toBe(
      "#video",
    );
    const section = screen.getByRole("region", { name: VIDEO.title });
    const video = section.querySelector("video");
    expect(video).not.toBeNull();
    expect(video?.getAttribute("poster")).toBe(VIDEO.poster);
    expect(video?.getAttribute("preload")).toBe("none");
    expect(video?.hasAttribute("controls")).toBe(true);
    expect(video?.querySelector("track")?.getAttribute("kind")).toBe("captions");
    expect(video?.querySelector("track")?.getAttribute("srclang")).toBe("en");
    expect(video?.querySelector("source")?.getAttribute("src")).toBe(VIDEO.src);
    expect(video?.querySelector("track")?.getAttribute("src")).toBe(VIDEO.captions);
    for (const path of [VIDEO.src, VIDEO.poster, VIDEO.captions]) {
      expect(path.startsWith("/media/")).toBe(true);
    }
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("says the problem, how it works, what it works with, and why it is private, in short blocks", () => {
    render(<Landing />);
    const problem = screen.getByRole("region", { name: "The problem" });
    expect(
      within(problem)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(PROBLEM);
    const how = screen.getByRole("region", { name: "How it works" });
    expect(
      within(how)
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(STEPS.map((step) => step.title));
    expect(how.textContent).toContain("GitHub");
    expect(how.textContent).toContain("Notion");
    const works = screen.getByRole("region", { name: "Works with" });
    expect(
      within(works)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(WORKS_WITH);
    expect(within(works).queryAllByRole("img")).toEqual([]);
    expect(works.textContent).toContain("Relate");
    expect(works.textContent).toContain("WebAssembly");
    const privacy = screen.getByRole("region", { name: "Private by design" });
    expect(
      within(privacy)
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(PRIVATE.map((fact) => fact.title));
    expect(PRIVATE.map((fact) => fact.title)).toEqual([
      "No account",
      "End-to-end encrypted",
      "Works offline",
    ]);
    expect(privacy.textContent).toContain("The relay can't read your project.");
    expect(privacy.textContent).toContain(ASSISTANT_NOTE);
    // Commons reads GitHub and Notion; the copy never says they write.
    expect(how.textContent).toContain("Agents write to one memory from any tool.");
    expect(how.textContent).not.toMatch(/Notion write/);
  });

  it("says what Commons is and is not, what agents get, and what comes next, with no pricing", () => {
    render(<Landing />);
    const table = screen.getByRole("region", { name: "What Commons is" });
    const rows = within(table).getAllByRole("row");
    expect(rows[0]?.textContent).toBe("Commons isCommons is not");
    expect(
      rows.slice(1).map((row) =>
        within(row)
          .getAllByRole("cell")
          .map((cell) => cell.textContent),
      ),
    ).toEqual(IS_AND_IS_NOT.map((row) => [row.is, row.isNot]));
    expect(table.textContent).toContain("The relay sees only ciphertext.");
    // Context integrity, not memory (owner decision, Dec 10 2026).
    expect(IS_AND_IS_NOT[0]?.isNot).toBe("Another memory or retrieval layer.");
    const how = screen.getByRole("region", { name: "How it works" });
    expect(how.textContent).toContain(AGENTS_ASK);
    expect(document.body.textContent).toContain(ROADMAP);
    expect(document.body.textContent).not.toMatch(/pric|\$\d|per seat|free tier/i);
  });

  it("names the four checks, what they don't claim, how the memory works, and each layer", () => {
    render(<Landing />);
    const checks = screen.getByRole("region", { name: "What Commons checks" });
    expect(
      within(checks)
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(["Changed", "Contradicted", "No evidence", "Agent-only"]);
    expect(CHECKS.map((check) => check.tag)).toEqual([
      "Changed",
      "Contradicted",
      "No evidence",
      "Agent-only",
    ]);
    expect(checks.textContent).toContain(CHECKS_SCOPE);
    expect(CHECKS_SCOPE).toBe("Commons checks provenance and consistency, not truth.");
    const memory = screen.getByRole("region", { name: "How the memory works" });
    expect(
      within(memory)
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(MEMORY.map((item) => item.title));
    const built = screen.getByRole("region", { name: "Built end to end" });
    expect(
      within(built)
        .getAllByRole("rowheader")
        .map((th) => th.textContent),
    ).toEqual(["Graph core", "Validation", "Workspace", "CLI", "MCP", "Sources", "Sync"]);
    expect(LAYERS.map((row) => row.layer)).toHaveLength(7);
  });

  it("opens only external links in a new tab", () => {
    expect(isExternal(README_URL)).toBe(true);
    expect(linkTarget(README_URL)).toEqual(NEW_TAB);
    for (const href of [TRY_URL, START_URL, APP_PATH, "/", "#video", "/licenses/"]) {
      expect(linkTarget(href), href).toEqual({});
    }
    expect(isExternal(`${window.location.origin}/app/`)).toBe(false);
    render(<Landing />);
    const main = screen.getByRole("main");
    expect(
      within(main).getByRole("link", { name: "Try the sample" }).getAttribute("target"),
    ).toBeNull();
    expect(screen.getByRole("link", { name: "Source on GitHub" }).getAttribute("target")).toBe(
      "_blank",
    );
  });

  it("maps each judging criterion to its points, one short action, and a button", () => {
    render(<Landing />);
    const judges = screen.getByRole("region", { name: "For judges" });
    const rows = within(judges).getAllByRole("row").slice(1);
    expect(rows.map((row) => within(row).getByRole("rowheader").textContent)).toEqual([
      "Relate and connected context",
      "Functionality and completeness",
      "Usefulness",
      "Documentation and reproducibility",
      "Creativity",
    ]);
    expect(rows.map((row) => within(row).getAllByRole("cell")[0]?.textContent)).toEqual([
      "30",
      "25",
      "20",
      "15",
      "10",
    ]);
    expect(rows.map((row) => within(row).getByRole("link").getAttribute("href"))).toEqual([
      TRY_URL,
      START_URL,
      TRY_URL,
      README_URL,
      sampleUrl("agent"),
    ]);
    for (const criterion of CRITERIA) {
      expect(words(criterion.action)).toBeLessThanOrEqual(12);
    }
    expect(rows[0]?.textContent).toContain("Why did we switch to Stripe invoices?");
    // The README row needs a clone, so the intro promises nothing to install, not no setup.
    expect(judges.textContent).toContain("About ten minutes. Nothing to install.");
    expect(document.body.textContent).not.toMatch(/no setup/i);
  });

  it(`has no sentence over ${MAX_SENTENCE_WORDS} words`, () => {
    render(<Landing />);
    const long = sentences(document.body).filter(
      (sentence) => words(sentence) > MAX_SENTENCE_WORDS,
    );
    expect(long).toEqual([]);
    // The check reads the page: it found the headline and the judges' actions.
    expect(sentences(document.body)).toContain(HEADLINE);
    expect(sentences(document.body)).toContain("Play a recorded agent session.");
  });

  it("passes an axe scan of its structure", async () => {
    render(<Landing />);
    // happy-dom has no layout, so color contrast is left to the L3 axe scan in e2e/landing.spec.ts.
    const results = await axe.run(document.body, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
    expect(results.passes.map((rule) => rule.id)).toEqual(
      expect.arrayContaining(["image-alt", "link-name", "th-has-data-cells", "region"]),
    );
  });

  it("links to the sample by its one id", () => {
    // Through the app's own router, so a change to its links can't leave these stale.
    expect(parseRoute(TRY_URL.slice(APP_PATH.length))).toEqual({
      name: "project",
      project: SAMPLE_ID,
      tab: "brief",
    });
    expect(parseRoute(sampleUrl("time").slice(APP_PATH.length))).toEqual({
      name: "project",
      project: SAMPLE_ID,
      tab: "time",
    });
  });
});

describe("old app addresses", () => {
  it("go on to the same route under /app/", () => {
    expect(appAddress({ search: "", hash: "#/p/x/work" })).toBe(`${APP_PATH}#/p/x/work`);
    expect(appAddress({ search: "", hash: "#p/x" })).toBe(`${APP_PATH}#p/x`);
    expect(appAddress({ search: "", hash: "#join=p.secret" })).toBe(`${APP_PATH}#join=p.secret`);
    expect(appAddress({ search: "?a=1", hash: "#/" })).toBe(`${APP_PATH}?a=1#/`);
    expect(appAddress({ search: "", hash: "" })).toBeNull();
    expect(appAddress({ search: "", hash: "#video" })).toBeNull();
    expect(isAppRoute("#join")).toBe(true);
    expect(isAppRoute("#joined")).toBe(false);
  });

  it("match the path core's invite links point at", () => {
    expect(APP_PATH).toBe(INVITE_PATH);
  });
});

describe("the landing page's policy", () => {
  it("plays media from the site only, and frames nothing", () => {
    const policy = landingPolicy();
    expect(policy).toContain("media-src 'self';");
    expect(policy).toContain("frame-src 'none';");
    expect(policy).toContain("script-src 'self';");
    expect(policy).toContain("worker-src 'none'");
    expect(policy).toContain("connect-src 'self';");
    expect(policy).toContain("img-src 'self';");
    expect(policy).not.toContain("wasm-unsafe-eval");
  });
});
