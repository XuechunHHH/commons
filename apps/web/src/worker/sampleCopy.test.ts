// L1 tests for "Copy into a real project": the copy is a synced project this
// device owns, every event in it is this member's with no agent, its story
// counts match the sample's, provenance names each item's original author,
// and `check` still flags the one decision. sync.test.ts covers a teammate
// joining a copy over a real relay, which verifies every signature.

import { EVENT_SCHEMA_VERSION, formatHlc, parseEvent, parseHlc } from "@commons/core";
import { describe, expect, it } from "vitest";
import { SAMPLE_ID } from "../shared/sample";
import { ProjectStore } from "./project";
import { provenanceOf, SAMPLE_COPY_END_MS, sampleCopyEvents } from "./sampleCopy";
import { storeNameOf } from "./service";
import { readSample, startTestService, wasmMemoryStore } from "./test-support";

const NOW = Date.UTC(2026, 11, 10, 22, 0);

async function storyCounts(
  service: Awaited<ReturnType<typeof startTestService>>["service"],
  project: string,
) {
  const [decisions, facts, tasks, board, updates, check] = await Promise.all([
    service.handle("decisions", { project }),
    service.handle("facts", { project }),
    service.handle("tasks", { project, now: NOW }),
    service.handle("board", { project, now: NOW }),
    service.handle("updates", { project }),
    service.handle("check", { project }),
  ]);
  return {
    decisions: decisions.length,
    current: decisions.filter((decision) => decision.current).length,
    facts: facts.length,
    tasks: tasks.map((task) => `${task.title}: ${task.status}`).sort(),
    cards: board.cards.length,
    updates: updates.rows.length,
    open: updates.open,
    flags: check.flags.map((flag) => `${flag.kind}: ${flag.decision.choice}`),
  };
}

describe("copying the sample", () => {
  it("makes a synced project of this member's events, with the sample's story", async () => {
    const { service, stores } = await startTestService();
    const { id } = await service.handle("copySample", {});
    expect(id).not.toBe(SAMPLE_ID);

    const header = await service.handle("header", { project: id });
    expect(header.sample).toBe(false);
    expect(header.name).toBe("Billing rewrite copy");
    expect(header.members.map((member) => member.id)).toEqual([service.me.id]);

    // Every event is this member's, for this project, with no agent named.
    const store = stores.get(await storeNameOf(id));
    const rows = (await store?.run("MATCH (e:Event) RETURN e.json AS json")) ?? [];
    const events = rows.map(
      (row) => JSON.parse(String(row.json)) as { author: string; project: string; agent?: string },
    );
    const sample = readSample();
    expect(events).toHaveLength(sample.events.length - 3 + 1);
    for (const event of events) {
      expect(event.author).toBe(service.me.id);
      expect(event.project).toBe(id);
      expect(event.agent).toBeUndefined();
    }

    const copy = await storyCounts(service, id);
    expect(copy).toEqual(await storyCounts(service, SAMPLE_ID));
    expect(copy.flags).toEqual(["changed: Use Stripe invoices, not our own PDFs"]);
    expect((await service.handle("brief", { project: id, now: NOW })).toCheck.flags).toHaveLength(
      1,
    );

    // The sample itself is untouched.
    expect((await service.handle("header", { project: SAMPLE_ID })).sample).toBe(true);
  });

  it("names each item's original person or agent", async () => {
    const { service } = await startTestService();
    const { id } = await service.handle("copySample", {});
    const facts = await service.handle("facts", { project: id });
    const fourDays = facts.find((fact) => fact.text.startsWith("Rendering PDFs ourselves"));
    expect(fourDays?.sources.map((source) => source.ref)).toContain(
      "From the sample: Ana Ruiz's Claude",
    );
    const vat = facts.find((fact) => fact.text.startsWith("The legacy scripts round VAT"));
    expect(vat?.sources.at(-1)?.ref).toBe("From the sample: Bob Okafor's Codex");
    const cents = (await service.handle("decisions", { project: id })).find(
      (decision) => decision.choice === "Store money as integer cents",
    );
    expect(cents?.reason.endsWith("From the sample: Chen Wei.")).toBe(true);
    expect(cents?.agent).toBeNull();
  });

  it("keeps the story's order and spacing, ending just before the copy", async () => {
    const sample = readSample();
    const events = await sampleCopyEvents({
      events: sample.events,
      project: "copy-project",
      member: "me",
      memberAdded: { member: "me", name: "Me" },
      now: NOW,
    });
    const times = events.map((event) => parseHlc(event.hlc).ms);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(new Set(times).size).toBe(times.length);
    expect(times.at(-1)).toBe(NOW - SAMPLE_COPY_END_MS);
    const storyTimes = sample.events.map((event) => parseHlc((event as { hlc: string }).hlc).ms);
    expect((times.at(-1) ?? 0) - (times[0] ?? 0)).toBe(
      Math.max(...storyTimes) - Math.min(...storyTimes),
    );
    expect(events[0]?.kind).toBe("MemberAdded");
    expect(events.filter((event) => event.kind === "MemberAdded")).toHaveLength(1);
    expect(events.every((event) => event.author === "me" && event.project === "copy-project")).toBe(
      true,
    );
    expect(provenanceOf("Ana Ruiz", undefined)).toBe("From the sample: Ana Ruiz");
  });

  it("makes one copy at a time, and each click makes a new project", async () => {
    const { service } = await startTestService();
    const [first, second] = await Promise.allSettled([
      service.handle("copySample", {}),
      service.handle("copySample", {}),
    ]);
    expect(first.status).toBe("fulfilled");
    expect(second.status).toBe("rejected");
    const again = await service.handle("copySample", {});
    const overview = await service.handle("overview", { now: NOW });
    expect(JSON.stringify(overview)).toContain(again.id);
    expect(first.status === "fulfilled" && first.value.id).not.toBe(again.id);
  });
});

describe("ProjectStore.publish", () => {
  it("refuses another member's event, another project's, and one dated in the future", async () => {
    const me = { id: "me", name: "Me" };
    const store = await ProjectStore.open({
      id: "p",
      creator: "me",
      store: wasmMemoryStore(),
      me,
      now: () => NOW,
    });
    const event = (author: string, project: string, ms: number) =>
      parseEvent({
        v: EVENT_SCHEMA_VERSION,
        kind: "MemberAdded",
        project,
        author,
        hlc: formatHlc({ ms, counter: 0, member: author }),
        body: { member: author, name: author },
      });
    await expect(store.publish(event("ana", "p", NOW))).rejects.toThrow(/this member/);
    await expect(store.publish(event("me", "q", NOW))).rejects.toThrow(/this project/);
    await expect(store.publish(event("me", "p", NOW + 3_600_000))).rejects.toThrow(/future/);
    expect(await store.publish(event("me", "p", NOW - 1_000))).toMatch(/^[0-9a-f]{64}$/);
  });
});
