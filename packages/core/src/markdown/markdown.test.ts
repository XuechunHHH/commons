import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { TASK_STATUSES, type TaskStatus } from "../events.js";
import { FEATURE_WORK_TEMPLATE, RESEARCH_TEMPLATE, SIMPLE_TEMPLATE } from "../templates/builtin.js";
import { closeWorkItem } from "../workitems/close.js";
import { openTestProject, TEST_SOURCE, type TestProject } from "../workitems/test-support.js";
import { SECTION_ENTITY_PREFIX, WORK_ITEM_ENTITY_PREFIX } from "../workitems/view.js";
import { exportProject, exportWorkItem } from "./export.js";
import { escapeLine, normalizeText, unescapeLine } from "./format.js";
import { importWorkItem } from "./import.js";
import { MarkdownImportError, parseWorkItem } from "./parse.js";

async function section(project: TestProject, workItem: string, heading: string, text: string) {
  return project.write("FactAdded", {
    text,
    sources: [{ kind: "file", ref: "seed" }],
    about: [`${WORK_ITEM_ENTITY_PREFIX}${workItem}`, `${SECTION_ENTITY_PREFIX}${heading}`],
    scope: "project",
  });
}

async function billingProject() {
  const project = await openTestProject();
  const workItem = await project.write("WorkItemOpened", {
    title: "Billing rewrite",
    goal: "Bill customers monthly.\n# not a title",
  });
  await section(project, workItem, "Requirements", "Invoices show tax.\n## Not a heading");
  await section(project, workItem, "Risks", "Stripe fees may rise.");
  const parser = await project.write("TaskCreated", { title: "Parser speed", workItem });
  const tax = await project.write("TaskCreated", { title: "Tax rounding", workItem });
  await project.write("TaskStatusChanged", {
    task: tax,
    status: "blocked",
    note: "waiting on finance",
  });
  const webhooks = await project.write("TaskCreated", { title: "Webhook retries", workItem });
  await project.write("TaskStatusChanged", { task: webhooks, status: "done" });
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
  return { project, workItem, parser, tax, webhooks, pdfs, stripe };
}

describe("markdown export", () => {
  it("writes sections, decisions with author, date, reason, and replaced decision, and a checklist", async () => {
    const { project, workItem, parser, tax, webhooks, stripe, pdfs } = await billingProject();
    const file = exportWorkItem(await project.view(), workItem, FEATURE_WORK_TEMPLATE);
    expect(file.path).toBe("2026-12-04-billing-rewrite.md");
    expect(file.warnings).toEqual([]);
    expect(file.text).toBe(
      [
        `<!-- commons:work-item id=${workItem} status=open -->`,
        "# Billing rewrite",
        "",
        "Bill customers monthly.",
        "\\# not a title",
        "",
        "## Requirements",
        "",
        "Invoices show tax.",
        "\\## Not a heading",
        "",
        "## Design",
        "",
        "## Tasks",
        "",
        "- [ ] Parser speed",
        `  <!-- commons:task id=${parser} -->`,
        "- [ ] Tax rounding",
        "  - blocked: waiting on finance",
        `  <!-- commons:task id=${tax} -->`,
        "- [x] Webhook retries",
        `  <!-- commons:task id=${webhooks} -->`,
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
        "",
        "Stripe fees may rise.",
        "",
      ].join("\n"),
    );
  });

  it("names files by date and slug, and keeps two of the same name apart", async () => {
    const project = await openTestProject();
    const a = await project.write("WorkItemOpened", { title: "Équipe: 计划!" });
    const b = await project.write("WorkItemOpened", { title: "Équipe 计划" });
    await project.write("WorkItemOpened", { title: "!!!" });
    const files = exportProject(await project.view(), SIMPLE_TEMPLATE);
    expect(files.map((file) => file.path)).toEqual([
      `2026-12-04-equipe-计划-${a.slice(0, 8)}.md`,
      `2026-12-04-equipe-计划-${b.slice(0, 8)}.md`,
      expect.stringMatching(/^2026-12-04-[0-9a-f]{12}\.md$/),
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
      about: [`workitem:${workItem}`, "section:Design"],
      scope: "project",
    });
    expect(questions?.body).toMatchObject({
      text: "Who owns tax?",
      about: [`workitem:${workItem}`, "section:Questions"],
    });
    expect(status?.body).toEqual({ task: parser, status: "done" });
    expect(replaced?.body).toEqual({
      choice: "Use Stripe invoices",
      reason: "It is cheaper",
      supersedes: [stripe],
      workItem,
    });
    expect(added?.body).toEqual({
      choice: "Retry webhooks 5 times",
      reason: "Stripe retries 3",
      workItem,
    });
    // Applied, the project matches the file, so a second import makes nothing.
    await project.applyAll(result.events);
    const again = await importWorkItem(edited, await project.view(), project.writer, TEST_SOURCE);
    expect(again.events).toEqual([]);
  });

  it("reads a hand-written file into a new work item", async () => {
    const project = await openTestProject();
    const old = await project.write("DecisionMade", { choice: "Use Postgres", reason: "familiar" });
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
    expect(result.warnings).toEqual([]);
    expect(result.events.map((event) => [event.kind, event.body])).toEqual([
      ["WorkItemOpened", { title: "Search", goal: "Find things fast." }],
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
          about: [`workitem:${result.workItem}`, "section:Notes from the call"],
        }),
      ],
      ["TaskCreated", { title: "Build the index", workItem: result.workItem }],
      ["TaskStatusChanged", { task: expect.any(String), status: "doing", note: "half done" }],
      ["TaskCreated", { title: "Pick a library", workItem: result.workItem }],
      ["TaskStatusChanged", { task: expect.any(String), status: "done" }],
      ["TaskCreated", { title: "Tune ranking", workItem: result.workItem }],
      ["TaskStatusChanged", { task: expect.any(String), status: "blocked" }],
      [
        "DecisionMade",
        {
          choice: "Use SQLite FTS\ncontinued on a second line",
          reason: "no server",
          supersedes: [old],
          workItem: result.workItem,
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
    expect(exported).toContain("## Questions\n\nWhich ranking?\n\n## Findings\n\n## Decisions");
    expect(exported).toContain("## Notes from the call\n\nAna thinks BM25.\n");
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
    expect(result.events).toEqual([]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      'left out an unknown decision line "mood"',
      "the title differs, and import does not rename work items",
      "the file says closed; close the work item in Commons, which asks where its open tasks go",
      "the section is empty here; import keeps its earlier text as history",
      "left out a task that was retracted",
      "the task's title differs, and import does not rename tasks",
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
  });
});

describe("normalizeText", () => {
  it("drops leading blank lines and trailing space, and keeps the rest", () => {
    expect(normalizeText("\n  \n  a\r\nb  \n\n")).toBe("  a\nb");
  });
});
