// The design tokens' color pairs meet WCAG 2.2 AA contrast: 4.5:1 for text,
// 3:1 for focus rings and other non-text marks.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");

function token(name: string): string {
  const match = new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "i").exec(css);
  if (match?.[1] === undefined) {
    throw new Error(`no color token --${name}`);
  }
  return match[1];
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r = 0, g = 0, b = 0] = channels.map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const TEXT_PAIRS = [
  ["ink", "paper"],
  ["ink-2", "paper"],
  ["ink-3", "paper"],
  ["ink-3", "surface"],
  ["ink-3", "sunk"],
  ["ink-2", "sunk"],
  ["accent-strong", "paper"],
  ["accent-strong", "accent-wash"],
  ["on-accent", "accent"],
  ["on-accent", "accent-strong"],
] as const;

describe("design tokens", () => {
  it.each(TEXT_PAIRS)("--%s on --%s is at least 4.5:1", (fg, bg) => {
    expect(contrast(token(fg), token(bg))).toBeGreaterThanOrEqual(4.5);
  });

  it("the focus ring is at least 3:1 on every background", () => {
    for (const bg of ["paper", "surface", "sunk"]) {
      expect(contrast(token("focus"), token(bg))).toBeGreaterThanOrEqual(3);
    }
  });

  it("has exactly one accent hue", () => {
    const accents = css.match(/--accent[\w-]*:/g) ?? [];
    expect(accents.sort()).toEqual(["--accent-strong:", "--accent-wash:", "--accent:"].sort());
  });
});
