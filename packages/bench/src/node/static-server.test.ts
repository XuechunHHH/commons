import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LOOPBACK, resolveMounted, startStaticServer } from "./static-server.js";

const root = mkdtempSync(join(tmpdir(), "commons-static-"));
writeFileSync(join(root, "a.json"), "{}");
writeFileSync(join(root, "index.html"), "<p>hi</p>");
const mounts = { "/data/": root };

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("resolveMounted", () => {
  it("maps a path under a mount to its file", () => {
    expect(resolveMounted(mounts, "/data/a.json")).toBe(join(root, "a.json"));
  });

  it.each([
    "/data/../secret",
    "/data/%2e%2e/secret",
    "/data/..%2fsecret",
    "/data/a.json%00",
    "/other/a.json",
    "/data/",
    "/data/%E0%A4%A",
  ])("refuses %s", (path) => {
    expect(resolveMounted(mounts, path)).toBeUndefined();
  });
});

describe("startStaticServer", () => {
  it("listens on the loopback address only and answers only GET and HEAD", async () => {
    const server = await startStaticServer({ mounts, index: join(root, "index.html") });
    try {
      expect(new URL(server.origin).hostname).toBe(LOOPBACK);
      expect((await fetch(`${server.origin}/data/a.json`)).status).toBe(200);
      expect((await fetch(`${server.origin}/`)).status).toBe(200);
      expect((await fetch(`${server.origin}/data/missing.json`)).status).toBe(404);
      expect((await fetch(`${server.origin}/data/a.json`, { method: "POST" })).status).toBe(405);
      // A name longer than the file system allows, and a path through a file.
      expect((await fetch(`${server.origin}/data/${"x".repeat(5_000)}`)).status).toBe(404);
      expect((await fetch(`${server.origin}/data/a.json/inside`)).status).toBe(404);
      expect((await fetch(`${server.origin}/data/a.json`)).status).toBe(200);
    } finally {
      await server.close();
    }
  });
});
