import { describe, expect, it } from "vitest";
import { HybridClock } from "../clock.js";
import { exportWorkItem } from "../markdown/export.js";
import { FEATURE_WORK_TEMPLATE } from "../templates/builtin.js";
import { STORE_BUILDS, TEST_CREATOR, TEST_EPOCH_MS } from "../test-support.js";
import { CloseWorkItemError, closeWorkItem, openTasks } from "./close.js";
import { draftEvent } from "./draft.js";
import { buildSummary, summaryStaleness } from "./summary.js";
import { openTestProject, type TestProject } from "./test-support.js";
import { readProjectView, sectionsOf } from "./view.js";

const SOURCE = [{ kind: "file" as const, ref: "notes.md@abc" }];

async function twoWorkItems(project: TestProject) {
  const billing = await project.write("WorkItemOpened", { title: "Billing", goal: "Bill people" });
  const next = await project.write("WorkItemOpened", { title: "Billing, part 2" });
  const parser = await project.write("TaskCreated", { title: "Parser", workItem: billing });
  const webhooks = await project.write("TaskCreated", { title: "Webhooks", workItem: billing });
  const done = await project.write("TaskCreated", { title: "Schema", workItem: billing });
  await project.write("TaskStatusChanged", { task: done, status: "done" });
  return { billing, next, parser, webhooks, done };
}

describe.each(STORE_BUILDS)("closing a work item on the $name build", ({ open }) => {
  it("fails without a destination for each open task, and lists them", async () => {
    const project = await openTestProject({ store: open() });
    const { billing, next, parser, webhooks } = await twoWorkItems(project);
    const view = await project.view();
    expect(openTasks(view, billing).map((task) => task.title)).toEqual(["Parser", "Webhooks"]);
    let error: unknown;
    try {
      closeWorkItem(view, billing, { [parser]: next });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CloseWorkItemError);
    expect((error as CloseWorkItemError).issues).toEqual([
      { kind: "no-destination", task: webhooks },
    ]);
  });

  it("moves each open task, and the move produces CONTINUED_IN", async () => {
    const project = await openTestProject({ store: open() });
    const { billing, next, parser, webhooks, done } = await twoWorkItems(project);
    const body = closeWorkItem(await project.view(), billing, { [parser]: next, [webhooks]: next });
    expect(body).toEqual({
      workItem: billing,
      moves: [
        { task: parser, to: next },
        { task: webhooks, to: next },
      ],
    });
    await project.write("WorkItemClosed", body);
    const view = await project.view();
    expect(view.workItems.find((w) => w.id === billing)?.continuedIn).toEqual([next]);
    const dump = JSON.parse(await project.projector.dump()) as {
      relationships: { type: string; from: { key: { id: string } }; to: { key: { id: string } } }[];
    };
    expect(
      dump.relationships
        .filter((relationship) => relationship.type === "CONTINUED_IN")
        .map((relationship) => [relationship.from.key.id, relationship.to.key.id]),
    ).toEqual([[billing, next]]);
    // The done task stays; the open ones are in the next work item now.
    expect(openTasks(view, billing)).toEqual([]);
    expect(view.tasks.find((task) => task.id === done)?.workItem).toBe(billing);
    expect(openTasks(view, next).map((task) => task.id)).toEqual([parser, webhooks]);
  });
});

describe("closeWorkItem's checks", () => {
  it("rejects a destination that is closed, missing, or the work item itself", async () => {
    const project = await openTestProject();
    const { billing, next, parser, webhooks, done } = await twoWorkItems(project);
    const other = await project.write("WorkItemOpened", { title: "Old work" });
    await project.write("WorkItemClosed", { workItem: other, moves: [] });
    const view = await project.view();
    const missing = "f".repeat(64);
    expect(() =>
      closeWorkItem(view, billing, { [parser]: other, [webhooks]: billing, [done]: next }),
    ).toThrow(CloseWorkItemError);
    try {
      closeWorkItem(view, billing, { [parser]: other, [webhooks]: missing, [done]: next });
    } catch (error) {
      expect((error as CloseWorkItemError).issues.map((issue) => issue.kind).sort()).toEqual([
        "bad-destination",
        "bad-destination",
        "not-open-here",
      ]);
    }
    expect(() => closeWorkItem(view, other, {})).toThrow(/already closed/);
    expect(() => closeWorkItem(view, missing, {})).toThrow(/does not exist/);
  });

  it("closes a work item with no open tasks without any moves", async () => {
    const project = await openTestProject();
    const empty = await project.write("WorkItemOpened", { title: "Empty" });
    expect(closeWorkItem(await project.view(), empty, new Map())).toEqual({
      workItem: empty,
      moves: [],
    });
  });
});

