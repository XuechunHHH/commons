import { describe, expect, it } from "vitest";
import { EventIntegrityError, GRAPH_LABELS } from "../projector.js";
import { openTestProjector, STORE_BUILDS } from "../test-support.js";
import { importProject, readStoredEventIds, readStoredEvents } from "./export.js";
import { sampleHistory } from "./test-support.js";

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
});
