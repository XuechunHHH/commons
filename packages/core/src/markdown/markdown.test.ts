import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HybridClock } from "../clock.js";
import { TASK_STATUSES, type TaskStatus } from "../events.js";
import { FEATURE_WORK_TEMPLATE, RESEARCH_TEMPLATE, SIMPLE_TEMPLATE } from "../templates/builtin.js";
import { parseTemplate } from "../templates/template.js";
import { closeWorkItem } from "../workitems/close.js";
import { openTestProject, TEST_SOURCE, type TestProject } from "../workitems/test-support.js";
import { exportProject, exportWorkItem } from "./export.js";
import { escapeLine, normalizeText, unescapeLine } from "./format.js";
import { importWorkItem } from "./import.js";
import { MarkdownImportError, parseWorkItem } from "./parse.js";

const FILE_SOURCE = { kind: "file", ref: "work/billing.md@0123abc" };
const NOTES_SOURCE = { kind: "file", ref: "notes/search.md" };

async function section(project: TestProject, workItem: string, heading: string, text: string) {
  return project.write("FactAdded", {
    text,
    sources: [{ kind: "file", ref: "seed" }],
    workItem,
    section: heading,
    scope: "project",
  });
}

async function billingProject() {
  const project = await openTestProject();
  const workItem = await project.write("WorkItemOpened", {
    title: "Billing rewrite",
    goal: "Bill customers monthly.\n# not a title",
  });
  const requirements = await section(
    project,
    workItem,
    "Requirements",
    "Invoices show tax.\n## Not a heading",
  );
  const risks = await section(project, workItem, "Risks", "Stripe fees may rise.");
  const parser = await project.write("TaskCreated", { title: "Parser speed", workItem });
  const tax = await project.write("TaskCreated", { title: "Tax rounding", workItem });
  const taxStatus = await project.write("TaskStatusChanged", {
    task: tax,
    status: "blocked",
    note: "waiting on finance",
  });
  const webhooks = await project.write("TaskCreated", { title: "Webhook retries", workItem });
  const webhooksStatus = await project.write("TaskStatusChanged", {
    task: webhooks,
    status: "done",
  });
  const pdfs = await project.write("DecisionMade", {
    choice: "Render PDFs ourselves",
    reason: "No vendor needed",
    workItem,
  });
  const stripe = await project.write("DecisionMade", {
    choice: "Use Stripe invoices",
    reason: "PDF rendering took 4 days,\nand Stripe has it",
    supersedes: [pdfs],
    workItem,
  });
  return {
    project,
    workItem,
    requirements,
    risks,
    parser,
    tax,
    taxStatus,
    webhooks,
    webhooksStatus,
    pdfs,
    stripe,
  };
}

describe("markdown export", () => {
  it("writes sections, decisions with author, date, reason, and replaced decision, and a checklist", async () => {
    const b = await billingProject();
    const { project, workItem, parser, tax, webhooks, stripe, pdfs } = b;
    const file = exportWorkItem(await project.view(), workItem, FEATURE_WORK_TEMPLATE);
    expect(file.path).toBe(`2026-12-04-billing-rewrite-${workItem.slice(0, 8)}.md`);
    expect(file.warnings).toEqual([]);
    expect(file.text).toBe(
      [
        `<!-- commons:work-item id=${workItem} status=open named=${workItem} format=2 -->`,
        "# Billing rewrite",
        "",
        "Bill customers monthly.",
        "\\# not a title",
        "",
        "## Requirements",
        `<!-- commons:section fact=${b.requirements} -->`,
        "",
        "Invoices show tax.",
        "\\## Not a heading",
        "",
        "## Design",
        "",
        "## Tasks",
        "",
        "- [ ] Parser speed",
        `  <!-- commons:task id=${parser} seen=${parser} named=${parser} -->`,
        "- [ ] Tax rounding",
        "  - blocked: waiting on finance",
        `  <!-- commons:task id=${tax} seen=${b.taxStatus} named=${tax} -->`,
        "- [x] Webhook retries",
        `  <!-- commons:task id=${webhooks} seen=${b.webhooksStatus} named=${webhooks} -->`,
        "",
        "## Decisions",
        "",
        "- Render PDFs ourselves",
        "  - by: ana",
        "  - date: 2026-12-04",
        "  - reason: No vendor needed",
        "  - replaced: no longer current, see the decisions that replace it",
        `  <!-- commons:decision id=${pdfs} -->`,
        "- Use Stripe invoices",
        "  - by: ana",
        "  - date: 2026-12-04",
        "  - reason: PDF rendering took 4 days,",
        "    and Stripe has it",
        "  - replaces: Render PDFs ourselves (2026-12-04)",
        `  <!-- commons:decision id=${stripe} supersedes=${pdfs} -->`,
        "",
        "## Risks",
        `<!-- commons:section fact=${b.risks} -->`,
        "",
        "Stripe fees may rise.",
        "",
      ].join("\n"),
    );
  });

  it("names each file by date, slug, and ID, so no other work item changes it", async () => {
    const project = await openTestProject();
    const a = await project.write("WorkItemOpened", { title: "Équipe: 计划!" });
    const before = exportProject(await project.view(), SIMPLE_TEMPLATE).map((file) => file.path);
    const b = await project.write("WorkItemOpened", { title: "Équipe 计划" });
    const bang = await project.write("WorkItemOpened", { title: "!!!" });
    const files = exportProject(await project.view(), SIMPLE_TEMPLATE);
    expect(before).toEqual([`2026-12-04-equipe-计划-${a.slice(0, 8)}.md`]);
    expect(files.map((file) => file.path)).toEqual([
      `2026-12-04-equipe-计划-${a.slice(0, 8)}.md`,
      `2026-12-04-equipe-计划-${b.slice(0, 8)}.md`,
      `2026-12-04-${bang.slice(0, 8)}.md`,
    ]);
  });
});