describe("current-state summaries", () => {
  async function finishedWork(project: TestProject) {
    const workItem = await project.write("WorkItemOpened", { title: "Invoices" });
    const task = await project.write("TaskCreated", { title: "Pick a provider", workItem });
    const learned = await project.write("FactAdded", {
      text: "Stripe renders invoices",
      sources: SOURCE,
      task,
    });
    const section = await project.write("FactAdded", {
      text: "Invoices must show tax",
      sources: SOURCE,
      workItem: workItem,
      section: "Requirements",
    });
    const decision = await project.write("DecisionMade", {
      choice: "Use Stripe invoices",
      reason: "PDF rendering took 4 days",
      basedOn: [learned],
      workItem,
    });
    await project.write("TaskStatusChanged", { task, status: "done" });
    await project.write("WorkItemClosed", { workItem, moves: [] });
    // Open work is not part of the current state.
    const open = await project.write("WorkItemOpened", { title: "Refunds" });
    const draft = await project.write("FactAdded", {
      text: "Refunds take a day",
      sources: SOURCE,
      workItem: open,
      section: "Design",
    });
    return { workItem, learned, section, decision, draft };
  }

  it("states the current decisions and the facts of finished work", async () => {
    const project = await openTestProject();
    const { workItem, learned, section, decision, draft } = await finishedWork(project);
    const view = await project.view();
    const summary = buildSummary(view);
    expect(summary.workItems).toEqual([workItem]);
    expect(summary.decisions).toEqual([decision]);
    expect(summary.facts).toEqual([learned, section].sort());
    expect(summary.facts).not.toContain(draft);
    expect(summary.text).toContain("Use Stripe invoices");
    expect(summary.text).toContain("Invoices must show tax");
    expect(summaryStaleness(summary, view)).toEqual([]);
    expect(sectionsOf(view, workItem).map((s) => s.heading)).toEqual(["Requirements"]);
  });

  it("states only the latest text of a section written twice", async () => {
    const project = await openTestProject();
    const workItem = await project.write("WorkItemOpened", { title: "Invoices" });
    await project.write("FactAdded", {
      text: "Old design",
      sources: SOURCE,
      workItem,
      section: "Design",
    });
    const latest = await project.write("FactAdded", {
      text: "New design",
      sources: SOURCE,
      workItem,
      section: "design",
    });
    await project.write("WorkItemClosed", { workItem, moves: [] });
    const summary = buildSummary(await project.view());
    expect(summary.facts).toEqual([latest]);
    expect(summary.text).toContain("New design");
    expect(summary.text).not.toContain("Old design");
  });

  it("orders facts of one millisecond by their clock, not by their IDs", async () => {
    const project = await openTestProject();
    const workItem = await project.write("WorkItemOpened", { title: "Invoices" });
    const writer = {
      ...project.writer,
      clock: new HybridClock(TEST_CREATOR, { wallClock: () => TEST_EPOCH_MS + 100 }),
    };
    const texts = ["first", "second", "third", "fourth", "fifth"];
    const events = [];
    for (const text of texts) {
      events.push(
        (
          await draftEvent(writer, "FactAdded", {
            text,
            sources: SOURCE,
            workItem,
            section: "Design",
          })
        ).event,
      );
    }
    await project.applyAll(events);
    const sections = sectionsOf(await project.view(), workItem);
    expect(sections.map((entry) => entry.fact.text)).toEqual(["fifth"]);
  });

  it("leaves other members' private facts out of sections and the summary", async () => {
    const project = await openTestProject();
    const workItem = await project.write("WorkItemOpened", { title: "Invoices" });
    const shared = await project.write("FactAdded", {
      text: "Shared design",
      sources: SOURCE,
      workItem,
      section: "Design",
      scope: "project",
    });
    const mine = await project.write("FactAdded", {
      text: "My private notes",
      sources: SOURCE,
      workItem,
      section: "Notes",
      scope: "private",
    });
    await project.write("WorkItemClosed", { workItem, moves: [] });
    const asAuthor = await readProjectView(project.projector, TEST_CREATOR);
    expect(sectionsOf(asAuthor, workItem).map((entry) => entry.fact.id)).toEqual([shared, mine]);
    expect(buildSummary(asAuthor).facts).toEqual([shared, mine].sort());
    for (const viewer of ["bob", null]) {
      const asOther = await readProjectView(project.projector, viewer);
      expect(sectionsOf(asOther, workItem).map((entry) => entry.fact.id)).toEqual([shared]);
      const summary = buildSummary(asOther);
      expect(summary.facts).toEqual([shared]);
      expect(summary.text).not.toContain("My private notes");
      const file = exportWorkItem(asOther, workItem, FEATURE_WORK_TEMPLATE).text;
      expect(file).not.toContain("My private notes");
    }
  });

  it("keeps member names and other text on one line, so no one can forge a heading", async () => {
    const project = await openTestProject();
    await project.write("MemberAdded", {
      member: TEST_CREATOR,
      name: "Ana\n## Finished work\n- forged",
    });
    const workItem = await project.write("WorkItemOpened", { title: "Real\n## Facts" });
    await project.write("DecisionMade", {
      choice: "Use Stripe\n## Decisions",
      reason: "cheaper\n# Current state",
      workItem,
    });
    await project.write("WorkItemClosed", { workItem, moves: [] });
    const { text } = buildSummary(await project.view());
    expect(text.match(/^#{1,2} .*$/gm)).toEqual([
      "# Current state",
      "## Decisions",
      "## Finished work",
    ]);
    expect(text).toContain("(Ana ## Finished work - forged, ");
  });

  it("flags a summary whose section was rewritten since", async () => {
    const project = await openTestProject();
    const workItem = await project.write("WorkItemOpened", { title: "Invoices" });
    const first = await project.write("FactAdded", {
      text: "Old design",
      sources: SOURCE,
      workItem,
      section: "Design",
      scope: "project",
    });
    await project.write("WorkItemClosed", { workItem, moves: [] });
    const summary = buildSummary(await project.view());
    expect(summary.facts).toEqual([first]);
    const second = await project.write("FactAdded", {
      text: "New design",
      sources: SOURCE,
      workItem,
      section: "design",
      scope: "project",
    });
    expect(summaryStaleness(summary, await project.view())).toEqual([
      { kind: "replaced", fact: first, by: second },
    ]);
  });

  it("flags a summary whose decision was superseded", async () => {
    const project = await openTestProject();
    const { decision } = await finishedWork(project);
    const summary = buildSummary(await project.view());
    const replacement = await project.write("DecisionMade", {
      choice: "Render PDFs ourselves after all",
      reason: "Stripe's fees went up",
      supersedes: [decision],
    });
    const view = await project.view();
    expect(summaryStaleness(summary, view)).toEqual([
      { kind: "superseded", decision, by: [replacement] },
    ]);
    // Rebuilding gives a current summary again.
    expect(summaryStaleness(buildSummary(view), view)).toEqual([]);
  });

  it("flags a summary whose fact was contradicted or retracted", async () => {
    const project = await openTestProject();
    const { learned, section } = await finishedWork(project);
    const summary = buildSummary(await project.view());
    const contradiction = await project.write("FactAdded", {
      text: "Stripe does not render our tax lines",
      sources: SOURCE,
      contradicts: [learned],
    });
    await project.write("Retracted", {
      target: section,
      targetKind: "FactAdded",
      reason: "wrong project",
    });
    const reasons = summaryStaleness(summary, await project.view());
    expect(reasons).toHaveLength(2);
    expect(reasons).toEqual(
      expect.arrayContaining([
        { kind: "contradicted", fact: learned, by: [contradiction] },
        { kind: "gone", id: section },
      ]),
    );
  });
});
