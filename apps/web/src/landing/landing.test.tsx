// @vitest-environment happy-dom
// L1 tests of the landing page: what it shows, its policy, and how old app
// addresses find their way to /app/.

import { INVITE_PATH } from "@commons/core";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { parseRoute } from "../app/router";
import { APP_PATH } from "../shared/routes";
import { SAMPLE_ID } from "../shared/sample";
import { HEADLINE, PITCH, README_URL } from "./config";
import { Landing, START_URL, sampleUrl, TRY_URL, VIDEO_SCENES } from "./Landing";
import { landingPolicy, videoOrigin } from "./policy";
import { appAddress, isAppRoute } from "./redirect";

describe("the landing page", () => {
  it("leads with the headline and the pitch, one filled button to the sample, and Start a project", () => {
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
    // With no video yet, nothing points at the empty slot.
    expect(screen.queryByRole("link", { name: "Watch the video" })).toBeNull();
    const video = screen.getByRole("region", { name: "What the video shows" });
    expect(within(video).getAllByRole("listitem")).toHaveLength(VIDEO_SCENES.length);
    expect(video.textContent).toContain("The two-minute video is coming soon.");
    expect(within(video).getByRole("heading").textContent).toBe("What the video shows");
    // What a judge with only a browser can do, and what needs a clone.
    expect(main.textContent).toContain("built-in assistant");
    expect(main.textContent).toContain("Claude Code and Codex connect from a clone");
  });

  it("explains how it works, and maps each judging criterion to a place to see it", () => {
    render(<Landing />);
    const how = screen.getByRole("region", { name: "How it works" });
    expect(within(how).getAllByRole("heading", { level: 3 })).toHaveLength(4);
    const judges = screen.getByRole("region", { name: "For judges" });
    const items = within(judges).getAllByRole("listitem");
    expect(items.map((item) => within(item).getByRole("heading").textContent)).toEqual([
      "Relate and connected context",
      "Functionality and completeness",
      "Usefulness",
      "Documentation and reproducibility",
      "Creativity",
    ]);
    expect(items.map((item) => item.textContent?.match(/(\d+) points/)?.[1])).toEqual([
      "30",
      "25",
      "20",
      "15",
      "10",
    ]);
    expect(items.map((item) => within(item).getByRole("link").getAttribute("href"))).toEqual([
      TRY_URL,
      START_URL,
      sampleUrl("work"),
      README_URL,
      sampleUrl("agent"),
    ]);
    expect(items[0]?.textContent).toContain("open the Time tab");
    expect(items[3]?.textContent).toContain("Relate's Node.js build");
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
  it("frames nothing without a video, and only the video's origin with one", () => {
    expect(landingPolicy(null)).toContain("frame-src 'none'");
    const withVideo = landingPolicy("https://www.youtube-nocookie.com/embed/abc");
    expect(withVideo).toContain("frame-src https://www.youtube-nocookie.com;");
    for (const policy of [landingPolicy(null), withVideo]) {
      expect(policy).toContain("script-src 'self';");
      expect(policy).toContain("worker-src 'none'");
      expect(policy).toContain("connect-src 'self';");
      expect(policy).toContain("img-src 'self';");
      expect(policy).not.toContain("wasm-unsafe-eval");
    }
  });

  it("refuses a video that isn't https", () => {
    expect(videoOrigin(null)).toBeNull();
    expect(() => videoOrigin("http://example.com/embed")).toThrow("https");
    expect(() => landingPolicy("http://example.com/embed")).toThrow("https");
  });
});