describe("markdown import", () => {
  it("makes no events for a file that was just exported", async () => {
    const { project, workItem } = await billingProject();
    const view = await project.view();
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE);
    const result = await importWorkItem(file.text, view, project.writer, TEST_SOURCE);
    expect(result).toEqual({ workItem, events: [], warnings: [] });
  });

  it("turns edits into events, keeping history, with the file and commit as the source", async () => {
    const { project, workItem, parser, stripe } = await billingProject();
    const view = await project.view();
    const exported = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    const edited = exported
      .replace("- [ ] Parser speed", "- [x] Parser speed")
      .replace("## Design\n", "## Design\n\nUse a queue.\n")
      .replace(
        "  - reason: PDF rendering took 4 days,\n    and Stripe has it",
        "  - reason: It is cheaper",
      )
      .replace(
        "## Decisions\n",
        "## Decisions\n\n- Retry webhooks 5 times\n  - reason: Stripe retries 3\n",
      )
      .replace("## Risks", "## Questions\n\nWho owns tax?\n\n## Risks");
    const result = await importWorkItem(edited, view, project.writer, TEST_SOURCE);
    expect(result.warnings).toEqual([]);
    expect(result.events.map((event) => event.kind)).toEqual([
      "FactAdded",
      "FactAdded",
      "TaskStatusChanged",
      "DecisionMade",
      "DecisionMade",
    ]);
    const [design, questions, status, added, replaced] = result.events;
    expect(design?.body).toEqual({
      text: "Use a queue.",
      sources: [{ kind: "file", ref: "work/billing.md@0123abc" }],
      workItem,
      section: "Design",
      scope: "project",
    });
    expect(questions?.body).toMatchObject({
      text: "Who owns tax?",
      workItem,
      section: "Questions",
    });
    expect(status?.body).toEqual({ task: parser, status: "done" });
    expect(replaced?.body).toEqual({
      choice: "Use Stripe invoices",
      reason: "It is cheaper",
      supersedes: [stripe],
      workItem,
      source: FILE_SOURCE,
    });
    expect(added?.body).toEqual({
      choice: "Retry webhooks 5 times",
      reason: "Stripe retries 3",
      workItem,
      source: FILE_SOURCE,
    });
    // Applied, the project matches the file, so a second import makes nothing.
    await project.applyAll(result.events);
    const again = await importWorkItem(edited, await project.view(), project.writer, TEST_SOURCE);
    expect(again.events).toEqual([]);
  });

  it("reads a hand-written file into a new work item", async () => {
    const project = await openTestProject();
    // A project-level decision: a file's decision may replace only its own work item's.
    await project.write("DecisionMade", { choice: "Use Postgres", reason: "familiar" });
    const markdown = [
      "# Search",
      "",
      "Find things fast.",
      "",
      "## Questions",
      "",
      "Which ranking?",
      "",
      "## Notes from the call",
      "",
      "Ana thinks BM25.",
      "",
      "## Tasks",
      "",
      "* [ ] Build the index",
      "  - doing: half done",
      "- [X] Pick a library",
      "- [ ] Tune ranking",
      "  - blocked",
      "",
      "## Decisions",
      "",
      "- Use SQLite FTS",
      "  continued on a second line",
      "  - reason: no server",
      "  - replaces: Use Postgres",
      "",
    ].join("\r\n");
    const result = await importWorkItem(markdown, await project.view(), project.writer, {
      path: "notes/search.md",
    });
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "no current decision of this work item, or new one in this file, has the choice a replaces line names",
    ]);
    expect(result.events.map((event) => [event.kind, event.body])).toEqual([
      ["WorkItemOpened", { title: "Search", goal: "Find things fast.", source: NOTES_SOURCE }],
      [
        "FactAdded",
        expect.objectContaining({
          text: "Which ranking?",
          sources: [{ kind: "file", ref: "notes/search.md" }],
        }),
      ],
      [
        "FactAdded",
        expect.objectContaining({
          text: "Ana thinks BM25.",
          workItem: result.workItem,
          section: "Notes from the call",
        }),
      ],
      [
        "TaskCreated",
        { title: "Build the index", workItem: result.workItem, source: NOTES_SOURCE },
      ],
      ["TaskStatusChanged", { task: expect.any(String), status: "doing", note: "half done" }],
      ["TaskCreated", { title: "Pick a library", workItem: result.workItem, source: NOTES_SOURCE }],
      ["TaskStatusChanged", { task: expect.any(String), status: "done" }],
      ["TaskCreated", { title: "Tune ranking", workItem: result.workItem, source: NOTES_SOURCE }],
      ["TaskStatusChanged", { task: expect.any(String), status: "blocked" }],
      [
        "DecisionMade",
        {
          choice: "Use SQLite FTS\ncontinued on a second line",
          reason: "no server",
          workItem: result.workItem,
          source: NOTES_SOURCE,
        },
      ],
    ]);
    await project.applyAll(result.events);
    const view = await project.view();
    // The same hand-written file, imported again, matches by title and text.
    const twice = await importWorkItem(markdown, view, project.writer, { path: "notes/search.md" });
    expect(twice).toEqual({ workItem: result.workItem, events: [], warnings: [] });
    // Export keeps the unknown section as text, after the template's.
    const exported = exportWorkItem(view, result.workItem, RESEARCH_TEMPLATE).text;
    expect(exported).toMatch(
      /## Questions\n<!-- commons:section fact=[0-9a-f]{64} -->\n\nWhich ranking\?\n\n## Findings\n\n## Decisions/,
    );
    expect(exported).toMatch(
      /## Notes from the call\n<!-- commons:section fact=[0-9a-f]{64} -->\n\nAna thinks BM25\.\n/,
    );
    expect((await importWorkItem(exported, view, project.writer, TEST_SOURCE)).events).toEqual([]);
  });

  it("warns about what it cannot change, and never writes retracted items again", async () => {
    const { project, workItem, parser, stripe } = await billingProject();
    const next = await project.write("WorkItemOpened", { title: "Next" });
    const view = await project.view();
    const exported = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    await project.write("Retracted", { target: parser, targetKind: "TaskCreated", reason: "dup" });
    await project.write("Retracted", {
      target: stripe,
      targetKind: "DecisionMade",
      reason: "secret",
    });
    const edited = exported
      .replace("# Billing rewrite", "# Billing v2")
      .replace("status=open", "status=closed")
      .replace("Invoices show tax.\n\\## Not a heading", "")
      .replace("- [x] Webhook retries", "- [x] Webhooks")
      .replace("- Render PDFs ourselves\n", "- Render PDFs ourselves\n  - mood: sad\n");
    const result = await importWorkItem(edited, await project.view(), project.writer, TEST_SOURCE);
    // Titles are renamed, because the project still has the titles the file saw.
    expect(result.events.map((event) => [event.kind, event.body])).toEqual([
      ["WorkItemRenamed", { workItem, title: "Billing v2" }],
      ["TaskRenamed", { task: expect.any(String), title: "Webhooks" }],
    ]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      'left out an unknown decision line "mood"',
      "the file says closed; close the work item in Commons, which asks where its open tasks go",
      "the section is empty here; import keeps its earlier text as history",
      "left out a task that was retracted",
      "left out a decision that was retracted",
    ]);
    // A closed work item exports as closed; its moved task is in the next one.
    const tax = view.tasks.find((task) => task.title === "Tax rounding")?.id as string;
    await project.write(
      "WorkItemClosed",
      closeWorkItem(await project.view(), workItem, { [tax]: next }),
    );
    const closed = exportWorkItem(await project.view(), workItem, FEATURE_WORK_TEMPLATE).text;
    expect(closed).toContain("status=closed");
    expect(closed).not.toContain("Tax rounding");
  });

  it("matches an unmarked task by title when another task in the file has its marker", async () => {
    const project = await openTestProject();
    const workItem = await project.write("WorkItemOpened", { title: "W" });
    const a = await project.write("TaskCreated", { title: "A", workItem });
    const b = await project.write("TaskCreated", { title: "B", workItem });
    const markdown = [
      `<!-- commons:work-item id=${workItem} status=open -->`,
      "# W",
      "",
      "## Tasks",
      "",
      "- [ ] A",
      `  <!-- commons:task id=${a} -->`,
      "- [x] B",
      "",
    ].join("\n");
    const result = await importWorkItem(
      markdown,
      await project.view(),
      project.writer,
      TEST_SOURCE,
    );
    expect(result.events.map((event) => [event.kind, event.body])).toEqual([
      ["TaskStatusChanged", { task: b, status: "done" }],
    ]);
  });

  it("imports a file from another project once, however often it is imported", async () => {
    const { project, workItem } = await billingProject();
    const file = exportWorkItem(await project.view(), workItem, FEATURE_WORK_TEMPLATE).text;
    const other = await openTestProject({ project: "other" });
    const first = await importWorkItem(file, await other.view(), other.writer, TEST_SOURCE);
    expect(first.events.length).toBeGreaterThan(0);
    await other.applyAll(first.events);
    const second = await importWorkItem(file, await other.view(), other.writer, TEST_SOURCE);
    expect(second).toEqual({ workItem: first.workItem, events: [], warnings: [] });
  });

  it("parses a list section of many blank lines in linear time", () => {
    const markdown = `# T\n\n## Tasks\n\n- [ ] a\n${"\n".repeat(900_000)}`;
    const started = performance.now();
    expect(parseWorkItem(markdown).tasks.map((task) => task.title)).toEqual(["a"]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("never lets an older file undo newer work, and warns about each conflict", async () => {
    const { project, workItem, parser, requirements } = await billingProject();
    const old = exportWorkItem(await project.view(), workItem, FEATURE_WORK_TEMPLATE).text;
    // In Commons, after the file was written: the task is done, the section
    // is rewritten, and the title changes.
    await project.write("TaskStatusChanged", { task: parser, status: "done" });
    await section(project, workItem, "Requirements", "Invoices show tax and VAT.");
    await project.write("WorkItemRenamed", { workItem, title: "Billing, renamed" });
    // Someone edits the old file too.
    const edited = old
      .replace("# Billing rewrite", "# Billing (file)")
      .replace("Invoices show tax.", "Invoices show tax in the file.")
      .replace("- [ ] Parser speed", "- [ ] Parser speed\n  - doing");
    const result = await importWorkItem(edited, await project.view(), project.writer, TEST_SOURCE);
    expect(result.events).toEqual([]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "the title was changed in Commons since this file was written, so the file's change is left out",
      "the section was changed in Commons since this file was written, so the file's change is left out",
      "the task's status was changed in Commons since this file was written, so the file's change is left out",
    ]);
    // The unedited old file only differs from the project; it writes nothing either.
    const unedited = await importWorkItem(old, await project.view(), project.writer, TEST_SOURCE);
    expect(unedited.events).toEqual([]);
    expect(requirements).toMatch(/^[0-9a-f]{64}$/);
  });

  it("adds no tasks to a closed work item and reopens none", async () => {
    const { project, workItem, tax, parser, webhooks } = await billingProject();
    const next = await project.write("WorkItemOpened", { title: "Next" });
    await project.write("TaskStatusChanged", { task: parser, status: "done" });
    await project.write("WorkItemClosed", { workItem, moves: [{ task: tax, to: next }] });
    const view = await project.view();
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    const edited = file
      .replace(`- [x] Webhook retries`, "- [ ] Webhook retries")
      .replace("## Tasks\n", "## Tasks\n\n- [ ] A new task\n");
    const result = await importWorkItem(edited, view, project.writer, TEST_SOURCE);
    expect(result.events).toEqual([]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "left out a new task: the work item is closed; add it to an open one",
      "left out reopening a task: the work item is closed; reopen it in Commons",
    ]);
    expect(webhooks).toMatch(/^[0-9a-f]{64}$/);
  });

  it("leaves out tasks and decisions of another work item", async () => {
    const { project, tax, stripe } = await billingProject();
    const other = await project.write("WorkItemOpened", { title: "Other" });
    const markdown = [
      `<!-- commons:work-item id=${other} status=open -->`,
      "# Other",
      "",
      "## Tasks",
      "",
      "- [x] Tax rounding",
      `  <!-- commons:task id=${tax} -->`,
      "",
      "## Decisions",
      "",
      "- Use something else",
      "  - reason: why not",
      `  <!-- commons:decision id=${stripe} -->`,
      "",
    ].join("\n");
    const result = await importWorkItem(
      markdown,
      await project.view(),
      project.writer,
      TEST_SOURCE,
    );
    expect(result.events).toEqual([]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "left out a task of another work item; change it in that work item's file",
      "left out a decision of another work item; change it in that work item's file",
    ]);
  });

  it("does not edit a replaced decision, which would bring it back", async () => {
    const { project, workItem } = await billingProject();
    const file = exportWorkItem(await project.view(), workItem, FEATURE_WORK_TEMPLATE).text;
    const edited = file.replace(
      "  - reason: No vendor needed",
      "  - reason: No vendor needed at all",
    );
    const result = await importWorkItem(edited, await project.view(), project.writer, TEST_SOURCE);
    expect(result.events).toEqual([]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "left out an edit to a decision that was replaced; edit the decision that replaced it",
    ]);
  });

  it("keeps code fences as they are, and reads headings inside them as text", async () => {
    const project = await openTestProject();
    const markdown = [
      "# Build",
      "",
      "## Design",
      "",
      "Steps:",
      "",
      "```sh",
      "# install",
      "npm ci",
      "## build step",
      "```",
      "",
      "more",
      "",
      "## Tasks",
      "",
      "- [ ] Ship",
      "",
    ].join("\n");
    const result = await importWorkItem(
      markdown,
      await project.view(),
      project.writer,
      TEST_SOURCE,
    );
    const facts = result.events.filter((event) => event.kind === "FactAdded");
    expect(facts.map((event) => event.body)).toEqual([
      expect.objectContaining({
        section: "Design",
        text: "Steps:\n\n```sh\n# install\nnpm ci\n## build step\n```\n\nmore",
      }),
    ]);
    await project.applyAll(result.events);
    const exported = exportWorkItem(
      await project.view(),
      result.workItem,
      FEATURE_WORK_TEMPLATE,
    ).text;
    expect(exported).toContain("```sh\n# install\nnpm ci\n## build step\n```");
    expect(
      (await importWorkItem(exported, await project.view(), project.writer, TEST_SOURCE)).events,
    ).toEqual([]);
  });

  it("escapes a fence that does not close, so it cannot swallow the next heading", async () => {
    const project = await openTestProject();
    const workItem = await project.write("WorkItemOpened", { title: "W" });
    await section(project, workItem, "Design", "```\n## not a heading");
    await section(project, workItem, "Risks", "None");
    const view = await project.view();
    const exported = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    expect(exported).toContain("\\```\n\\## not a heading");
    const parsed = parseWorkItem(exported);
    expect(parsed.sections.map(({ heading, text }) => [heading, text])).toEqual([
      ["Requirements", ""],
      ["Design", "```\n## not a heading"],
      ["Risks", "None"],
    ]);
    expect((await importWorkItem(exported, view, project.writer, TEST_SOURCE)).events).toEqual([]);
  });

  it("treats headings that differ in case or spacing as one section, and joins repeated ones", async () => {
    const { project, workItem } = await billingProject();
    const view = await project.view();
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    const edited = file
      .replace("## Requirements", "## requirements")
      .replace("## Risks", "## Open  questions\n\nWhy?\n\n## open questions\n\nWhen?\n\n## risks");
    const result = await importWorkItem(edited, view, project.writer, TEST_SOURCE);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      'the heading "open questions" appears twice; its texts are joined',
    ]);
    expect(result.events.map((event) => event.body)).toEqual([
      expect.objectContaining({ section: "Open questions", text: "Why?\n\nWhen?" }),
    ]);
    await project.applyAll(result.events);
    const after = await project.view();
    expect((await importWorkItem(edited, after, project.writer, TEST_SOURCE)).events).toEqual([]);
    const exported = exportWorkItem(after, workItem, FEATURE_WORK_TEMPLATE).text;
    expect(exported.match(/^## Requirements$/gm)).toHaveLength(1);
    expect(exported).not.toContain("## requirements");
  });

  it("escapes headings and fences indented by up to three spaces, as GitHub reads them", async () => {
    const project = await openTestProject();
    const workItem = await project.write("WorkItemOpened", {
      title: "W",
      goal: "a\n  ## looks like a heading\n   ```\nx",
    });
    const view = await project.view();
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    expect(file).toContain("a\n  \\## looks like a heading\n   \\```\nx\n");
    expect(parseWorkItem(file).goal).toBe("a\n  ## looks like a heading\n   ```\nx");
    expect((await importWorkItem(file, view, project.writer, TEST_SOURCE)).events).toEqual([]);
    // A hand-written heading indented by two spaces is a heading.
    const parsed = parseWorkItem("  # T\n\n  ## Design\n\nText\n");
    expect(parsed.title).toBe("T");
    expect(parsed.sections.map(({ heading, text }) => [heading, text])).toEqual([
      ["Design", "Text"],
    ]);
  });

  it("keeps a work item's file name when it is renamed", async () => {
    const project = await openTestProject();
    const workItem = await project.write("WorkItemOpened", { title: "Billing" });
    const before = exportWorkItem(await project.view(), workItem, SIMPLE_TEMPLATE).path;
    await project.write("WorkItemRenamed", { workItem, title: "Invoices" });
    const after = exportWorkItem(await project.view(), workItem, SIMPLE_TEMPLATE);
    expect(after.path).toBe(before);
    expect(after.text).toContain("# Invoices");
  });

  it("leaves a closed work item's title, sections, and decisions as they are", async () => {
    const { project, workItem, tax, parser } = await billingProject();
    const next = await project.write("WorkItemOpened", { title: "Next" });
    await project.write("TaskStatusChanged", { task: parser, status: "done" });
    await project.write("WorkItemClosed", { workItem, moves: [{ task: tax, to: next }] });
    const view = await project.view();
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    const edited = file
      .replace("# Billing rewrite", "# Billing, renamed")
      .replace("Stripe fees may rise.", "Stripe fees rose.")
      .replace("## Decisions\n", "## Decisions\n\n- A new choice\n  - reason: why not\n")
      .replace(
        "  - reason: PDF rendering took 4 days,\n    and Stripe has it",
        "  - reason: changed",
      );
    const result = await importWorkItem(edited, view, project.writer, TEST_SOURCE);
    expect(result.events).toEqual([]);
    const closed =
      "the work item is closed, so import leaves out changes to it; reopen it in Commons to change it";
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      closed,
      closed,
      closed,
      closed,
    ]);
  });

  it("lets a new decision replace only a current decision of its own work item", async () => {
    const { project, workItem, pdfs, stripe } = await billingProject();
    const other = await project.write("WorkItemOpened", { title: "Other" });
    const elsewhere = await project.write("DecisionMade", {
      choice: "Use Postgres",
      reason: "known",
      workItem: other,
    });
    const view = await project.view();
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    const edited = file.replace(
      "## Decisions\n",
      [
        "## Decisions",
        "",
        "- Use SQLite",
        "  - reason: smaller",
        "  - replaces: Use Postgres",
        "- Use Adyen",
        "  - reason: EU support",
        `  <!-- commons:decision id=${"e".repeat(64)} supersedes=${elsewhere},${stripe} -->`,
        "- Use Mollie",
        "  - reason: cheaper",
        "  - replaces: Use Adyen",
        "- Render PDFs ourselves after all",
        "  - reason: changed our minds",
        `  <!-- commons:decision id=${"f".repeat(64)} supersedes=${pdfs} -->`,
        "",
      ].join("\n"),
    );
    const result = await importWorkItem(edited, view, project.writer, TEST_SOURCE);
    expect(result.events.map((event) => event.body)).toEqual([
      expect.objectContaining({ choice: "Use SQLite" }),
      expect.objectContaining({ choice: "Use Adyen", supersedes: [stripe] }),
      // A `replaces:` line may name a decision this file just made.
      expect.objectContaining({ choice: "Use Mollie", supersedes: [expect.any(String)] }),
    ]);
    expect("supersedes" in (result.events[0]?.body ?? {})).toBe(false);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "no current decision of this work item, or new one in this file, has the choice a replaces line names",
      "left out a replaced decision that is not a current decision of this work item",
      // `pdfs` was replaced by `stripe` since: writing it unlinked would make two current decisions.
      "left out a decision that replaces one replaced since; edit the decision that replaced it",
    ]);
  });

  it("never leaves two current decisions: stale replaces lines, forks in one file, and ambiguous choices", async () => {
    const { project, workItem, pdfs, stripe } = await billingProject();
    const view = await project.view();
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    const withDecisions = (lines: string[]) =>
      file.replace("## Decisions\n", ["## Decisions", "", ...lines, ""].join("\n"));
    const run = async (lines: string[]) => {
      const result = await importWorkItem(withDecisions(lines), view, project.writer, TEST_SOURCE);
      return {
        made: result.events.map((event) => event.body as { choice: string; supersedes?: string[] }),
        warnings: result.warnings.map((warning) => warning.message),
      };
    };
    const staleWarning =
      "left out a decision that replaces one replaced since; edit the decision that replaced it";
    // A `replaces:` line naming a decision replaced in Commons since: left out, as for `supersedes=`.
    expect(
      await run(["- Use Mollie", "  - reason: cheaper", "  - replaces: Render PDFs ourselves"]),
    ).toEqual({
      made: [],
      warnings: [staleWarning],
    });
    // `supersedes=` naming both the replaced decision and its replacement: kept, linked to the current one.
    const both = await run([
      "- Use Adyen",
      "  - reason: EU support",
      `  <!-- commons:decision id=${"e".repeat(64)} supersedes=${pdfs},${stripe} -->`,
    ]);
    expect(both.made).toEqual([
      expect.objectContaining({ choice: "Use Adyen", supersedes: [stripe] }),
    ]);
    expect(both.warnings).toEqual([
      "left out the link to a decision replaced since; the decision keeps its other links",
    ]);
    // Two new decisions that both replace the same one: the second is left out.
    const fork = await run([
      "- B",
      "  - reason: r",
      "  - replaces: Use Stripe invoices",
      "- C",
      "  - reason: r",
      "  - replaces: Use Stripe invoices",
    ]);
    expect(fork.made.map((body) => [body.choice, body.supersedes])).toEqual([["B", [stripe]]]);
    expect(fork.warnings).toEqual([staleWarning]);
    // A replaces line naming a decision this file made and then replaced: left out too.
    const chain = await run([
      "- B",
      "  - reason: r",
      "  - replaces: Use Stripe invoices",
      "- C",
      "  - reason: r",
      "  - replaces: B",
      "- D",
      "  - reason: r",
      "  - replaces: B",
    ]);
    expect(chain.made.map((body) => [body.choice, body.supersedes?.length])).toEqual([
      ["B", 1],
      ["C", 1],
    ]);
    expect(chain.warnings).toEqual([staleWarning]);
    // Two new decisions with one choice: a later `replaces:` line naming it is ambiguous.
    const ambiguous = await run([
      "- D",
      "  - reason: one",
      "- D",
      "  - reason: two",
      "- E",
      "  - reason: r",
      "  - replaces: D",
    ]);
    expect(ambiguous.made.map((body) => [body.choice, body.supersedes])).toEqual([
      ["D", undefined],
      ["D", undefined],
      ["E", undefined],
    ]);
    expect(ambiguous.warnings).toEqual([
      "more than one current decision of this work item, or new one in this file, has the choice a replaces line names",
    ]);
  });

  it("never forks a decision that a file both edits and replaces, in either order", async () => {
    const { project, workItem, stripe } = await billingProject();
    const view = await project.view();
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    const edited = file.replace("and Stripe has it", "and Stripe has it today");
    expect(edited).not.toBe(file);
    const hand = ["- X", "  - reason: rx", "  - replaces: Use Stripe invoices"];
    const run = async (text: string) => {
      const result = await importWorkItem(text, view, project.writer, TEST_SOURCE);
      return {
        made: result.events.map((event) => {
          const body = event.body as { choice: string; supersedes?: string[] };
          return [body.choice, body.supersedes];
        }),
        warnings: result.warnings.map((warning) => warning.message),
      };
    };
    // The new decision first: the edit of the decision it replaced is left out.
    const handFirst = await run(
      edited.replace("## Decisions\n", ["## Decisions", "", ...hand, ""].join("\n")),
    );
    expect(handFirst.made).toEqual([["X", [stripe]]]);
    expect(handFirst.warnings).toEqual([
      "left out an edit to a decision that was replaced; edit the decision that replaced it",
    ]);
    // The edit first: the new decision replaces the edited one, so the line stays single.
    const lines = edited.split("\n");
    const marker = lines.findIndex((line) => line.includes(`id=${stripe}`));
    lines.splice(marker + 1, 0, ...hand);
    const editFirst = await run(lines.join("\n"));
    expect(editFirst.made).toEqual([
      ["Use Stripe invoices", [stripe]],
      ["X", [expect.any(String)]],
    ]);
    expect(editFirst.made[1]?.[1]).not.toEqual([stripe]);
    expect(editFirst.warnings).toEqual([]);
  });

  it("leaves out a decision whose stale link is not replaced by one it keeps", async () => {
    const { project, workItem, pdfs } = await billingProject();
    const postgres = await project.write("DecisionMade", {
      choice: "Use Postgres",
      reason: "known",
      workItem,
    });
    const view = await project.view();
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    const text = file.replace(
      "## Decisions\n",
      [
        "## Decisions",
        "",
        "- Use Adyen",
        "  - reason: EU support",
        `  <!-- commons:decision id=${"e".repeat(64)} supersedes=${pdfs},${postgres} -->`,
        "",
      ].join("\n"),
    );
    const result = await importWorkItem(text, view, project.writer, TEST_SOURCE);
    // Keeping it linked to Postgres only would leave it and Stripe both current, replacing pdfs.
    expect(result.events).toEqual([]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "left out a decision that replaces one replaced since; edit the decision that replaced it",
    ]);
  });

  it("counts only the first line that names an ID, and leaves the repeats out", async () => {
    const { project, workItem, parser } = await billingProject();
    const view = await project.view();
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    const marker = file.split("\n").find((line) => line.includes(`task id=${parser}`)) as string;
    const edited = file
      .replace("## Decisions\n", "## Decisions\n")
      .replace(
        "- [x] Webhook retries",
        `- [ ] Copy of parser\n  - blocked: x\n${marker}\n- [x] Webhook retries`,
      );
    const result = await importWorkItem(edited, view, project.writer, TEST_SOURCE);
    expect(result.events).toEqual([]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "left out a task whose ID an earlier line already names",
    ]);
  });

  it("does not let a file exported before markers carried what they saw change an item", async () => {
    const { project, workItem } = await billingProject();
    const view = await project.view();
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    // As #11 exported it: IDs, but no `seen`, `named`, or section `fact`.
    const old = file
      .replace(" format=2", "")
      .replace(/ seen=[0-9a-f]+/g, "")
      .replace(/ named=[0-9a-f]+/g, "")
      .replace(/<!-- commons:section fact=[0-9a-f]+ -->\n/g, "");
    expect(await importWorkItem(old, view, project.writer, TEST_SOURCE)).toEqual({
      workItem,
      events: [],
      warnings: [],
    });
    const edited = old
      .replace("# Billing rewrite", "# Billing v2")
      .replace("Stripe fees may rise.", "Stripe fees rose.")
      .replace("- [ ] Parser speed", "- [x] Parser speed");
    const result = await importWorkItem(edited, view, project.writer, TEST_SOURCE);
    expect(result.events).toEqual([]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "the file does not say which version of the title it last saw (an older export); export it again, then edit",
      "the file does not say which version of the section it last saw (an older export); export it again, then edit",
      "the file does not say which version of the task's status it last saw (an older export); export it again, then edit",
    ]);
  });

  it("writes no rename the graph would ignore: only the item's author or the creator renames", async () => {
    const { project, workItem } = await billingProject();
    const file = exportWorkItem(await project.view(), workItem, FEATURE_WORK_TEMPLATE).text;
    const edited = file
      .replace("# Billing rewrite", "# Billing v2")
      .replace("- [ ] Parser speed", "- [ ] Parser, faster");
    const bob = {
      ...project.writer,
      author: "bob",
      clock: new HybridClock("bob", { wallClock: () => Date.UTC(2026, 11, 5) }),
    };
    for (let round = 0; round < 2; round++) {
      const result = await importWorkItem(edited, await project.view(), bob, TEST_SOURCE);
      expect(result.events, `round ${round}`).toEqual([]);
      expect(result.warnings.map((warning) => warning.message)).toEqual([
        "only the work item's author or the project's creator can rename it, so the title is left as it is",
        "only the task's author or the project's creator can rename it, so the title is left as it is",
      ]);
    }
    // The creator's own import renames both.
    const own = await importWorkItem(edited, await project.view(), project.writer, TEST_SOURCE);
    expect(own.events.map((event) => event.kind)).toEqual(["WorkItemRenamed", "TaskRenamed"]);
  });

  it("refuses a format 1 file whose indented lines today's rules would read as structure", async () => {
    const project = await openTestProject();
    const workItem = await project.write("WorkItemOpened", { title: "W" });
    await section(project, workItem, "Requirements", "Open:\n  ```");
    await section(
      project,
      workItem,
      "Design",
      "Steps:\n  ```sh\n# install\nnpm i\n  ```\n ## not a heading in format 1",
    );
    const view = await project.view();
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text;
    // The same work exported by format 1: no `format`, and only column-0 lines escaped.
    const format1 = file
      .replace(" format=2", "")
      .replaceAll("  \\```", "  ```")
      .replace(" \\## not a heading", " ## not a heading")
      .replace("\n# install", "\n\\# install");
    // Format 1 reads it one way, today's rules another, and the marker cannot
    // tell a format 1 file from an early format 2 one: refuse, never guess.
    await expect(importWorkItem(format1, view, project.writer, TEST_SOURCE)).rejects.toThrow(
      /can be read two ways/,
    );
    expect(parseWorkItem.bind(null, format1)).toThrow(MarkdownImportError);
    // The same file saying `format=1` cannot be an early format 2 export: read by format 1 only.
    const explicit = format1.replace(/(<!-- commons:work-item [^>]*?) -->/, "$1 format=1 -->");
    expect(explicit).not.toBe(format1);
    const result = await importWorkItem(explicit, view, project.writer, TEST_SOURCE);
    expect(result.events).toEqual([]);
  });

  it("checks a stale marker even when the item matched by title, as in a file from another project", async () => {
    const a = await openTestProject({ project: "a" });
    const inA = await a.write("WorkItemOpened", { title: "Billing" });
    await section(a, inA, "Requirements", "Text from A");
    const taskA = await a.write("TaskCreated", { title: "Parser", workItem: inA });
    await a.write("TaskStatusChanged", { task: taskA, status: "doing" });
    const file = exportWorkItem(await a.view(), inA, FEATURE_WORK_TEMPLATE).text.replace(
      "- [ ] Parser\n  - doing",
      "- [x] Parser",
    );
    const b = await openTestProject({ project: "b" });
    const inB = await b.write("WorkItemOpened", { title: "Billing" });
    await section(b, inB, "Requirements", "B's own newer text");
    await b.write("TaskCreated", { title: "Parser", workItem: inB });
    const result = await importWorkItem(file, await b.view(), b.writer, TEST_SOURCE);
    expect(result.events).toEqual([]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "the section was changed in Commons since this file was written, so the file's change is left out",
      "the task's status was changed in Commons since this file was written, so the file's change is left out",
    ]);
  });

  it("warns about a section without a marker under a heading Commons has, not as an old export", async () => {
    const project = await openTestProject();
    const workItem = await project.write("WorkItemOpened", { title: "W" });
    const file = exportWorkItem(await project.view(), workItem, FEATURE_WORK_TEMPLATE).text;
    await section(project, workItem, "Design", "Written in Commons");
    const edited = file.replace("## Design\n", "## Design\n\nWritten in the file\n");
    const result = await importWorkItem(edited, await project.view(), project.writer, TEST_SOURCE);
    expect(result.events).toEqual([]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "this section has no marker, and Commons has text under this heading; edit it in Commons, or export again and edit that",
    ]);
  });

  it("refuses an export without format that reads differently by format 1 and today's rules", async () => {
    const project = await openTestProject();
    const workItem = await project.write("WorkItemOpened", { title: "W" });
    await section(project, workItem, "Design", "Steps:\n  ```\n## inside fence\n  ```");
    await section(project, workItem, "Notes", "Tax.\n  ## not a heading");
    const view = await project.view();
    // As the first exports with today's rules (#24) wrote it: no `format`.
    const file = exportWorkItem(view, workItem, FEATURE_WORK_TEMPLATE).text.replace(
      " format=2",
      "",
    );
    await expect(importWorkItem(file, view, project.writer, TEST_SOURCE)).rejects.toThrow(
      /exported by an older Commons and can be read two ways; export the work item again/,
    );
    // An export without format whose lines read the same both ways still imports.
    const plain = await openTestProject({ project: "plain" });
    const other = await plain.write("WorkItemOpened", { title: "P" });
    await section(plain, other, "Design", "Plain text\n# escaped at column 0");
    const plainView = await plain.view();
    const plainFile = exportWorkItem(plainView, other, FEATURE_WORK_TEMPLATE).text.replace(
      " format=2",
      "",
    );
    expect((await importWorkItem(plainFile, plainView, plain.writer, TEST_SOURCE)).events).toEqual(
      [],
    );
  });

  it("refuses a file of a newer markdown format", async () => {
    const project = await openTestProject();
    const view = await project.view();
    await expect(
      importWorkItem(
        `<!-- commons:work-item id=${"a".repeat(64)} format=3 -->\n# T\n`,
        view,
        project.writer,
        TEST_SOURCE,
      ),
    ).rejects.toThrow(/markdown format 3, newer than this Commons reads/);
    // An explicit format=1 is read as format 1.
    expect(
      parseWorkItem(`<!-- commons:work-item id=${"a".repeat(64)} format=1 -->\n# T\n`).format,
    ).toBe(1);
  });

  it("never writes a retracted section's text again", async () => {
    const { project, workItem, risks } = await billingProject();
    const file = exportWorkItem(await project.view(), workItem, FEATURE_WORK_TEMPLATE).text;
    await project.write("Retracted", { target: risks, targetKind: "FactAdded", reason: "secret" });
    const result = await importWorkItem(file, await project.view(), project.writer, TEST_SOURCE);
    expect(result.events).toEqual([]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "left out a section whose text was retracted",
    ]);
  });

  it("round trips a template whose section names differ only in spacing", async () => {
    const project = await openTestProject();
    const workItem = await project.write("WorkItemOpened", { title: "W" });
    await section(project, workItem, "Open questions", "Q1");
    // The template schema refuses such a template; export still writes each section once.
    const template = {
      ...FEATURE_WORK_TEMPLATE,
      workItemSections: ["Open questions", "Open  questions"],
    };
    expect(() => parseTemplate(template)).toThrow(/each section name must be different/);
    const view = await project.view();
    const file = exportWorkItem(view, workItem, template).text;
    expect(file.match(/^## Open/gm)).toHaveLength(1);
    expect((await importWorkItem(file, view, project.writer, TEST_SOURCE)).events).toEqual([]);
  });

  it("refuses files it cannot read, naming the line", async () => {
    const project = await openTestProject();
    const view = await project.view();
    const fails = (markdown: string) => importWorkItem(markdown, view, project.writer, TEST_SOURCE);
    await expect(fails("no title here")).rejects.toThrow(
      /line 1: the file must start with a # title/,
    );
    await expect(fails("# T\n\n## Decisions\n\n- Choice without a reason\n")).rejects.toThrow(
      /line 5: a decision needs a reason line/,
    );
    await expect(fails("<!-- commons:work-item id=xyz -->\n# T\n")).rejects.toThrow(
      /line 1: a marker's id is not an event ID/,
    );
    await expect(fails(`# T\n\n## Tasks\n\n- [ ] ${"x".repeat(300)}\n`)).rejects.toThrow(
      MarkdownImportError,
    );
    await expect(fails("# T\n\n##\n")).rejects.toThrow(/line 3: a section heading is empty/);
  });
});

