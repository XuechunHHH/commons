// The folder connector's mapper and import (LLD-10): titles from the first
// heading, relative links inside the folder, the secret scrub, the limits,
// no absolute path in any event, dedupe over a real Projector, and citing
// `folder:` refs.

import { describe, expect, it } from "vitest";
import { EventValidationError, MAX_EXCERPT_LENGTH } from "../events.js";
import { makeEvent, openTestProjector } from "../test-support.js";
import { SECRET_PLACEHOLDER } from "../tools/secrets.js";
import { recallSourceItems, resolveBasedOn, sourceCitationProblem } from "./agent.js";
import { MAX_IMPORT_DOCS } from "./budgets.js";
import {
  type FolderFile,
  firstHeading,
  folderDocExternalId,
  folderDocItem,
  folderLinks,
  importFolder,
  isFolderLabel,
  isFolderPath,
  isSkippedFolder,
  labelFromName,
} from "./folder.js";
import { parseSourceRef } from "./ids.js";
import type { ImportSink } from "./importer.js";
import type { SourceItemBody } from "./item.js";
import { prepareUpdateProposal } from "./updates.js";

const NOW = Date.UTC(2026, 11, 10, 12);
const EARLIER = Date.UTC(2026, 11, 1, 9);

function file(path: string, text: string, modifiedAt = EARLIER): FolderFile {
  return { path, text, modifiedAt };
}

/** A sink over a real Projector, so dedupe compares what the store has. */
async function projectSink() {
  const projector = await openTestProjector();
  const written: SourceItemBody[] = [];
  let counter = 0;
  const sink: ImportSink = {
    projected: (system, externalId) => projector.projectedSourceItem(system, externalId),
    skips: (system, externalId) => projector.skipsExternalId(system, externalId),
    write: async (body) => {
      let event: ReturnType<typeof makeEvent<"SourceItemSeen">>;
      try {
        event = makeEvent("SourceItemSeen", body, { ms: NOW, counter: counter++ });
      } catch (error) {
        if (error instanceof EventValidationError) {
          return "invalid";
        }
        throw error;
      }
      const [outcome] = (await projector.apply(event)).outcomes;
      expect(outcome?.status).toBe("applied");
      written.push(body);
      return "written";
    },
    projectEvents: async () => written.length,
  };
  return { projector, sink, written };
}

const FILES = [
  file("README.md", "# Team docs\n\nStart with [the ADR](adr/0001-relate.md)."),
  file(
    "adr/0001-relate.md",
    "# ADR 1: Use Relate\n\nSee [the index](../README.md), [itself](0001-relate.md), and [out](../../secret.md).",
  ),
  file("notes/meeting notes.md", "No heading here, just text."),
];

describe("the folder mapper", () => {
  it("takes the first # heading outside code blocks as the title, else the file name", () => {
    expect(firstHeading("```\n# not this\n```\n\n## Sub\n# Real title #\n")).toBe("Real title");
    expect(firstHeading("plain text")).toBeNull();
    const paths = new Set(FILES.map((entry) => entry.path));
    expect(folderDocItem("docs", FILES[0] as FolderFile, paths)?.title).toBe("Team docs");
    expect(folderDocItem("docs", FILES[2] as FolderFile, paths)?.title).toBe("meeting notes.md");
  });

  it("maps a file to a doc item with no url, its path in the external ID, and the folder as parent", () => {
    const paths = new Set(FILES.map((entry) => entry.path));
    const item = folderDocItem("docs", FILES[1] as FolderFile, paths);
    expect(item).toEqual({
      system: "folder",
      externalId: "docs/adr/0001-relate.md",
      type: "doc",
      title: "ADR 1: Use Relate",
      status: "open",
      updatedAt: new Date(EARLIER).toISOString(),
      excerpt: (FILES[1] as FolderFile).text,
      parent: "docs",
      links: ["docs/README.md"],
      via: "daemon",
    });
    // A space in a path is percent-encoded, so the reference reads back as one item.
    const spaced = folderDocItem("docs", FILES[2] as FolderFile, paths);
    expect(spaced?.externalId).toBe("docs/notes/meeting%20notes.md");
    expect(parseSourceRef(`folder:${spaced?.externalId}`)).toEqual({
      system: "folder",
      externalId: "docs/notes/meeting%20notes.md",
    });
  });

  it("keeps only relative links to other files in the folder", () => {
    const paths = new Set(["a.md", "sub/b.md", "sub/c d.md"]);
    const text = [
      "[b](sub/b.md#part) [c](<sub/c d.md>) [c2](sub/c%20d.md) [self](a.md)",
      "[web](https://example.com/x.md) [file](file:///etc/x.md) [abs](/etc/passwd.md)",
      "[up](../a.md) [missing](sub/none.md) ![img](sub/b.md)",
      "```",
      "[fenced](a.md)",
      "```",
    ].join("\n");
    expect(folderLinks(text, "a.md", paths)).toEqual(["sub/b.md", "sub/c d.md"]);
    expect(folderLinks("[back](../a.md) [deep](../../a.md)", "sub/b.md", paths)).toEqual(["a.md"]);
  });

  it("refuses paths and labels that could leave the folder or hide in a reference", () => {
    for (const bad of [
      "/etc/x.md",
      "../x.md",
      "a/../x.md",
      "./x.md",
      "a//x.md",
      ".hidden/x.md",
      "node_modules/x.md",
      "a\\x.md",
      "x.txt",
      "",
    ]) {
      expect(isFolderPath(bad), bad).toBe(false);
      expect(folderDocItem("docs", file(bad, "# x"), new Set())).toBeNull();
    }
    expect(isFolderPath("a/b c/x.markdown")).toBe(true);
    // A bidi override could make a citation read as another file.
    expect(isFolderPath("a/\u202Egpj.md")).toBe(false);
    // A path that looks like a secret stays out, since the scrub covers only the text.
    expect(folderDocItem("docs", file(`ghp_${"a".repeat(36)}.md`, "# x"), new Set())).toBeNull();
    for (const bad of ["", ".", "..", ".git", "a/b", "a b", "a\\b", "50%", "x".repeat(65)]) {
      expect(isFolderLabel(bad), bad).toBe(false);
    }
    expect(labelFromName("Team notes")).toBe("Team-notes");
    expect(labelFromName(".obsidian")).toBe("obsidian");
    expect(labelFromName("")).toBeNull();
    expect(isSkippedFolder(".git")).toBe(true);
    expect(isSkippedFolder("node_modules")).toBe(true);
    expect(isSkippedFolder("docs")).toBe(false);
    expect(folderDocExternalId("docs", "100%.md")).toBe("docs/100%25.md");
  });
});

