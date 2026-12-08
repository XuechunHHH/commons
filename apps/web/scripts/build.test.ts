import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RELAY_PORT } from "../playwright.config";

const WEB = new URL("../", import.meta.url).pathname;
const LOCAL_RELAY = `127.0.0.1:${RELAY_PORT}`;
const out = mkdtempSync(join(tmpdir(), "commons-web-build-"));

afterAll(() => rmSync(out, { recursive: true, force: true }));

describe("the production build", () => {
  // The same files DEPLOY.md greps before a deploy, built with neither L3 override set.
  it("names no local relay", () => {
    const env = { ...process.env };
    delete env.VITE_COMMONS_RELAY_URL;
    delete env.VITE_COMMONS_SITE_URL;
    execFileSync(
      "npx",
      ["vite", "build", "--outDir", out, "--emptyOutDir", "--logLevel", "error"],
      {
        cwd: WEB,
        env,
        stdio: ["ignore", "ignore", "inherit"],
      },
    );
    const files = [
      ...readdirSync(join(out, "assets"))
        .filter((name) => name.endsWith(".js"))
        .map((name) => join(out, "assets", name)),
      ...readdirSync(out)
        .filter((name) => name.endsWith(".html"))
        .map((name) => join(out, name)),
    ];
    expect(files.length).toBeGreaterThan(3);
    expect(files.filter((file) => readFileSync(file, "utf8").includes(LOCAL_RELAY))).toEqual([]);
  }, 120_000);

  // DEPLOY.md's checks grep the deployed headers for `connect-src`, and list what they should print.
  it("writes the connect-src lines DEPLOY.md expects into _headers and the app's meta tag", () => {
    const connect = /connect-src [^;\n"]*/g;
    // A leading newline, so every rule, the first included, starts after one.
    const headers = `\n${readFileSync(join(out, "_headers"), "utf8")}`;
    const rule = (path: string) => {
      const start = headers.indexOf(`\n${path}\n`);
      const end = headers.indexOf("\n/", start + 1);
      return headers.slice(start, end === -1 ? undefined : end);
    };
    const page = rule("/*").match(connect)?.at(-1);
    const worker = rule("/assets/worker-*").match(connect)?.at(-1);
    const expected = readFileSync(join(WEB, "DEPLOY.md"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("#   connect-src "))
      .map((line) => line.slice("#   ".length));
    expect([page, worker]).toEqual(expected);
    // The meta tag's attribute writes each quote as `&#39;`.
    const html = readFileSync(join(out, "app", "index.html"), "utf8").replaceAll("&#39;", "'");
    expect(html.match(connect)).toEqual([page]);
  });
});
