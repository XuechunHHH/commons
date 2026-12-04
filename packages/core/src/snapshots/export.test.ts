import { describe, expect, it } from "vitest";
import { formatHlc } from "../clock.js";
import { EventIntegrityError, GRAPH_LABELS } from "../projector.js";
import {
  makeEvent,
  openTestProjector,
  STORE_BUILDS,
  TEST_CREATOR,
  TEST_EPOCH_MS,
  TEST_PROJECT,
} from "../test-support.js";
import { importProject, readStoredEventIds, readStoredEvents } from "./export.js";
import { sampleHistory } from "./test-support.js";

// Importing 1,200 events takes about 6 seconds on CI runners, past vitest's 5-second default.
const LARGE_IMPORT_TIMEOUT_MS = 30_000;

describe.each(STORE_BUILDS)("import on $name", ({ open }) => {
  it("export then import gives an identical dump", async () => {
    const source = open();
    const live = await openTestProjector(source);
    const events = (await sampleHistory()).flat();
    await live.apply(events.map(({ event }) => event));
    // A copy that arrived with a signature keeps it through import.
    const [first] = events;
    await live.apply({ ...first?.event, sig: "sig-a" });

    const imported = await openTestProjector(open());
    const result = await importProject(source, imported);
    expect(result.outcomes.filter((o) => o.status === "applied")).toHaveLength(events.length);
    expect(await imported.dump()).toBe(await live.dump());
    expect(await readStoredEventIds(source)).toEqual(events.map(({ id }) => id).sort());
    expect((await readStoredEvents(source)).filter((event) => event.sig === "sig-a")).toHaveLength(
      1,
    );
  });

  it("refuses a file whose stored event no longer hashes to its ID", async () => {
    const source = open();
    const live = await openTestProjector(source);
    const [[member]] = (await sampleHistory()) as [[{ event: unknown; id: string }]];
    await live.apply(member.event);
    await source.run(`MATCH (e:${GRAPH_LABELS.event} {id: $id}) SET e.json = $json`, {
      id: member.id,
      json: JSON.stringify({ ...(member.event as object), body: { member: "ana", name: "Eve" } }),
    });
    await expect(importProject(source, await openTestProjector(open()))).rejects.toThrow(
      EventIntegrityError,
    );
  });

  it(
    "imports more events than one apply call may hold",
    async () => {
      const source = open();
      const live = await openTestProjector(source);
      const events = Array.from({ length: 1200 }, (_, index) =>
        makeEvent("TaskCreated", { title: `Task ${index}` }, { ms: TEST_EPOCH_MS + index }),
      );
      for (let start = 0; start < events.length; start += 500) {
        await live.apply(events.slice(start, start + 500));
      }

      const imported = await openTestProjector(open());
      const result = await importProject(source, imported);
      expect(result.outcomes).toHaveLength(events.length);
      expect(result.outcomes.every((outcome) => outcome.status === "applied")).toBe(true);
      expect(await imported.dump()).toBe(await live.dump());
    },
    LARGE_IMPORT_TIMEOUT_MS,
  );

  it("keeps an event of a newer version through export and import", async () => {
    const source = open();
    const live = await openTestProjector(source);
    const newer = {
      v: 2,
      kind: "TaskCreated",
      project: TEST_PROJECT,
      author: TEST_CREATOR,
      hlc: formatHlc({ ms: TEST_EPOCH_MS, counter: 0, member: TEST_CREATOR }),
      body: { title: "From the future", priority: "high" },
    };
    const [stored] = (await live.apply(newer)).outcomes;
    expect(stored?.status).toBe("skipped");

    expect(await readStoredEvents(source)).toEqual([newer]);
    const target = open();
    const result = await importProject(source, await openTestProjector(target));
    expect(result.outcomes).toEqual([stored]);
    expect(await readStoredEvents(target)).toEqual([newer]);
    expect(await readStoredEventIds(target)).toEqual(await readStoredEventIds(source));
  });
});
