// The published package: scripts/bundle.mjs builds dist/cli.js, which must run
// with only this package's npm dependencies installed beside it.

import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { builtinModules } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PACKAGE_DIR } from "./package-dir.js";

const run = promisify(execFile);
const REPO = join(PACKAGE_DIR, "..", "..");
/** esbuild takes a few seconds on a loaded machine. */
const BUNDLE_TIMEOUT_MS = 60_000;

type Manifest = { version: string; dependencies: Record<string, string> };

describe("the published bundle", () => {
  let root: string;
  let cli: string;
  let manifest: Manifest;

  beforeAll(async () => {
    // Under the package's node_modules, so Node finds the npm dependencies.
    const cache = join(PACKAGE_DIR, "node_modules", ".cache");
    await mkdir(cache, { recursive: true });
    root = await mkdtemp(join(cache, "bundle-test-"));
    await copyFile(join(PACKAGE_DIR, "package.json"), join(root, "package.json"));
    await run(process.execPath, [
      fileURLToPath(new URL("../scripts/bundle.mjs", import.meta.url)),
      join(root, "dist"),
    ]);
    cli = join(root, "dist", "cli.js");
    manifest = JSON.parse(await readFile(join(PACKAGE_DIR, "package.json"), "utf8")) as Manifest;
  }, BUNDLE_TIMEOUT_MS);

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("is executable and starts with a shebang", async () => {
    expect((await stat(cli)).mode & 0o777).toBe(0o755);
    expect((await readFile(cli, "utf8")).startsWith("#!/usr/bin/env node\n")).toBe(true);
  });

  it("includes the workspace packages and imports only declared dependencies", async () => {
    const source = await readFile(cli, "utf8");
    const imported = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1] ?? "");
    const builtins = new Set(builtinModules);
    const declared = Object.keys(manifest.dependencies);
    for (const specifier of imported) {
      const builtin = specifier.startsWith("node:") || builtins.has(specifier);
      const dependency = declared.some((d) => specifier === d || specifier.startsWith(`${d}/`));
      expect(builtin || dependency, specifier).toBe(true);
    }
    expect(source).not.toMatch(/from "@commons\//);
    expect(declared.filter((name) => name.startsWith("@commons/"))).toEqual([]);
  });

  it("runs and prints the package version", async () => {
    const { stdout } = await run(process.execPath, [cli, "--version"]);
    expect(stdout.trim()).toBe(manifest.version);
  });

  it("ships the repo's license", async () => {
    expect(await readFile(join(PACKAGE_DIR, "LICENSE"), "utf8")).toBe(
      await readFile(join(REPO, "LICENSE"), "utf8"),
    );
  });
});