describe("importFolder", () => {
  it("writes the folder and each file, with no absolute path, and scrubs secrets", async () => {
    const { sink, written } = await projectSink();
    const secret = `ghp_${"a".repeat(36)}`;
    const report = await importFolder({
      label: "docs",
      modifiedAt: EARLIER,
      files: [...FILES, file("keys.md", `# Keys\n\ntoken: ${secret}\n${"x".repeat(5000)}`)],
      sink,
    });
    expect(report).toMatchObject({ written: 5, unchanged: 0, invalid: 0, stopped: null });
    expect(report.secretsRemoved).toBe(1);
    expect(written.map((body) => body.externalId)).toEqual([
      "docs",
      "docs/README.md",
      "docs/adr/0001-relate.md",
      "docs/notes/meeting%20notes.md",
      "docs/keys.md",
    ]);
    const keys = written.at(-1) as SourceItemBody;
    expect(keys.excerpt).toContain(SECRET_PLACEHOLDER);
    expect(keys.excerpt).not.toContain(secret);
    expect(keys.excerpt?.length).toBe(MAX_EXCERPT_LENGTH);
    for (const body of written) {
      expect(body.url).toBeUndefined();
      expect(JSON.stringify(body)).not.toMatch(/"\/|[A-Za-z]:\\\\|\/Users\/|\/home\//);
    }
  });

  it("writes nothing on a second run, and one item for an edited file", async () => {
    const { sink, written } = await projectSink();
    const options = { label: "docs", modifiedAt: EARLIER, files: FILES, sink };
    expect((await importFolder(options)).written).toBe(4);
    const again = await importFolder(options);
    expect(again).toMatchObject({ written: 0, unchanged: 4 });
    const edited = FILES.map((entry) =>
      entry.path === "README.md" ? file(entry.path, "# Team docs, v2", EARLIER + 60_000) : entry,
    );
    const third = await importFolder({ ...options, files: edited });
    expect(third).toMatchObject({ written: 1, unchanged: 3 });
    expect(written.at(-1)?.title).toBe("Team docs, v2");
  });

  it("reads at most MAX_IMPORT_DOCS files", async () => {
    const { sink } = await projectSink();
    const many = Array.from({ length: MAX_IMPORT_DOCS + 5 }, (_, index) =>
      file(`n/${String(index).padStart(4, "0")}.md`, `# Note ${index}`),
    );
    const report = await importFolder({ label: "notes", modifiedAt: EARLIER, files: many, sink });
    expect(report.written).toBe(MAX_IMPORT_DOCS + 1);
  });

  it("the event refuses a folder item with a url, a type other than doc, and a proposed update", async () => {
    const base = {
      system: "folder",
      externalId: "docs/a.md",
      type: "doc",
      title: "A",
      status: "open",
      updatedAt: new Date(EARLIER).toISOString(),
      via: "daemon",
    } as const;
    expect(() => makeEvent("SourceItemSeen", base, { ms: NOW })).not.toThrow();
    expect(() =>
      makeEvent("SourceItemSeen", { ...base, url: "https://github.com/a/b" }, { ms: NOW }),
    ).toThrow(EventValidationError);
    expect(() => makeEvent("SourceItemSeen", { ...base, type: "issue" }, { ms: NOW })).toThrow(
      EventValidationError,
    );
    // A web system still needs its url.
    expect(() => makeEvent("SourceItemSeen", { ...base, system: "github" }, { ms: NOW })).toThrow(
      EventValidationError,
    );
  });
});

describe("agents and folder items", () => {
  it("cite folder: refs, refuse an unknown one, recall them, and propose no updates", async () => {
    const { projector, sink } = await projectSink();
    await importFolder({ label: "docs", modifiedAt: EARLIER, files: FILES, sink });
    const cited = await resolveBasedOn(projector, ["folder:docs/adr/0001-relate.md"]);
    expect(cited.ok).toBe(true);
    expect(cited.ok && cited.items.length).toBe(1);
    const unknown = await resolveBasedOn(projector, ["folder:docs/none.md"]);
    expect(unknown.ok).toBe(false);
    expect(await sourceCitationProblem(projector, "folder:docs/README.md")).toBeNull();
    expect(await sourceCitationProblem(projector, "folder:docs/none.md")).not.toBeNull();
    const recalled = await recallSourceItems(projector, ["relate"], NOW);
    const adr = recalled.find((row) => row.ref === "folder:docs/adr/0001-relate.md");
    expect(adr).toMatchObject({ system: "folder", type: "doc", url: null });
    const proposal = await prepareUpdateProposal(projector, {
      target: "folder:docs/README.md",
      change: [{ op: "comment", text: "hello" }],
      reason: "test",
    });
    expect(proposal.ok).toBe(false);
  });
});