describe("markdown escaping", () => {
  it("undoes itself for any line", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.constantFrom(
            "#",
            "##",
            "# x",
            "## x",
            "\\# x",
            "\\\\## y",
            "<!-- commons:task -->",
            "#\tx",
            "### x",
          ),
        ),
        (line) => {
          expect(unescapeLine(escapeLine(line))).toBe(line);
          expect(parseWorkItem(`# T\n\n${escapeLine(line)}\n`).goal).toBe(normalizeText(line));
        },
      ),
    );
  });
});

// Text with the lines that give a file structure, unicode, and Windows line ends.
const tricky = fc.constantFrom(
  "# heading",
  "## heading",
  "\\## escaped",
  "<!-- commons:task id=abc -->",
  "- [ ] not a task",
  "  - reason: not a reason",
  "    indented",
  "",
  "   ",
  "計劃 ✓ émoji 🎉",
  "line\r",
  "tab\there",
  "```",
  "```js",
  "~~~~",
  "\\```",
  "<!-- commons:section fact=abc -->",
  "  ## indented heading",
  "   # indented title",
  " ```",
  "   ~~~",
  "  \\## escaped and indented",
  "```a`",
  "    ## four spaces is code",
);
const line = fc.oneof(fc.string({ unit: "grapheme", maxLength: 20 }), tricky);
const text = fc
  .array(line, { minLength: 1, maxLength: 5 })
  .map((lines) => lines.join("\n"))
  .filter((value) => value.trim().length > 0);
