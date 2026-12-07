import { describe, expect, it } from "vitest";
import {
  findDependencyMismatches,
  findMissingReferences,
  normalizeReference,
  workspaceDependencies,
} from "../lib/references.mjs";

describe("normalizeReference", () => {
  it("maps a folder to its tsconfig.json and keeps a file path", () => {
    expect(normalizeReference("packages/core")).toBe("packages/core/tsconfig.json");
    expect(normalizeReference("./packages/core/")).toBe("packages/core/tsconfig.json");
    expect(normalizeReference("packages/core/tsconfig.test.json")).toBe(
      "packages/core/tsconfig.test.json",
    );
  });
});

describe("findMissingReferences", () => {
  it("passes when every tsconfig is referenced", () => {
    const refs = ["packages/core", "packages/core/tsconfig.test.json"];
    const tsconfigs = ["packages/core/tsconfig.json", "packages/core/tsconfig.test.json"];
    expect(findMissingReferences(refs, tsconfigs)).toEqual([]);
  });

  it("lists each tsconfig that the root does not reference", () => {
    const tsconfigs = [
      "packages/core/tsconfig.json",
      "apps/web/tsconfig.json",
      "packages/core/tsconfig.test.json",
    ];
    expect(findMissingReferences(["packages/core"], tsconfigs)).toEqual([
      "apps/web/tsconfig.json",
      "packages/core/tsconfig.test.json",
    ]);
  });
});

/** @import { WorkspacePackage } from "../lib/references.mjs" */

/**
 * @param {string} dir
 * @param {Record<string, unknown>} manifest
 * @param {Record<string, string[]>} tsconfigs Each tsconfig file name with its reference paths.
 * @returns {WorkspacePackage}
 */
const pkg = (dir, manifest, tsconfigs) => ({
  dir,
  name: /** @type {string} */ (manifest.name),
  manifest,
  tsconfigs: Object.entries(tsconfigs).map(([file, references]) => ({
    file: `${dir}/${file}`,
    references,
  })),
});

const core = pkg("packages/core", { name: "@commons/core" }, { "tsconfig.json": [] });

describe("workspaceDependencies", () => {
  it("collects @commons names from every dependency field, once each", () => {
    const manifest = {
      dependencies: { "@commons/core": "*", zod: "^4.0.0" },
      devDependencies: { "@commons/bench": "*" },
      peerDependencies: { "@commons/core": "*" },
      optionalDependencies: { "@commons/sync": "*" },
    };
    expect(workspaceDependencies(manifest)).toEqual([
      "@commons/bench",
      "@commons/core",
      "@commons/sync",
    ]);
  });
});

describe("findDependencyMismatches", () => {
  it("passes when dependencies and references match", () => {
    const web = pkg(
      "apps/web",
      { name: "@commons/web", dependencies: { "@commons/core": "*" } },
      { "tsconfig.json": ["../../packages/core"], "tsconfig.test.json": ["./tsconfig.json"] },
    );
    expect(findDependencyMismatches([core, web])).toEqual([]);
  });

  it("accepts a reference from any tsconfig of the package, such as the test config", () => {
    const bench = pkg(
      "packages/bench",
      { name: "@commons/bench", devDependencies: { "@commons/core": "*" } },
      { "tsconfig.json": [], "tsconfig.test.json": ["../core/tsconfig.json"] },
    );
    expect(findDependencyMismatches([core, bench])).toEqual([]);
  });

  it("reports a dependency that no tsconfig references", () => {
    const web = pkg(
      "apps/web",
      { name: "@commons/web", dependencies: { "@commons/core": "*" } },
      { "tsconfig.json": [] },
    );
    expect(findDependencyMismatches([core, web])).toEqual([
      "apps/web/package.json depends on @commons/core, but no tsconfig in apps/web references it",
    ]);
  });

  it("reports a reference that package.json does not list", () => {
    const web = pkg(
      "apps/web",
      { name: "@commons/web" },
      { "tsconfig.json": ["../../packages/core"] },
    );
    expect(findDependencyMismatches([core, web])).toEqual([
      "apps/web references @commons/core in a tsconfig, but its package.json does not depend on it",
    ]);
  });

  it("checks a workspace package outside the @commons scope, such as the CLI", () => {
    const cli = pkg("apps/daemon", { name: "@commons-memory/cli" }, { "tsconfig.json": [] });
    const listed = pkg(
      "apps/web",
      { name: "@commons/web", devDependencies: { "@commons-memory/cli": "*" } },
      { "tsconfig.test.json": ["../daemon"] },
    );
    expect(findDependencyMismatches([core, cli, listed])).toEqual([]);
    const unreferenced = pkg(
      "apps/web",
      { name: "@commons/web", devDependencies: { "@commons-memory/cli": "*" } },
      { "tsconfig.test.json": [] },
    );
    expect(findDependencyMismatches([core, cli, unreferenced])).toEqual([
      "apps/web/package.json depends on @commons-memory/cli, but no tsconfig in apps/web references it",
    ]);
  });

  it("reports a reference to a folder that is not a workspace package", () => {
    const web = pkg("apps/web", { name: "@commons/web" }, { "tsconfig.json": ["../../vendor/x"] });
    expect(findDependencyMismatches([core, web])).toEqual([
      "apps/web/tsconfig.json references vendor/x/tsconfig.json, which is not a workspace package",
    ]);
  });
});
