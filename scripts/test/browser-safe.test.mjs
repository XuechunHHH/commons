import { describe, expect, it } from "vitest";
import { findUnguardedPackages, isBrowserSafe } from "../lib/browser-safe.mjs";

const browserTsconfig = { compilerOptions: { types: [] } };
const nodeTsconfig = { compilerOptions: { types: ["node"] } };

/**
 * @param {string[]} includes
 * @param {unknown} level
 */
const biomeWith = (includes, level = "error") => ({
  overrides: [
    { includes: ["**/*.config.ts"], linter: { rules: { style: { noDefaultExport: "off" } } } },
    { includes, linter: { rules: { correctness: { noNodejsModules: level } } } },
  ],
});

describe("isBrowserSafe", () => {
  it("is true only when tsconfig lists types without node", () => {
    expect(isBrowserSafe(browserTsconfig)).toBe(true);
    expect(isBrowserSafe({ compilerOptions: { types: ["vite/client"] } })).toBe(true);
    expect(isBrowserSafe(nodeTsconfig)).toBe(false);
    // Without `types`, tsc loads every @types package, Node's included.
    expect(isBrowserSafe({ compilerOptions: {} })).toBe(false);
    expect(isBrowserSafe({})).toBe(false);
  });
});

describe("findUnguardedPackages", () => {
  const projects = [
    { dir: "packages/core", tsconfig: browserTsconfig },
    { dir: "packages/bench", tsconfig: nodeTsconfig },
  ];

  it("passes when an override guards each browser-safe package, with exclusions", () => {
    const biome = biomeWith(["packages/core/**", "!packages/core/**/*.test.ts"]);
    expect(findUnguardedPackages(projects, biome)).toEqual([]);
  });

  it("accepts the rule written as an object with a level", () => {
    const biome = biomeWith(["packages/core/**"], { level: "error" });
    expect(findUnguardedPackages(projects, biome)).toEqual([]);
  });

  it("reports a new browser-safe package that no override covers", () => {
    const withWeb = [...projects, { dir: "apps/web", tsconfig: browserTsconfig }];
    expect(findUnguardedPackages(withWeb, biomeWith(["packages/core/**"]))).toEqual([
      'apps/web has no Node types, but no biome.json override includes "apps/web/**" with noNodejsModules set to "error"',
    ]);
  });

  it("reports a package whose override is weaker than error, or missing", () => {
    expect(findUnguardedPackages(projects, biomeWith(["packages/core/**"], "warn"))).toHaveLength(
      1,
    );
    expect(findUnguardedPackages(projects, {})).toHaveLength(1);
  });
});