const shortText = text.filter((value) => value.length <= 200);
const heading = fc
  .string({ unit: "grapheme", minLength: 1, maxLength: 12 })
  .map((value) => value.replace(/\s+/g, " ").trim())
  .filter((value) => value !== "" && !/^(decisions|tasks)$/i.test(value));

type TaskSpec = { title: string; status: TaskStatus; note: string | null };
const task = fc.record({
  title: shortText,
  status: fc.constantFrom(...TASK_STATUSES),
  note: fc.option(text, { nil: null }),
});
const decision = fc.record({ choice: text, reason: text, supersedesPrevious: fc.boolean() });

const workItemSpec = fc.record({
  title: shortText,
  goal: fc.option(text, { nil: null }),
  template: fc.constantFrom(SIMPLE_TEMPLATE, FEATURE_WORK_TEMPLATE, RESEARCH_TEMPLATE),
  // Some sections the template names, some it does not, and some left empty.
  sections: fc.array(
    fc.tuple(fc.oneof(heading, fc.constantFrom("Requirements", "Design", "Findings")), text),
    {
      maxLength: 4,
    },
  ),
  tasks: fc.array(task, { maxLength: 5 }),
  decisions: fc.array(decision, { maxLength: 4 }),
});

type SpecOf<A> = A extends fc.Arbitrary<infer T> ? T : never;

