import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatHlc, Projector, relateNodeStore } from "@commons/core";
import { importProject } from "@commons/core/snapshots";
import { Database } from "@relate/relate";
import { afterEach, describe, expect, it } from "vitest";
import { exportRlFile } from "./export.js";

const PROJECT = "billing-rewrite";
const CREATOR = "ana";
const START_MS = Date.UTC(2026, 11, 4);
const folders: string[] = [];

afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true })));
});

// Two events, written by hand so this package needs no core test helpers.
const EVENTS = [
  {
    v: 1,
    kind: "MemberAdded",
    project: PROJECT,
    author: "ana",
    hlc: formatHlc({ ms: START_MS, counter: 0, member: "ana" }),
    body: { member: "ana", name: "Ana" },
  },
  {
    v: 1,
    kind: "FactAdded",
    project: PROJECT,
    author: "ana",
    hlc: formatHlc({ ms: START_MS + 1, counter: 0, member: "ana" }),
    body: {
      text: "Stripe charges 2.9%",
      sources: [{ kind: "url", ref: "https://example.com/fees" }],
    },
  },
];

describe("exportRlFile", () => {
  it("exports a file that imports to an identical dump", async () => {
    const folder = await mkdtemp(join(tmpdir(), "commons-export-"));
    folders.push(folder);
    const livePath = join(folder, "live.rl");
    const exportPath = join(folder, "export.rl");

    const liveDb = Database.open(livePath);
    const live = await Projector.open(relateNodeStore(liveDb.connect()), {
      project: PROJECT,
      creator: CREATOR,
    });
    await live.apply(EVENTS);
    liveDb.checkpoint();
    await exportRlFile(livePath, exportPath);

    const exported = relateNodeStore(Database.open(exportPath).connect());
    const imported = await Projector.open(relateNodeStore(Database.open(":memory:").connect()), {
      project: PROJECT,
      creator: CREATOR,
    });
    const result = await importProject(exported, imported);
    expect(result.outcomes.filter((o) => o.status === "applied")).toHaveLength(EVENTS.length);
    expect(await imported.dump()).toBe(await live.dump());
  });

  it("refuses to overwrite a file", async () => {
    const folder = await mkdtemp(join(tmpdir(), "commons-export-"));
    folders.push(folder);
    await writeFile(join(folder, "a.rl"), "a");
    await writeFile(join(folder, "b.rl"), "b");
    await expect(exportRlFile(join(folder, "a.rl"), join(folder, "b.rl"))).rejects.toThrow(
      /EEXIST/,
    );
  });
});
