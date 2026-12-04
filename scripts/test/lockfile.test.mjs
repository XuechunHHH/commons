import { describe, expect, it } from "vitest";
import { findLockfileViolations } from "../lib/lockfile.mjs";

const good = {
  name: "@scope/pkg",
  resolved: "https://registry.npmjs.org/@scope/pkg/-/pkg-1.0.0.tgz",
  integrity: "sha512-abc",
};

/**
 * @param {Record<string, unknown>} packages
 * @param {unknown} [lockfileVersion]
 */
const lockfileWith = (packages, lockfileVersion = 3) => ({
  lockfileVersion,
  packages: { "": { name: "root" }, ...packages },
});

describe("findLockfileViolations", () => {
  it("accepts public packages, a workspace link, and a workspace folder", () => {
    const lockfile = lockfileWith({
      "node_modules/@scope/pkg": good,
      "node_modules/@commons/core": { resolved: "packages/core", link: true },
      "packages/core": { name: "@commons/core", version: "0.0.0" },
    });
    expect(findLockfileViolations(lockfile)).toEqual([]);
  });

  it("rejects a resolved URL from another registry", () => {
    const lockfile = lockfileWith({
      "node_modules/x": { ...good, resolved: "https://npm.example.test/x/-/x-1.0.0.tgz" },
    });
    expect(findLockfileViolations(lockfile)).toEqual([
      "node_modules/x: resolves from outside https://registry.npmjs.org/",
    ]);
  });

  it("rejects a lockfile without packages", () => {
    expect(findLockfileViolations({ lockfileVersion: 3 })).toEqual([
      "the packages field is missing",
    ]);
  });

  it("rejects an empty packages field", () => {
    expect(findLockfileViolations({ lockfileVersion: 3, packages: {} })).toEqual([
      "the packages field is empty",
    ]);
  });

  it("rejects a version 1 lockfile", () => {
    const violations = findLockfileViolations(lockfileWith({ "node_modules/x": good }, 1));
    expect(violations).toEqual(["lockfileVersion is 1, and it must be 2 or later"]);
  });

  it("rejects a resolved value that is an array", () => {
    const lockfile = lockfileWith({
      "node_modules/x": { ...good, resolved: ["https://registry.npmjs.org/x.tgz"] },
    });
    expect(findLockfileViolations(lockfile)).toEqual(["node_modules/x: resolved is not a string"]);
  });

  it("rejects an installed package with no resolved URL", () => {
    const lockfile = lockfileWith({ "node_modules/x": { integrity: "sha512-abc" } });
    expect(findLockfileViolations(lockfile)).toEqual(["node_modules/x: has no resolved URL"]);
  });

  it("rejects an installed package with a missing or weak integrity hash", () => {
    const lockfile = lockfileWith({
      "node_modules/x": { resolved: good.resolved },
      "node_modules/a/node_modules/y": { ...good, integrity: "sha1-abc" },
    });
    expect(findLockfileViolations(lockfile)).toEqual([
      "node_modules/x: has no sha512- integrity hash",
      "node_modules/a/node_modules/y: has no sha512- integrity hash",
    ]);
  });

  it("rejects absolute, URL, parent, and out-of-workspace links", () => {
    const lockfile = lockfileWith({
      "node_modules/a": { resolved: "/tmp/a", link: true },
      "node_modules/b": { resolved: "file:packages/b", link: true },
      "node_modules/c": { resolved: "packages/../../c", link: true },
      "node_modules/d": { resolved: "vendor/d", link: true },
      "node_modules/e": { link: true },
      "node_modules/f": { resolved: "packages\\f", link: true },
    });
    expect(findLockfileViolations(lockfile)).toEqual([
      "node_modules/a: links to /tmp/a, which is not a relative path",
      "node_modules/b: links to file:packages/b, which is not a relative path",
      "node_modules/c: links to packages/../../c, which has a .. segment",
      "node_modules/d: links to vendor/d, which is outside packages/ and apps/",
      "node_modules/e: is a link without a string resolved",
      "node_modules/f: links to packages\\f, which is not a relative path",
    ]);
  });
});