async function writeSpec(project: TestProject, spec: SpecOf<typeof workItemSpec>) {
  const workItem = await project.write("WorkItemOpened", {
    title: spec.title,
    ...(spec.goal === null ? {} : { goal: spec.goal }),
  });
  for (const [name, body] of spec.sections) {
    await section(project, workItem, name, body);
  }
  for (const { title, status, note } of spec.tasks as TaskSpec[]) {
    const id = await project.write("TaskCreated", { title, workItem });
    if (status !== "todo" || note !== null) {
      await project.write("TaskStatusChanged", {
        task: id,
        status,
        ...(note === null ? {} : { note }),
      });
    }
  }
  let previous: string | undefined;
  for (const { choice, reason, supersedesPrevious } of spec.decisions) {
    previous = await project.write("DecisionMade", {
      choice,
      reason,
      workItem,
      ...(supersedesPrevious && previous !== undefined ? { supersedes: [previous] } : {}),
    });
  }
  return workItem;
}

// What a file says, without its IDs, line numbers, and display lines, which
// differ between two projects that hold the same work.
function shapeOf(markdown: string) {
  const parsed = parseWorkItem(markdown);
  return {
    status: parsed.status,
    title: parsed.title,
    goal: parsed.goal,
    sections: parsed.sections.map(({ heading, text }) => ({ heading, text })),
    tasks: parsed.tasks.map(({ title, status, note }) => ({ title, status, note })),
    decisions: parsed.decisions.map(({ choice, reason, supersedes }) => ({
      choice,
      reason,
      replaces: supersedes.length,
    })),
  };
}

