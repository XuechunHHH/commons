// The Projector's LLD-08 additions: renames, the template choice, sources on
// work items, tasks, and decisions, fact work items and sections (and how
// older facts named them), members, and retraction targets.

import { describe, expect, it } from "vitest";
import { EventValidationError, parseEvent } from "./events.js";
import {
  LEGACY_SECTION_ENTITY_PREFIX,
  LEGACY_WORK_ITEM_ENTITY_PREFIX,
  Projector,
} from "./projector.js";
import {
  makeEvent,
  makeEventWithId,
  STORE_BUILDS,
  TEST_CREATOR,
  TEST_EPOCH_MS,
  TEST_PROJECT,
} from "./test-support.js";

const SOURCE = { kind: "file" as const, ref: "work/billing.md@abc" };

describe.each(STORE_BUILDS)("Projector views on the $name build", ({ open }) => {
  const setup = () => Projector.open(open(), { project: TEST_PROJECT, creator: TEST_CREATOR });

  it("keeps the latest title of a work item and a task, even when a rename arrives first", async () => {
    const projector = await setup();
    const work = await makeEventWithId("WorkItemOpened", { title: "Billing", source: SOURCE });
    const task = await makeEventWithId("TaskCreated", { title: "Retries", workItem: work.id });
    const later = await makeEventWithId(
      "WorkItemRenamed",
      { workItem: work.id, title: "Billing v2" },
      { ms: TEST_EPOCH_MS + 2 },
    );
    const earlier = await makeEventWithId(
      "WorkItemRenamed",
      { workItem: work.id, title: "Billing v1.5" },
      { ms: TEST_EPOCH_MS + 1 },
    );
    const renamedTask = await makeEventWithId(
      "TaskRenamed",
      { task: task.id, title: "Webhook retries" },
      { ms: TEST_EPOCH_MS + 1 },
    );
    await projector.apply([later.event, renamedTask.event]);
    await projector.apply([earlier.event, work.event, task.event]);
    const [workItem] = await projector.workItems();
    expect(workItem).toMatchObject({ title: "Billing v2", titleEvent: later.id, source: SOURCE });
    const [view] = await projector.tasks();
    expect(view).toMatchObject({
      title: "Webhook retries",
      titleEvent: renamedTask.id,
      statusEvent: task.id,
      at: TEST_EPOCH_MS,
      source: null,
    });
    const status = await makeEventWithId(
      "TaskStatusChanged",
      { task: task.id, status: "done" },
      { ms: TEST_EPOCH_MS + 5 },
    );
    await projector.apply(status.event);
    expect((await projector.tasks())[0]?.statusEvent).toBe(status.id);
    expect(workItem?.openedTitle).toBe("Billing");
  });

  it("counts renames only by the item's author or the creator, and lets a rename be retracted", async () => {
    const projector = await setup();
    const task = await makeEventWithId("TaskCreated", { title: "Retries" }, { author: "bob" });
    const byOutsider = await makeEventWithId(
      "TaskRenamed",
      { task: task.id, title: "Hijacked" },
      { author: "mallory", ms: TEST_EPOCH_MS + 3 },
    );
    const byAuthor = await makeEventWithId(
      "TaskRenamed",
      { task: task.id, title: "Webhook retries" },
      { author: "bob", ms: TEST_EPOCH_MS + 1 },
    );
    const byCreator = await makeEventWithId(
      "TaskRenamed",
      { task: task.id, title: "Webhook retries, done right" },
      { ms: TEST_EPOCH_MS + 2 },
    );
    // The retraction arrives before the rename it takes back.
    const retraction = makeEvent(
      "Retracted",
      { target: byCreator.id, targetKind: "TaskRenamed", reason: "typo" },
      { ms: TEST_EPOCH_MS + 4 },
    );
    await projector.apply([retraction, byOutsider.event, task.event, byAuthor.event]);
    await projector.apply(byCreator.event);
    expect((await projector.tasks())[0]).toMatchObject({
      title: "Webhook retries",
      titleEvent: byAuthor.id,
    });
    await projector.apply(
      makeEvent(
        "Retracted",
        { target: byAuthor.id, targetKind: "TaskRenamed", reason: "wrong" },
        { author: "bob", ms: TEST_EPOCH_MS + 5 },
      ),
    );
    expect((await projector.tasks())[0]).toMatchObject({ title: "Retries", titleEvent: task.id });
  });

  it("ignores a work item rename by an outsider, an outsider's retraction, and a retraction of the wrong kind", async () => {
    const projector = await setup();
    const work = await makeEventWithId("WorkItemOpened", { title: "Billing" }, { author: "bob" });
    const byOutsider = await makeEventWithId(
      "WorkItemRenamed",
      { workItem: work.id, title: "Hijacked" },
      // The latest of all, so only the author rule keeps it from winning.
      { author: "mallory", ms: TEST_EPOCH_MS + 9 },
    );
    const byAuthor = await makeEventWithId(
      "WorkItemRenamed",
      { workItem: work.id, title: "Billing v2" },
      { author: "bob", ms: TEST_EPOCH_MS + 2 },
    );
    await projector.apply([work.event, byOutsider.event, byAuthor.event]);
    await projector.apply([
      // Neither the rename's author nor the creator.
      makeEvent(
        "Retracted",
        { target: byAuthor.id, targetKind: "WorkItemRenamed", reason: "x" },
        { author: "mallory", ms: TEST_EPOCH_MS + 3 },
      ),
      // The creator, naming the other rename kind.
      makeEvent(
        "Retracted",
        { target: byAuthor.id, targetKind: "TaskRenamed", reason: "x" },
        { ms: TEST_EPOCH_MS + 4 },
      ),
    ]);
    expect((await projector.workItems())[0]).toMatchObject({
      title: "Billing v2",
      titleEvent: byAuthor.id,
    });
  });

  it("purges a retracted rename's text", async () => {
    const store = open();
    const projector = await Projector.open(store, { project: TEST_PROJECT, creator: TEST_CREATOR });
    const task = await makeEventWithId("TaskCreated", { title: "Retries" });
    const rename = await makeEventWithId(
      "TaskRenamed",
      { task: task.id, title: "SECRET name" },
      { ms: TEST_EPOCH_MS + 1 },
    );
    const retraction = makeEvent(
      "Retracted",
      { target: rename.id, targetKind: "TaskRenamed", reason: "secret" },
      { ms: TEST_EPOCH_MS + 2 },
    );
    await projector.apply([task.event, rename.event, retraction]);
    expect(JSON.stringify(await store.run("MATCH (c:TitleClaim) RETURN c AS c"))).not.toContain(
      "SECRET",
    );
    // Also when the retraction arrives first.
    const again = open();
    const second = await Projector.open(again, { project: TEST_PROJECT, creator: TEST_CREATOR });
    await second.apply(retraction);
    await second.apply([task.event, rename.event]);
    expect(JSON.stringify(await again.run("MATCH (c:TitleClaim) RETURN c AS c"))).not.toContain(
      "SECRET",
    );
    expect((await second.tasks())[0]?.title).toBe("Retries");
  });

  it("keeps the creator's latest template choice, and ignores anyone else's", async () => {
    const projector = await setup();
    expect(await projector.template()).toBeNull();
    await projector.apply([
      makeEvent("TemplateChosen", { template: "research", version: 1 }, { ms: TEST_EPOCH_MS + 2 }),
      makeEvent("TemplateChosen", { template: "simple", version: 1 }, { ms: TEST_EPOCH_MS + 1 }),
      makeEvent(
        "TemplateChosen",
        { template: "feature-work", version: 9 },
        { ms: TEST_EPOCH_MS + 3, author: "mallory" },
      ),
    ]);
    expect(await projector.template()).toEqual({
      template: "research",
      version: 1,
      at: TEST_EPOCH_MS + 2,
    });
    await projector.rebuild();
    expect((await projector.template())?.template).toBe("research");
  });

  it("gives a decision its work item, facts, and source", async () => {
    const projector = await setup();
    const work = await makeEventWithId("WorkItemOpened", { title: "Invoices" });
    const fact = await makeEventWithId("FactAdded", {
      text: "Stripe renders invoices",
      sources: [SOURCE],
    });
    const decision = await makeEventWithId("DecisionMade", {
      choice: "Use Stripe",
      reason: "It renders invoices",
      basedOn: [fact.id],
      workItem: work.id,
      source: SOURCE,
    });
    await projector.apply([work.event, fact.event, decision.event]);
    expect((await projector.decisions())[0]).toMatchObject({
      workItem: work.id,
      basedOn: [fact.id],
      source: SOURCE,
    });
  });

  it("reads a fact's work item and section from its fields, or from older facts' entities", async () => {
    const projector = await setup();
    const work = await makeEventWithId("WorkItemOpened", { title: "Invoices" });
    const current = await makeEventWithId("FactAdded", {
      text: "Invoices show tax",
      sources: [SOURCE],
      workItem: work.id,
      section: "Requirements",
    });
    const legacy = await makeEventWithId("FactAdded", {
      text: "Use a queue",
      sources: [SOURCE],
      about: [
        `${LEGACY_WORK_ITEM_ENTITY_PREFIX}${work.id}`,
        `${LEGACY_SECTION_ENTITY_PREFIX}Design`,
      ],
    });
    const plain = await makeEventWithId("FactAdded", {
      text: "Not a section",
      sources: [SOURCE],
      about: [`${LEGACY_WORK_ITEM_ENTITY_PREFIX}${work.id}`],
    });
    await projector.apply([work.event, current.event, legacy.event, plain.event]);
    const facts = await projector.facts();
    const byId = (id: string) => facts.find((fact) => fact.id === id);
    expect(byId(current.id)).toMatchObject({
      workItem: work.id,
      section: "Requirements",
      about: [],
    });
    expect(byId(legacy.id)).toMatchObject({ workItem: work.id, section: "Design" });
    expect(byId(plain.id)).toMatchObject({ workItem: null, section: null });
  });

  it("names only visible work items and tasks in a fact's links", async () => {
    const projector = await setup();
    const work = await makeEventWithId("WorkItemOpened", { title: "Invoices" });
    const task = await makeEventWithId("TaskCreated", { title: "Parser" });
    const fact = await makeEventWithId("FactAdded", {
      text: "x",
      sources: [SOURCE],
      workItem: work.id,
      section: "Design",
      task: task.id,
    });
    // A link to a work item and a task whose own events never arrive.
    const dangling = await makeEventWithId("FactAdded", {
      text: "y",
      sources: [SOURCE],
      workItem: "d".repeat(64),
      task: "e".repeat(64),
    });
    await projector.apply([work.event, task.event, fact.event, dangling.event]);
    await projector.apply([
      makeEvent(
        "Retracted",
        { target: work.id, targetKind: "WorkItemOpened", reason: "x" },
        { ms: TEST_EPOCH_MS + 1 },
      ),
      makeEvent(
        "Retracted",
        { target: task.id, targetKind: "TaskCreated", reason: "x" },
        { ms: TEST_EPOCH_MS + 2 },
      ),
    ]);
    for (const view of await projector.facts()) {
      expect(view, view.text).toMatchObject({ workItem: null, task: null });
    }
  });

  it("lists members with their names, and the IDs retractions target", async () => {
    const projector = await setup();
    const fact = await makeEventWithId(
      "FactAdded",
      { text: "x", sources: [SOURCE] },
      { author: "bob" },
    );
    await projector.apply([
      makeEvent("MemberAdded", { member: TEST_CREATOR, name: "Ana Ruiz" }),
      fact.event,
      makeEvent(
        "Retracted",
        { target: fact.id, targetKind: "FactAdded", reason: "wrong" },
        { author: "bob", ms: TEST_EPOCH_MS + 1 },
      ),
    ]);
    expect(await projector.members()).toEqual([
      { id: TEST_CREATOR, name: "Ana Ruiz" },
      { id: "bob", name: null },
    ]);
    expect(await projector.retractedTargets()).toEqual([fact.id]);
  });
});

describe("the new event fields", () => {
  it("need a work item for a section, and one line for its heading", () => {
    const base = {
      v: 1,
      kind: "FactAdded",
      project: TEST_PROJECT,
      author: TEST_CREATOR,
      hlc: makeEvent("WorkItemOpened", { title: "x" }).hlc,
    };
    const body = { text: "x", sources: [SOURCE] };
    expect(() => parseEvent({ ...base, body: { ...body, section: "Design" } })).toThrow(
      /body\.section: a section needs a work item/,
    );
    expect(() =>
      parseEvent({ ...base, body: { ...body, workItem: "a".repeat(64), section: "two\nlines" } }),
    ).toThrow(EventValidationError);
    expect(() =>
      parseEvent({
        ...base,
        kind: "TemplateChosen",
        body: { template: "Not A Slug", version: 1 },
      }),
    ).toThrow(/body\.template: must be a template id/);
  });
});
