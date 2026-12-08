// `Projector.renames` restates `placeTitle`'s rule as a query. Over random
// arrival orders and random subsets of one set of events, it must count a
// rename exactly when the rule does, and mark as current exactly the rename
// that set its item's title.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseHlc } from "./clock.js";
import type { Event } from "./events.js";
import {
  makeEventWithId,
  nodeMemoryStore,
  openTestProjector,
  TEST_CREATOR,
} from "./test-support.js";

// "ana" created the project. "bob" writes the items; "cy" may rename neither.
const CREATOR = TEST_CREATOR;

interface Fixture {
  events: { id: string; event: Event }[];
  // Each rename: its item's create, its author, and the retraction that names it, if any.
  renames: { id: string; item: string; author: string; ms: number; retractedBy?: string }[];
  // Each item's create, with its author and the retraction of it, if any.
  items: Map<string, { author: string; retractedBy?: string }>;
}

async function fixture(): Promise<Fixture> {
  let ms = 0;
  const at = (author: string) => ({ author, ms: ++ms });
  const work = await makeEventWithId("WorkItemOpened", { title: "Billing" }, at("bob"));
  const gone = await makeEventWithId("WorkItemOpened", { title: "Secret plan" }, at("bob"));
  const task = await makeEventWithId("TaskCreated", { title: "Parser" }, at("bob"));
  const renameWork = (title: string, author: string) =>
    makeEventWithId("WorkItemRenamed", { workItem: work.id, title }, at(author));
  const own = await renameWork("Payments", "bob");
  const outsider = await renameWork("Hijacked", "cy");
  const byCreator = await renameWork("Invoicing", CREATOR);
  const retractedRename = await renameWork("Oops", "bob");
  const ofGone = await makeEventWithId(
    "WorkItemRenamed",
    { workItem: gone.id, title: "Secretname" },
    at("bob"),
  );
  const taskRename = await makeEventWithId(
    "TaskRenamed",
    { task: task.id, title: "Parser v2" },
    at("bob"),
  );
  const taskOutsider = await makeEventWithId(
    "TaskRenamed",
    { task: task.id, title: "Nope" },
    at("cy"),
  );
  const retractRename = await makeEventWithId(
    "Retracted",
    { target: retractedRename.id, targetKind: "WorkItemRenamed", reason: "r" },
    at("bob"),
  );
  // Neither of these counts: cy may not take back bob's rename, and the
  // second names the wrong kind for its target.
  const disallowed = await makeEventWithId(
    "Retracted",
    { target: own.id, targetKind: "WorkItemRenamed", reason: "r" },
    at("cy"),
  );
  const wrongKind = await makeEventWithId(
    "Retracted",
    { target: taskRename.id, targetKind: "WorkItemRenamed", reason: "r" },
    at("bob"),
  );
  const retractGone = await makeEventWithId(
    "Retracted",
    { target: gone.id, targetKind: "WorkItemOpened", reason: "r" },
    at("bob"),
  );
  const all = [
    work,
    gone,
    task,
    own,
    outsider,
    byCreator,
    retractedRename,
    ofGone,
    taskRename,
    taskOutsider,
    retractRename,
    disallowed,
    wrongKind,
    retractGone,
  ];
  const msOf = (made: { event: { hlc: string } }) => parseHlc(made.event.hlc).ms;
  return {
    events: all.map(({ id, event }) => ({ id, event: event as Event })),
    renames: [
      { id: own.id, item: work.id, author: "bob", ms: msOf(own) },
      { id: outsider.id, item: work.id, author: "cy", ms: msOf(outsider) },
      { id: byCreator.id, item: work.id, author: CREATOR, ms: msOf(byCreator) },
      {
        id: retractedRename.id,
        item: work.id,
        author: "bob",
        ms: msOf(retractedRename),
        retractedBy: retractRename.id,
      },
      { id: ofGone.id, item: gone.id, author: "bob", ms: msOf(ofGone) },
      { id: taskRename.id, item: task.id, author: "bob", ms: msOf(taskRename) },
      { id: taskOutsider.id, item: task.id, author: "cy", ms: msOf(taskOutsider) },
    ],
    items: new Map([
      [work.id, { author: "bob" }],
      [gone.id, { author: "bob", retractedBy: retractGone.id }],
      [task.id, { author: "bob" }],
    ]),
  };
}

describe("Projector.renames", () => {
  it("counts a rename as placeTitle does, and marks the one that set the title, in any order", async () => {
    const { events, renames, items } = await fixture();
    await fc.assert(
      fc.asyncProperty(fc.shuffledSubarray(events, { minLength: 0 }), async (arrived) => {
        const projector = await openTestProjector(nodeMemoryStore());
        for (const { event } of arrived) {
          await projector.apply(event);
        }
        const here = new Set(arrived.map(({ id }) => id));
        // The rule, from the events alone: the item was created and not
        // retracted, the rename is not retracted, and its author wrote the
        // item or created the project.
        const counted = renames.filter((rename) => {
          const item = items.get(rename.item);
          return (
            here.has(rename.id) &&
            here.has(rename.item) &&
            item !== undefined &&
            (item.retractedBy === undefined || !here.has(item.retractedBy)) &&
            (rename.retractedBy === undefined || !here.has(rename.retractedBy)) &&
            (rename.author === item.author || rename.author === CREATOR)
          );
        });
        const expected = counted.map((rename) => rename.id).sort();
        const found = await projector.renames();
        expect([...found.keys()].sort()).toEqual(expected);
        // Current: exactly the renames that hold an item's title in the views.
        const titleEvents = [...(await projector.workItems()), ...(await projector.tasks())]
          .map((view) => view.titleEvent)
          .filter((id) => renames.some((rename) => rename.id === id))
          .sort();
        const current = [...found]
          .filter(([, standing]) => standing === "current")
          .map(([id]) => id)
          .sort();
        expect(current).toEqual(titleEvents);
        // Each visible item's title is its latest counted rename, or its create.
        for (const view of [...(await projector.workItems()), ...(await projector.tasks())]) {
          const latest = counted
            .filter((rename) => rename.item === view.id)
            .sort((a, b) => a.ms - b.ms)
            .at(-1);
          expect(view.titleEvent).toBe(latest?.id ?? view.id);
        }
        // Asking for some IDs gives the same answers for those.
        const some = expected.slice(0, 2);
        expect([...(await projector.renames(some))].sort()).toEqual(
          [...found].filter(([id]) => some.includes(id)).sort(),
        );
      }),
      { numRuns: 60 },
    );
  }, 120_000);
});
