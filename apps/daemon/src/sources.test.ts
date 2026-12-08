// Agents use source items (LLD-10) through the existing tools: recall finds
// them, brief lists the open ones in current milestones, and decide and
// remember cite them by reference, refusing items the project hasn't imported.

import { formatHlc, parseEvent } from "@commons/core";
import { type SourceItemBody, sourceEntityId } from "@commons/core/sources";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolError } from "./memory.js";
import type { OpenProject } from "./open-project.js";
import { openTestProject, TEST_IDENTITY, TEST_NOW, TEST_PROJECT_ID } from "./test-support.js";

const REPO = "example-org/billing";

const MILESTONE: SourceItemBody = {
  system: "github",
  externalId: `${REPO}/milestone/2`,
  type: "milestone",
  url: `https://github.com/${REPO}/milestone/2`,
  title: "Invoices v1",
  status: "open",
  updatedAt: "2026-12-01T09:00:00Z",
  fields: { due: "2026-12-18" },
  via: "daemon",
};

function issue(number: number, title: string, overrides: Partial<SourceItemBody> = {}) {
  return {
    system: "github",
    externalId: `${REPO}#${number}`,
    type: "issue",
    url: `https://github.com/${REPO}/issues/${number}`,
    title,
    status: "open",
    updatedAt: "2026-12-01T10:00:00Z",
    via: "daemon",
    parent: MILESTONE.externalId,
    ...overrides,
  } satisfies SourceItemBody;
}

let project: OpenProject;
let counter = 0;

async function imported(body: SourceItemBody): Promise<void> {
  const event = parseEvent({
    v: 1,
    kind: "SourceItemSeen",
    project: TEST_PROJECT_ID,
    author: TEST_IDENTITY.memberId,
    hlc: formatHlc({ ms: TEST_NOW - 60_000, counter: counter++, member: TEST_IDENTITY.memberId }),
    body,
  });
  const [outcome] = (await project.projector.apply(event)).outcomes;
  expect(outcome?.status).toBe("applied");
}

beforeEach(async () => {
  project = await openTestProject();
  await imported(MILESTONE);
  await imported(
    issue(9, "Finance needs a PDF attached to each invoice", {
      excerpt: "Their accounting system takes invoices only as PDF attachments.",
      fields: { assignees: "ana" },
    }),
  );
  await imported(issue(10, "Closed already", { status: "closed", state: "closed" }));
});

afterEach(() => {
  project.checkpoint();
});

describe("source items in the agent tools", () => {
  it("recall finds an item by its title and excerpt", async () => {
    const found = await project.memory.recall("pdf accounting attachments");
    expect(found.items.rows.map((row) => [row.ref, row.title])).toEqual([
      [`github:${REPO}#9`, "Finance needs a PDF attached to each invoice"],
    ]);
    expect(found.items.rows[0]?.url).toBe(`https://github.com/${REPO}/issues/9`);
  });

  it("brief lists the open issues in the current milestone", async () => {
    const brief = await project.memory.brief("claude");
    expect(brief.open_items.rows.map((row) => [row.title, row.in, row.due])).toEqual([
      ["Finance needs a PDF attached to each invoice", "Invoices v1", "2026-12-18"],
    ]);
    // Imports are not changes the brief walks through: open_items carries them.
    expect(brief.changes.rows.some((row) => row.kind === "SourceItemSeen")).toBe(false);
  });

  it("decide cites an imported item by reference, and the decision links to it", async () => {
    const fact = await project.memory.remember("claude", {
      text: "Finance's system reads PDF attachments only",
      source: { kind: "other", ref: `github:${REPO}#9` },
      scope: "project",
    });
    const decision = await project.memory.decide("claude", {
      choice: "Use Stripe invoices",
      reason: "They attach a PDF, which finance needs",
      basedOn: [`github:${REPO}#9`, fact.id],
    });
    const item = await sourceEntityId(TEST_PROJECT_ID, "github", `${REPO}#9`);
    expect(decision.event.kind === "DecisionMade" && decision.event.body.basedOn).toEqual([
      item,
      fact.id,
    ]);
    const [view] = (await project.projector.sourceItems()).filter((row) => row.id === item);
    expect(view?.decisions).toEqual([decision.id]);
    expect(view?.facts).toEqual([fact.id]);
  });

  it("refuses a reference to an item the project hasn't imported, and names it", async () => {
    await expect(
      project.memory.decide("claude", {
        choice: "Ship",
        reason: "Because",
        basedOn: [`github:${REPO}#404`],
      }),
    ).rejects.toThrow(
      new ToolError(
        `No imported item is "github:${REPO}#404". Import it into the project first, or cite a fact instead.`,
      ),
    );
    await expect(
      project.memory.remember("claude", {
        text: "A fact",
        source: { kind: "other", ref: "notion:0f0f0f0f-0000-4000-8000-000000000000" },
      }),
    ).rejects.toThrow(/notion:0f0f0f0f-0000-4000-8000-000000000000/);
    await expect(
      project.memory.decide("claude", { choice: "Ship", reason: "Because", basedOn: ["nope"] }),
    ).rejects.toThrow(ToolError);
  });
});
