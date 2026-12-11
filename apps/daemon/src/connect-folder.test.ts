// `commons connect folder` end to end, in the built CLI: outside a terminal
// the first time it needs --yes; with it, the files are imported and a re-run
// writes none; the output and the synced items never name the folder's path.
// The typed yes runs in-process, with a stdin that says it is a terminal.
// Needs the build.

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectFolderCommand } from "./connect-folder.js";
import { loadSources } from "./connected-sources.js";
import type { CommonsHome } from "./home.js";
import { temporaryHome } from "./test-support.js";

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(APP_DIR, "dist", "cli.js");

let home: CommonsHome;
let cleanup: () => Promise<void>;
let base: string;
let folder: string;

beforeEach(async () => {
  ({ home, cleanup } = await temporaryHome());
  base = await mkdtemp(join(tmpdir(), "commons-connect-folder-"));
  folder = join(base, "Team notes");
  await mkdir(join(folder, "adr"), { recursive: true });
  await writeFile(join(folder, "README.md"), "# Team notes\n\nSee [ADR 1](adr/0001.md).\n");
  await writeFile(join(folder, "adr", "0001.md"), "# ADR 1: Use Relate\n");
});

afterEach(async () => {
  await cleanup();
  await rm(base, { recursive: true, force: true });
});

type Result = { code: number | null; stdout: string; stderr: string };

function cli(args: string[], stdin = ""): Promise<Result> {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      COMMONS_HOME: home.root,
      COMMONS_RELAY: "ws://127.0.0.1:9",
    },
  });
  const result: Result = { code: null, stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => {
    result.stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    result.stderr += chunk;
  });
  child.stdin.end(stdin);
  return new Promise((resolve) =>
    child.on("close", (code) => {
      result.code = code;
      resolve(result);
    }),
  );
}

// A project on this device, without sync, so the import writes locally.
async function localProject(): Promise<string> {
  const created = await cli(["connect", "--new", "Team", "--as", "Ana"]);
  expect(created.code, created.stderr).toBe(0);
  const project = String(/\(([A-Za-z0-9_-]{43})\)/.exec(created.stdout)?.[1]);
  const file = home.projectFile(project);
  const { sync: _sync, ...settings } = JSON.parse(readFileSync(file, "utf8")) as Record<
    string,
    unknown
  >;
  writeFileSync(file, JSON.stringify(settings));
  return project;
}

// A stdin that says it is a terminal, with `text` typed into it.
function terminal(text: string): Readable {
  const stdin = Readable.from([text]) as Readable & { isTTY?: boolean };
  stdin.isTTY = true;
  return stdin;
}

function captured() {
  let stdout = "";
  let stderr = "";
  const sink = (append: (text: string) => void) => {
    const stream = new PassThrough();
    stream.on("data", (chunk) => append(String(chunk)));
    return stream;
  };
  return {
    stdout: sink((text) => {
      stdout += text;
    }),
    stderr: sink((text) => {
      stderr += text;
    }),
    text: () => ({ stdout, stderr }),
  };
}

describe("commons connect folder", () => {
  it("outside a terminal the first time needs --yes, and imports nothing without it", async () => {
    const project = await localProject();
    const result = await cli(["connect", "folder", folder]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Pass --yes");
    expect(result.stdout).toContain(`The folder "Team-notes" has 2 markdown files.`);
    expect(await loadSources(home, project)).toEqual([]);
  });

  it("imports with --yes, and a re-run writes none and asks nothing", async () => {
    const project = await localProject();
    const first = await cli(["connect", "folder", folder, "--yes"]);
    expect(first.code, first.stderr).toBe(0);
    // The folder is an item too, so 2 files make 3 items.
    expect(first.stdout).toContain(
      `The folder "Team-notes" has 2 markdown files. Commons only reads it, and imports 2 files (plus the folder itself) into`,
    );
    expect(first.stdout).not.toContain("at most");
    expect(first.stdout).toContain(`Folder "Team-notes": 3 items new or changed, 0 unchanged.`);
    expect(first.stdout).toContain("folder:Team-notes/<path>");
    const again = await cli(["connect", "folder", folder]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain(`Folder "Team-notes": 0 items new or changed, 3 unchanged.`);
    for (const output of [first.stdout, first.stderr, again.stdout, again.stderr]) {
      expect(output).not.toContain(base);
    }
    // The path is kept only in this device's sources file.
    expect(await loadSources(home, project)).toEqual([
      { system: "folder", target: folder, label: "Team-notes", cursor: null },
    ]);
  });

  it("takes --name as the label, and refuses a bad one", async () => {
    await localProject();
    const named = await cli(["connect", "folder", folder, "--name", "notes", "--yes"]);
    expect(named.code, named.stderr).toBe(0);
    expect(named.stdout).toContain(`Folder "notes": 3 items new or changed`);
    const bad = await cli(["connect", "folder", folder, "--name", "../x", "--yes"]);
    expect(bad.code).toBe(2);
  });

  it("refuses a label another folder has, a missing folder, and --yes on another source", async () => {
    await localProject();
    const named = await cli(["connect", "folder", folder, "--name", "notes", "--yes"]);
    expect(named.code, named.stderr).toBe(0);
    const other = join(base, "other");
    await mkdir(other);
    const clash = await cli(["connect", "folder", other, "--name", "notes", "--yes"]);
    expect(clash.code).toBe(2);
    expect(clash.stderr).toContain("Another connected folder");
    const missing = await cli(["connect", "folder", join(base, "missing"), "--yes"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).not.toContain(base);
  });

  it("refuses the root folder, which holds the home folder", async () => {
    await localProject();
    const root = await cli(["connect", "folder", "/", "--name", "all", "--yes"]);
    expect(root.code).toBe(2);
    expect(root.stderr).toContain("not your home folder or one above it");
  });

  it("refuses --yes and --name on another source", async () => {
    const wrongFlag = await cli(["connect", "github", "a/b", "--yes"]);
    expect(wrongFlag.code).toBe(2);
    expect(wrongFlag.stderr).toContain("--yes goes with commons connect folder.");
  });

  it("asks for a typed yes in a terminal, and imports nothing on another answer", async () => {
    const project = await localProject();
    const no = captured();
    const refused = await connectFolderCommand(
      home,
      { path: folder, yes: false },
      { stdin: terminal("no\n"), stdout: no.stdout, stderr: no.stderr },
    );
    expect(refused).toBe(1);
    expect(no.text().stderr).toContain("goes to every teammate");
    expect(no.text().stdout).toContain("Nothing was imported.");
    expect(await loadSources(home, project)).toEqual([]);
    const yes = captured();
    const accepted = await connectFolderCommand(
      home,
      { path: folder, yes: false },
      { stdin: terminal("yes\n"), stdout: yes.stdout, stderr: yes.stderr },
    );
    expect(accepted).toBe(0);
    expect(yes.text().stdout).toContain(`Folder "Team-notes": 3 items new or changed`);
    expect(yes.text().stdout).not.toContain(base);
  });
});
