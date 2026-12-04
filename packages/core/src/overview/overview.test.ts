import { describe, expect, it } from "vitest";
import type { Projector } from "../projector.js";
import { TEST_EPOCH_MS, wasmMemoryStore } from "../test-support.js";
import { buildSummary } from "../workitems/summary.js";
import { openTestProject } from "../workitems/test-support.js";
import { allProjects, type OverviewItem, WEEK_MS } from "./overview.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const SOURCE = [{ kind: "file" as const, ref: "notes.md" }];
const NOW = TEST_EPOCH_MS + 10 * DAY_MS;

function row(item: OverviewItem): string {
  switch (item.kind) {
    case "blocked-task":
      return `${item.kind} ${item.projectName}: ${item.task.title} (${item.why ?? "no reason"})`;
    case "task-left-in-closed-work":
      return `${item.kind} ${item.projectName}: ${item.task.title} in ${item.workItem.title}`;
    case "decision-this-week":
      return `${item.kind} ${item.projectName}: ${item.decision.choice}`;
    case "stale-summary":
      return `${item.kind} ${item.projectName}: ${item.reasons.map((reason) => reason.kind).join(",")}`;
    case "open-work-item":
      return `${item.kind} ${item.projectName}: ${item.workItem.title} (${item.openTasks} open, ${item.blockedTasks} blocked)`;
  }
}

describe("the all-projects page", () => {
  it("orders items by urgency across three stores", async () => {
    // Billing: a blocked task, an old and a recent decision, and a stale summary.
    const billing = await openTestProject({ project: "billing", startMs: TEST_EPOCH_MS });
    const invoices = await billing.write("WorkItemOpened", { title: "Invoices" });
    const tax = await billing.write("TaskCreated", { title: "Tax rounding", workItem: invoices });
    await billing.write("TaskStatusChanged", {
      task: tax,
      status: "blocked",
      note: "waiting on finance",
    });
    const old = await billing.write("DecisionMade", { choice: "Render PDFs", reason: "cheap" });
    const fact = await billing.write("FactAdded", { text: "PDFs are slow", sources: SOURCE });
    const closedWork = await billing.write("WorkItemOpened", { title: "Spike" });
    await billing.write("WorkItemClosed", { workItem: closedWork, moves: [] });
    const summary = buildSummary(await billing.view());

    // Search, on the WebAssembly build: a task left in closed work, and a recent decision.
    const search = await openTestProject({
      project: "search",
      startMs: NOW - 2 * DAY_MS,
      store: wasmMemoryStore(),
    });
    const index = await search.write("WorkItemOpened", { title: "Index" });
    await search.write("TaskCreated", { title: "Reindex", workItem: index });
    await search.write("WorkItemClosed", { workItem: index, moves: [] });
    await search.write("DecisionMade", { choice: "Use BM25", reason: "simple" });

    // Docs: nothing urgent, one open work item.
    const docs = await openTestProject({ project: "docs", startMs: NOW - 30 * DAY_MS });
    const guide = await docs.write("WorkItemOpened", { title: "Guide" });
    const done = await docs.write("TaskCreated", { title: "Outline", workItem: guide });
    await docs.write("TaskStatusChanged", { task: done, status: "done" });
    await docs.write("TaskCreated", { title: "Draft", workItem: guide });

    // Billing, a day ago: supersede the old decision, so the summary is stale.
    const recent = await openTestProject({
      project: "billing",
      startMs: NOW - DAY_MS,
      store: billing.store,
    });
    await recent.write("DecisionMade", {
      choice: "Use Stripe invoices",
      reason: "PDFs took 4 days",
      supersedes: [old],
      basedOn: [fact],
    });

    const overview = await allProjects(
      [
        { project: "docs", name: "Docs", projector: docs.projector },
        { project: "search", name: "Search", projector: search.projector },
        { project: "billing", name: "Billing", projector: billing.projector, summaries: [summary] },
      ],
      NOW,
    );
    expect(overview.failures).toEqual([]);
    expect(overview.items.map(row)).toEqual([
      "blocked-task Billing: Tax rounding (waiting on finance)",
      "decision-this-week Billing: Use Stripe invoices",
      "decision-this-week Search: Use BM25",
      "task-left-in-closed-work Search: Reindex in Index",
      "stale-summary Billing: superseded",
      "open-work-item Billing: Invoices (1 open, 1 blocked)",
      "open-work-item Docs: Guide (1 open, 0 blocked)",
    ]);
    // The old decision is more than a week old.
    expect(NOW - TEST_EPOCH_MS).toBeGreaterThan(WEEK_MS);
  });

  it("leaves out a decision this week that was already replaced", async () => {
    const project = await openTestProject({ project: "p", startMs: NOW - DAY_MS });
    const first = await project.write("DecisionMade", { choice: "Postgres", reason: "known" });
    await project.write("DecisionMade", {
      choice: "SQLite",
      reason: "simpler",
      supersedes: [first],
    });
    const overview = await allProjects(
      [{ project: "p", name: "P", projector: project.projector }],
      NOW,
    );
    expect(overview.items.map(row)).toEqual(["decision-this-week P: SQLite"]);
  });

  it("still shows the other projects when one store fails", async () => {
    const good = await openTestProject({ project: "good" });
    await good.write("WorkItemOpened", { title: "Fine" });
    const broken = {
      workItems: () => Promise.reject(new Error("store is locked")),
      tasks: () => Promise.resolve([]),
      decisions: () => Promise.resolve([]),
      facts: () => Promise.resolve([]),
      disagreements: () => Promise.resolve({ contradictions: [] }),
    } as unknown as Projector;
    const overview = await allProjects(
      [
        { project: "broken", name: "Broken", projector: broken },
        { project: "good", name: "Good", projector: good.projector },
      ],
      NOW,
    );
    expect(overview.failures).toEqual([{ project: "broken", message: "store is locked" }]);
    expect(overview.items.map(row)).toEqual(["open-work-item Good: Fine (0 open, 0 blocked)"]);
  });
});
