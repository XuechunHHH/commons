// "What changed" lines for renames, which LLD-08's rename events add.

import { formatHlc, parseEvent } from "@commons/core";
import { describe, expect, it } from "vitest";
import type { TaskCard } from "../shared/protocol";
import { changeLines } from "./changes";
import type { ProjectGraph } from "./project";

const AT = Date.UTC(2026, 11, 4, 12);
const WORK = "a".repeat(64);
const TASK = "b".repeat(64);
const ME = { id: "ana", name: "Ana" };

function event(kind: string, body: unknown, counter: number) {
  return {
    id: String(counter).repeat(64).slice(0, 64),
    event: parseEvent({
      v: 1,
      kind,
      project: "p",
      author: "ana",
      hlc: formatHlc({ ms: AT, counter, member: "ana" }),
      body,
    }),
  };
}

function graph(current: string[] = []): ProjectGraph {
  return {
    names: new Map([["ana", "Ana"]]),
    facts: new Map(),
    decisions: new Map(),
    supersedes: new Map(),
    basedOn: new Map(),
    decidedIn: new Map(),
    tasks: new Map([[TASK, { id: TASK, title: "Webhook retries" } as TaskCard]]),
    workItems: new Map([
      [
        WORK,
        { id: WORK, title: "Billing v2", goal: null, status: "open", opened: AT, closed: null },
      ],
    ]),
    continuedIn: new Map(),
    renames: new Map(current.map((id) => [id, "current" as const])),
    claims: [],
    handoffs: [],
    contradictions: [],
    creator: "ana",
    setup: new Map(),
  };
}

describe("change lines", () => {
  it("show work item and task renames with their current titles, and no line for a template choice", () => {
    const lines = changeLines(
      [
        event("WorkItemRenamed", { workItem: WORK, title: "Billing v2" }, 1),
        event("TaskRenamed", { task: TASK, title: "Webhook retries" }, 2),
        event("TemplateChosen", { template: "research", version: 1 }, 3),
      ],
      graph(["1".repeat(64), "2".repeat(64)]),
      ME,
      { from: AT, to: AT + 1 },
      { includeTaskCreated: false },
    );
    expect(lines).toEqual([
      {
        kind: "renamed",
        at: AT,
        target: "workItem",
        item: { id: WORK, title: "Billing v2" },
        author: { ...ME, me: true },
      },
      {
        kind: "renamed",
        at: AT,
        target: "task",
        item: { id: TASK, title: "Webhook retries" },
        author: { ...ME, me: true },
      },
    ]);
  });

  it("show no line for a rename the graph does not count", () => {
    // The work item's title was set by another event: this rename was
    // retracted, or made by someone who may not rename it.
    const lines = changeLines(
      [event("WorkItemRenamed", { workItem: WORK, title: "Hijacked" }, 1)],
      graph(["9".repeat(64)]),
      ME,
      { from: AT, to: AT + 1 },
      { includeTaskCreated: false },
    );
    expect(lines).toEqual([]);
  });

  it("show one line for two counted renames, with the current title", () => {
    const lines = changeLines(
      [
        event("WorkItemRenamed", { workItem: WORK, title: "Billing v1.5" }, 1),
        event("WorkItemRenamed", { workItem: WORK, title: "Billing v2" }, 2),
      ],
      graph(["2".repeat(64)]),
      ME,
      { from: AT, to: AT + 1 },
      { includeTaskCreated: false },
    );
    expect(lines.map((line) => line.kind === "renamed" && line.item.title)).toEqual(["Billing v2"]);
  });
});