describe("markdown round trip", () => {
  it("export then import makes no new events, and a fresh import exports the same work", async () => {
    await fc.assert(
      fc.asyncProperty(workItemSpec, async (spec) => {
        const project = await openTestProject();
        const workItem = await writeSpec(project, spec);
        const view = await project.view();
        const exported = exportWorkItem(view, workItem, spec.template);
        const back = await importWorkItem(exported.text, view, project.writer, TEST_SOURCE);
        expect(back.events).toEqual([]);
        expect(back.warnings).toEqual([]);

        // Into a fresh project, the file becomes events that export the same work.
        const fresh = await openTestProject({ project: "copy" });
        const imported = await importWorkItem(
          exported.text,
          await fresh.view(),
          fresh.writer,
          TEST_SOURCE,
        );
        await fresh.applyAll(imported.events);
        const again = exportWorkItem(await fresh.view(), imported.workItem, spec.template);
        expect(shapeOf(again.text)).toEqual(shapeOf(exported.text));
        // And that copy's file imports into the copy with no events.
        const copyBack = await importWorkItem(
          again.text,
          await fresh.view(),
          fresh.writer,
          TEST_SOURCE,
        );
        expect(copyBack.events).toEqual([]);
      }),
      { numRuns: 60 },
    );
    // Each run opens two projects; CI machines are slower.
  }, 60_000);
});

describe("normalizeText", () => {
  it("drops leading blank lines and trailing space, and keeps the rest", () => {
    expect(normalizeText("\n  \n  a\r\nb  \n\n")).toBe("  a\nb");
  });
});
