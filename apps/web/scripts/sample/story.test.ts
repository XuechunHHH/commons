// The committed sample events match the story, and every event is valid.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Projector, parseEvent, relateNodeStore } from "@commons/core";
import { automaticUpdateProposal, boardCards, milestones } from "@commons/core/sources";
import { check } from "@commons/core/tools";
import { Database } from "@relate/relate";
import { describe, expect, it } from "vitest";
import { buildSampleFile, SAMPLE_CREATOR, SAMPLE_PROJECT_ID } from "./story";

const committed = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../../../../data/sample-events.json"),
    "utf8",
  ),
);

describe("data/sample-events.json", () => {
  it("matches the story. If not, run npm run sample -w apps/web", async () => {
    expect(committed).toEqual(await buildSampleFile());
  });

  it("holds four days of valid events of the sample project, in time order", () => {
    const events = committed.events.map(parseEvent);
    expect(events.every((event: { project: string }) => event.project === SAMPLE_PROJECT_ID)).toBe(
      true,
    );
    const ms = events.map((event: { hlc: string }) => Number(event.hlc.slice(0, 15)));
    expect([...ms].sort((a, b) => a - b)).toEqual(ms);
    expect(new Date(ms[0]).toISOString().slice(0, 10)).toBe("2026-12-07");
    expect(new Date(ms.at(-1)).toISOString().slice(0, 10)).toBe("2026-12-10");
  });
});

describe("the sample's sources", () => {
  it("put Commons tasks, GitHub items, and Notion rows on one board, linked to decisions", async () => {
    const projector = await Projector.open(relateNodeStore(Database.open(":memory:").connect()), {
      project: SAMPLE_PROJECT_ID,
      creator: SAMPLE_CREATOR,
    });
    const outcomes = (await projector.apply(committed.events)).outcomes;
    expect(outcomes.every((outcome) => outcome.status === "applied")).toBe(true);
    const items = await projector.sourceItems();
    expect(items.filter((item) => item.system === "github")).toHaveLength(9);
    expect(items.filter((item) => item.system === "notion")).toHaveLength(4);
    const cards = await boardCards(projector, Date.parse("2026-12-10T22:00:00Z"));
    expect(new Set(cards.map((card) => card.origin))).toEqual(
      new Set(["commons", "github", "notion"]),
    );
    // Each task linked to an item is one card, so no title shows twice.
    expect(cards).toHaveLength(13);
    expect(cards.filter((card) => card.linked !== null)).toHaveLength(5);
    expect(new Set(cards.map((card) => card.title)).size).toBe(cards.length);
    expect(cards.every((card) => card.title.split(" ").length <= 8)).toBe(true);
    // The PDF issue is closed by the Stripe decision that cites it.
    const decisions = await projector.decisions();
    const pdf = items.find((item) => item.title === "Finance needs a PDF attached to each invoice");
    expect(pdf?.decisions.map((id) => decisions.find((d) => d.id === id)?.choice)).toEqual([
      "Use Stripe invoices, not our own PDFs",
    ]);
    // A PR's closing refs link it to the issues it closes.
    const stripe = items.find((item) => item.title === "Create Stripe invoice items from usage");
    expect(stripe?.links).toHaveLength(1);
    const invoices = (await milestones(projector)).find((row) => row.title === "Invoices v1");
    expect(invoices?.status).toBe("open");
    expect(invoices?.total).toBeGreaterThan(invoices?.done ?? 0);
  });
});

describe("the sample's proposed updates", () => {
  it("are open, link their tasks, and are what Commons proposes when each task is done", async () => {
    const open = async (events: unknown[]) => {
      const projector = await Projector.open(relateNodeStore(Database.open(":memory:").connect()), {
        project: SAMPLE_PROJECT_ID,
        creator: SAMPLE_CREATOR,
      });
      await projector.apply(events);
      return projector;
    };
    const proposals = committed.events.filter(
      (event: { kind: string }) => event.kind === "UpdateProposed",
    );
    expect(proposals).toHaveLength(2);
    const views = await (await open(committed.events)).updateProposals();
    expect(views.map((view) => [view.system, view.state, view.change[0]?.op])).toEqual([
      ["github", "proposed", "set-state"],
      ["notion", "proposed", "set-status"],
    ]);
    // Without them, the automatic proposal for each done task is the same body.
    const before = await open(
      committed.events.filter((event: { kind: string }) => event.kind !== "UpdateProposed"),
    );
    for (const proposal of proposals) {
      const [task] = proposal.body.because;
      expect(
        await automaticUpdateProposal(before, { task, status: "done", author: proposal.author }),
      ).toEqual(proposal.body);
    }
  });
});

describe("the sample's check (LLD-14)", () => {
  it("flags exactly the Stripe decision, and shows the Dec 10 edit of GitHub issue #9", async () => {
    const store = relateNodeStore(Database.open(":memory:").connect());
    const projector = await Projector.open(store, {
      project: SAMPLE_PROJECT_ID,
      creator: SAMPLE_CREATOR,
    });
    await projector.apply(committed.events);
    const result = await check(store);
    expect(result.decisions).toBe(2);
    expect(result.flags).toEqual([
      {
        kind: "changed",
        decision: {
          id: expect.any(String),
          choice: "Use Stripe invoices, not our own PDFs",
          at: "2026-12-09T16:35:00.000Z",
          author: "Ana Ruiz",
          agent: "claude",
        },
        reason: "Rests on GitHub #9, which changed on Dec 10.",
        evidence: {
          id: expect.any(String),
          label: "GitHub #9: Finance needs a PDF attached to each invoice",
          used: "Finance's accounting system takes invoices only as PDF attachments. HTML email alone won't do.",
          now: "Finance needs a PDF attached to each invoice, and the PDF must show the VAT number.",
          changedAt: "2026-12-10T16:06:30Z",
          url: "https://github.com/commons-sample/billing/issues/9",
        },
      },
    ]);
    // As of the end of Dec 9, before finance's edit, the issue had already
    // closed after the decision, so the decision was flagged then too.
    const before = await check(store, { at: Date.parse("2026-12-09T23:59:00Z") });
    expect(before.flags.map((flag) => flag.evidence?.now)).toEqual([
      "Finance's accounting system takes invoices only as PDF attachments. HTML email alone won't do.",
    ]);
  });
});
