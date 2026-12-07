// @vitest-environment happy-dom
// L1 tests of the landing page: what it shows, and how old app addresses
// find their way to /app/.

import { INVITE_PATH } from "@commons/core";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { APP_PATH, TRY_URL, videoOrigin } from "./config";
import { Landing, PITCH, VIDEO_SCENES } from "./Landing";
import { appAddress, isAppRoute } from "./redirect";

describe("the landing page", () => {
  it("leads with the pitch and Try Commons, and shows the video slot", () => {
    render(<Landing />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(PITCH);
    const tries = screen.getAllByRole("link", { name: "Try Commons" });
    expect(tries.map((link) => link.getAttribute("href"))).toEqual([TRY_URL, TRY_URL]);
    const video = screen.getByRole("region", { name: "Commons in two minutes" });
    expect(within(video).getAllByRole("listitem")).toHaveLength(VIDEO_SCENES.length);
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
    for (const item of items) {
      expect(within(item).getByRole("link").getAttribute("href")).toBeTruthy();
    }
  });
});

describe("old app addresses", () => {
  it("go on to the same route under /app/", () => {
    expect(appAddress({ search: "", hash: "#/p/x/work" })).toBe(`${APP_PATH}#/p/x/work`);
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

describe("the video's origin", () => {
  it("is none until there is a video, and must be https", () => {
    expect(videoOrigin(null)).toBeNull();
    expect(videoOrigin("https://www.youtube-nocookie.com/embed/abc")).toBe(
      "https://www.youtube-nocookie.com",
    );
    expect(() => videoOrigin("http://example.com/embed")).toThrow("https");
  });
});
