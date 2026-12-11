// L1 tests of the assistant's fourteen Commons tools, run directly against a
// project store on Relate's WebAssembly build: the success path of each
// tool, and the errors the daemon's MCP server gives for the same calls.

import { type EventBody, type EventKind, MAX_CLAIM_MS } from "@commons/core";
import { DEFAULT_ROW_LIMIT, TOOL_NAMES } from "@commons/core/tools";
import { describe, expect, it } from "vitest";
import { ProjectStore } from "../project";
import { wasmMemoryStore } from "../test-support";
import {
  PLAN_TOOL,
  PRIVATE_READ_NOTE,
  runTool,
  type ToolContext,
  ToolError,
  toolSpecs,
} from "./tools";

const ME = "member-me";
const OTHER = "member-other";
const NOW = Date.UTC(2026, 11, 4, 12, 0);

async function project(answer: boolean | "never" = "never") {
  let now = NOW;
  const asked: { title: string; detail: string }[] = [];
  const open = (me: string) =>
    ProjectStore.open({
      id: "project-tools",
      creator: ME,
      store,
      me: { id: me, name: me },
      now: () => now,
    });
  const store = wasmMemoryStore();
  const mine = await open(ME);
  await mine.write("MemberAdded", { member: ME, name: "Me" });
  const workItem = await mine.write("WorkItemOpened", { title: "Webhook work" });
  const task = await mine.write("TaskCreated", { title: "Webhook retries", workItem });
  const other = await mine.write("TaskCreated", { title: "Refund flow", workItem });
  let cursor: string | undefined;
  const context: ToolContext = {
    store: mine,
    me: ME,
    now: () => now,
    write: <K extends EventKind>(kind: K, body: EventBody<K>) =>
      mine.write(kind, body, { agent: "commons-assistant" }),
    cursor: { get: () => cursor, set: (hlc) => (cursor = hlc) },
    turn: { readPrivate: false },
    confirm: async (question) => {
      asked.push(question);
      if (answer === "never") {
        throw new Error("This test expects no question.");
      }
      return answer;
    },
  };
  return {
    context,
    store,
    task,
    other,
    workItem,
    asked,
    advance: (ms: number) => {
      now += ms;
    },
    run: (name: string, input: unknown) => runTool(context, name, input),
    teammate: () => open(OTHER),
  };
}

describe("the assistant's tools", () => {
  it("offers the fourteen Commons tools in the daemon's order, and the plan tool", () => {
    expect(toolSpecs().map((tool) => tool.name)).toEqual([...TOOL_NAMES, PLAN_TOOL]);
  });

  it("propose_update writes a proposal that waits for a person, and refuses a PR close", async () => {
    const p = await project();
    await p.context.store.write("SourceItemSeen", {
      system: "github",
      externalId: "example-org/billing#9",
      type: "issue",
      url: "https://github.com/example-org/billing/issues/9",
      title: "Round VAT",
      status: "open",
      state: "open",
      updatedAt: "2026-12-03T10:00:00Z",
      via: "browser",
    });
    const made = await p.run("propose_update", {
      target: "github:example-org/billing#9",
      change: [{ op: "set-state", to: "closed" }],
      reason: "Done",
    });
    expect(made.value).toMatchObject({ needs: "a person's approval" });
    expect(made.effects).toEqual([expect.objectContaining({ kind: "UpdateProposed" })]);
    const [proposal] = await p.context.store.projector.updateProposals();
    expect(proposal).toMatchObject({ state: "proposed", agent: "commons-assistant" });
    await expect(
      p.run("propose_update", {
        target: "github:example-org/billing#9",
        change: [{ op: "set-title", to: "x" }],
        reason: "x",
      }),
    ).rejects.toThrow(ToolError);
  });

  it("brief returns what changed since the last brief, and moves its cursor", async () => {
    const p = await project();
    const first = (await p.run("brief", { limit: 2 })).value as {
      changes: { rows: { kind: string }[]; truncated: boolean };
      next?: string;
    };
    expect(first.changes.rows.map((row) => row.kind)).toEqual(["MemberAdded", "WorkItemOpened"]);
    expect(first.changes.truncated).toBe(true);
    expect(first.next).toContain("call brief again");
    const second = (await p.run("brief", {})).value as {
      changes: { rows: { kind: string }[]; truncated: boolean };
    };
    expect(second.changes.rows.map((row) => row.kind)).toEqual(["TaskCreated", "TaskCreated"]);
    expect(second.changes.truncated).toBe(false);
    const third = (await p.run("brief", {})).value as { changes: { rows: unknown[] } };
    expect(third.changes.rows).toEqual([]);
  });

  it("claim takes a task for a duration, and refuses a past time or more than 7 days", async () => {
    const p = await project();
    const claimed = await p.run("claim", { task: p.task, until: "2h" });
    expect(claimed.value).toMatchObject({ recorded: "Claimed a task until 2026-12-04 14:00 UTC" });
    expect(claimed.effects).toEqual([
      expect.objectContaining({
        kind: "Claimed",
        link: { kind: "task", title: "Webhook retries" },
      }),
    ]);
    await expect(p.run("claim", { task: p.task, until: "2026-12-01T00:00:00Z" })).rejects.toThrow(
      '"until" must be in the future.',
    );
    await expect(p.run("claim", { task: p.task, until: NOW + MAX_CLAIM_MS + 1 })).rejects.toThrow(
      "at most 7 days",
    );
    await expect(p.run("claim", { task: p.task, until: "soon" })).rejects.toThrow(
      'a duration such as "90m"',
    );
  });

  it("tasks lists open tasks with live claims, and filters by status, work item, and words", async () => {
    const p = await project();
    await p.run("claim", { task: p.task, until: "1h" });
    const open = (await p.run("tasks", {})).value as {
      rows: { id: string; claims: { mine: boolean }[] }[];
    };
    expect(open.rows.map((row) => row.id)).toEqual([p.task, p.other]);
    expect(open.rows[0]?.claims).toEqual([expect.objectContaining({ mine: true })]);
    const byWords = (await p.run("tasks", { filter: { text: "refund" } })).value as {
      rows: { id: string }[];
    };
    expect(byWords.rows.map((row) => row.id)).toEqual([p.other]);
    const done = (await p.run("tasks", { filter: { status: "done" } })).value as {
      rows: unknown[];
    };
    expect(done.rows).toEqual([]);
    const inItem = (await p.run("tasks", { filter: { work_item: p.workItem } })).value as {
      rows: unknown[];
    };
    expect(inItem.rows).toHaveLength(2);
    await expect(p.run("tasks", { filter: { work_item: "nope" } })).rejects.toThrow(
      '"work_item" must be an ID',
    );
  });

  it("release gives back only this member's live claims, and says when there are none", async () => {
    const p = await project();
    await expect(p.run("release", { task: p.task })).rejects.toThrow("You hold no live claim");
    const teammate = await p.teammate();
    await teammate.write("Claimed", { task: p.task, until: NOW + 3_600_000 });
    await expect(p.run("release", { task: p.task })).rejects.toThrow("You hold no live claim");
    const claim = await p.run("claim", { task: p.task, until: "1h" });
    const released = await p.run("release", { task: p.task });
    expect(released.value).toEqual({ released: [(claim.value as { claim: string }).claim] });
    expect(released.effects).toEqual([expect.objectContaining({ kind: "Released" })]);
  });

  it("handoff records progress, and refuses a secret in done or remaining", async () => {
    const p = await project();
    const handed = await p.run("handoff", {
      task: p.task,
      done: "Moved sends to a queue",
      remaining: "Dedupe by event id",
    });
    expect(handed.value).toMatchObject({ recorded: "Handed off: done Moved sends to a queue" });
    await expect(
      p.run("handoff", {
        task: p.task,
        done: "Rotated",
        remaining: `Use sk_live_${"c".repeat(24)}`,
      }),
    ).rejects.toThrow('"remaining" looks like it contains a Stripe secret key');
    await expect(
      p.run("handoff", { task: "0".repeat(64), done: "a", remaining: "b" }),
    ).rejects.toThrow("No task has id");
  });

  it("timeline finds events by id, by a name in their values, or since a time", async () => {
    const p = await project();
    const byId = (await p.run("timeline", { entity: p.task })).value as {
      rows: { id: string; kind: string }[];
    };
    expect(byId.rows[0]).toMatchObject({ id: p.task, kind: "TaskCreated" });
    const byName = (await p.run("timeline", { entity: "refund" })).value as {
      rows: { what: string }[];
    };
    expect(byName.rows.map((row) => row.what)).toEqual(["Created task: Refund flow"]);
    // "task" is a field name in event bodies, but no value holds it.
    const field = (await p.run("timeline", { entity: "workItem" })).value as { rows: unknown[] };
    expect(field.rows).toEqual([]);
    p.advance(60_000);
    await p.run("claim", { task: p.task, until: "1h" });
    const since = (await p.run("timeline", { since: NOW + 30_000 })).value as {
      rows: { kind: string }[];
    };
    expect(since.rows.map((row) => row.kind)).toEqual(["Claimed"]);
    await expect(p.run("timeline", {})).rejects.toThrow('Pass "entity"');
    await expect(p.run("timeline", { entity: " " })).rejects.toThrow("must not be blank");
  });

  it("timeline never shows or searches retracted text, or a rename that does not count", async () => {
    const p = await project();
    const teammate = await p.teammate();
    // The teammate may not rename my work item, so its title stays.
    await teammate.write("WorkItemRenamed", { workItem: p.workItem, title: "Hijacked" });
    const fact = await p.context.store.write("FactAdded", {
      text: "Zebra token",
      sources: [{ kind: "file", ref: "a.md" }],
      scope: "project",
    });
    await p.context.store.write("Retracted", {
      target: fact,
      targetKind: "FactAdded",
      reason: "oops",
    });
    const rows = ((await p.run("timeline", { since: NOW })).value as { rows: { what: string }[] })
      .rows;
    const text = rows.map((row) => row.what).join("\n");
    expect(text).toContain("Renamed a work item");
    expect(text).toContain("Recorded a fact");
    expect(text).not.toMatch(/Hijacked|Zebra/);
    for (const entity of ["hijacked", "zebra"]) {
      expect(((await p.run("timeline", { entity })).value as { rows: unknown[] }).rows).toEqual([]);
    }
    const brief = (await p.run("brief", {})).value as { counts: Record<string, number> };
    expect(brief.counts).not.toHaveProperty("WorkItemRenamed");
  });

  it("timeline keeps a replaced rename's title, and hides a retracted work item's renames", async () => {
    const p = await project();
    const write = p.context.store.write.bind(p.context.store);
    await write("WorkItemRenamed", { workItem: p.workItem, title: "Payments" });
    await write("WorkItemRenamed", { workItem: p.workItem, title: "Invoicing" });
    const whats = async (args: Record<string, unknown>) =>
      ((await p.run("timeline", args)).value as { rows: { what: string }[] }).rows.map(
        (row) => row.what,
      );
    expect(await whats({ entity: "payments" })).toEqual(["Renamed a work item to: Payments"]);
    const brief = (await p.run("brief", {})).value as { changes: { rows: { what: string }[] } };
    expect(
      brief.changes.rows.map((row) => row.what).filter((what) => what.startsWith("Renamed")),
    ).toEqual(["Renamed a work item to: Invoicing"]);
    const gone = await write("WorkItemOpened", { title: "Secret plan" });
    await write("WorkItemRenamed", { workItem: gone, title: "Secretname" });
    await write("Retracted", { target: gone, targetKind: "WorkItemOpened", reason: "oops" });
    expect(await whats({ entity: "secretname" })).toEqual([]);
  });

  it("recall finds a decision as of a past time, and work lists work items", async () => {
    const p = await project(true);
    const decided = await p.run("decide", { choice: "Queue webhooks", reason: "Timeouts" });
    const id = (decided.value as { id: string }).id;
    p.advance(60_000);
    await p.run("decide", { choice: "Queue webhooks in Redis", reason: "Durable", supersedes: id });
    const now = (await p.run("recall", { query: "queue webhooks" })).value as {
      decisions: { rows: { id: string; current: boolean }[] };
    };
    expect(now.decisions.rows.find((row) => row.id === id)?.current).toBe(false);
    const before = (await p.run("recall", { query: "queue", as_of: NOW })).value as {
      decisions: { rows: { current: boolean }[] };
    };
    expect(before.decisions.rows).toEqual([expect.objectContaining({ current: true })]);
    await expect(p.run("recall", { query: "a" })).rejects.toThrow("at least one word");
    const work = (await p.run("work", {})).value as {
      rows: { title: string; open_tasks: number }[];
    };
    expect(work.rows).toEqual([expect.objectContaining({ title: "Webhook work", open_tasks: 2 })]);
  });

  it("why walks a decision back through what it replaced, with each step's facts", async () => {
    const p = await project(true);
    const fact = (
      await p.run("remember", {
        text: "Webhook handlers time out after 10 seconds",
        source: { kind: "url", ref: "https://example.com/webhooks" },
      })
    ).value as { id: string };
    const first = (await p.run("decide", { choice: "Queue webhooks", reason: "Timeouts" }))
      .value as { id: string };
    p.advance(60_000);
    await p.run("decide", {
      choice: "Queue webhooks in Redis",
      reason: "Durable",
      supersedes: first.id,
      based_on: [fact.id],
    });
    const found = (await p.run("why", { decision: first.id })).value as {
      chain: {
        rows: {
          hop: number;
          choice: string;
          asked: boolean;
          based_on: { facts: { text: string; sources: string[] }[] };
        }[];
      };
    };
    expect(found.chain.rows.map((hop) => [hop.hop, hop.choice, hop.asked])).toEqual([
      [0, "Queue webhooks in Redis", false],
      [1, "Queue webhooks", true],
    ]);
    expect(found.chain.rows[0]?.based_on.facts).toEqual([
      expect.objectContaining({
        text: "Webhook handlers time out after 10 seconds",
        sources: ["url: https://example.com/webhooks"],
      }),
    ]);
    // The fact is private, so the turn now asks before any shared write.
    expect(p.context.turn.readPrivate).toBe(true);
    await expect(p.run("why", { decision: "carrier pigeons" })).rejects.toThrow(
      "No decision's choice holds",
    );
  });

  it("refuses an unknown tool, arguments that aren't JSON, and arguments of the wrong shape", async () => {
    const p = await project();
    await expect(p.run("delete_everything", {})).rejects.toThrow(
      'There is no tool named "delete_everything".',
    );
    await expect(p.run("brief", undefined)).rejects.toThrow("not a JSON object");
    await expect(p.run("remember", { text: "x" })).rejects.toThrow(ToolError);
    await expect(p.run("brief", { limit: DEFAULT_ROW_LIMIT * 100 })).rejects.toThrow(
      "The arguments are not valid",
    );
  });

  it("asks before recording a fact for the whole project, and keeps it private when declined", async () => {
    const declined = await project(false);
    const fact = {
      text: "Our webhook secret rotates monthly",
      source: { kind: "file", ref: "ops/rotation.md" },
      scope: "project",
    };
    await expect(declined.run("remember", fact)).rejects.toThrow(
      "declined to record this fact for the whole project",
    );
    expect(declined.asked).toEqual([
      expect.objectContaining({ title: "Record this fact for the whole project?" }),
    ]);
    expect(await declined.context.store.projector.facts()).toEqual([]);
    const allowed = await project(true);
    const recorded = await allowed.run("remember", fact);
    expect(recorded.value).toMatchObject({ scope: "project" });
    const kept = await project();
    await kept.run("remember", { ...fact, scope: undefined });
    expect(kept.asked).toEqual([]);
  });

  it("asks before a decision replaces another, naming both", async () => {
    const p = await project(false);
    p.context.confirm = async () => true;
    const first = await p.run("decide", { choice: "Email PDFs", reason: "Simple" });
    const id = (first.value as { id: string }).id;
    const questions: { title: string; detail: string }[] = [];
    p.context.confirm = async (question) => {
      questions.push(question);
      return false;
    };
    await expect(
      p.run("decide", { choice: "Use Stripe invoices", reason: "Less code", supersedes: id }),
    ).rejects.toThrow("declined to replace that decision");
    expect(questions[0]?.detail).toContain("Replaces: Email PDFs");
    const current = (await p.context.store.projector.decisions()).filter((d) => d.current);
    expect(current.map((d) => d.choice)).toEqual(["Email PDFs"]);
  });

  it("asks before any shared write once the turn has read a private fact", async () => {
    const p = await project(false);
    await p.run("remember", {
      text: "The customer's contract renews at 40k",
      source: { kind: "other", ref: "call notes" },
    });
    // A read that returns no private fact leaves shared writes unasked.
    await p.run("work", {});
    expect(p.context.turn.readPrivate).toBe(false);
    await p.run("recall", { query: "contract renews" });
    expect(p.context.turn.readPrivate).toBe(true);
    await expect(
      p.run("decide", { choice: "Sync notes", reason: "The contract renews at 40k" }),
    ).rejects.toThrow("declined to share this decision");
    await expect(
      p.run("handoff", { task: p.task, done: "Read notes", remaining: "Renews at 40k" }),
    ).rejects.toThrow("declined to share this handoff");
    expect(p.asked.map((question) => question.title)).toEqual([
      "Share this decision with the project?",
      "Share this handoff with the project?",
    ]);
    expect(p.asked.every((question) => question.detail.includes(PRIVATE_READ_NOTE))).toBe(true);
    expect(await p.context.store.projector.decisions()).toEqual([]);
  });

  it("leaves shared writes unasked when the turn read no private fact", async () => {
    const p = await project();
    await p.run("recall", { query: "webhook" });
    await p.run("tasks", {});
    expect(p.context.turn.readPrivate).toBe(false);
    await p.run("decide", { choice: "Queue webhooks", reason: "Timeouts" });
    await p.run("handoff", { task: p.task, done: "Half", remaining: "Rest" });
    expect(p.asked).toEqual([]);
  });
});
