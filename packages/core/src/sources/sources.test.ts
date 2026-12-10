// Source items (LLD-10): the event's validation, the derived ID, the
// Projector's rules (latest version wins in any arrival order, IN and
// REFERS_TO, citing, retraction), dedupe, the secret scrub, and the views.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Event, EventValidationError, MAX_EXCERPT_LENGTH, parseEvent } from "../events.js";
import {
  makeEvent,
  makeEventWithId,
  nodeMemoryStore,
  openTestProjector,
  TEST_EPOCH_MS,
  TEST_PROJECT,
} from "../test-support.js";
import { SECRET_PLACEHOLDER } from "../tools/secrets.js";
import { MAX_IMPORT_ITEMS, reachedBudget } from "./budgets.js";
import { formatSourceRef, parseSourceRef, sourceEntityId } from "./ids.js";
import { needsWrite, type SourceItemBody, scrubSourceItem, sourceContentHash } from "./item.js";
import { boardCards, currentSourceItems, milestones } from "./views.js";

const REPO = "example-org/billing";

function issue(number: number, overrides: Partial<SourceItemBody> = {}): SourceItemBody {
  return {
    system: "github",
    externalId: `${REPO}#${number}`,
    type: "issue",
    url: `https://github.com/${REPO}/issues/${number}`,
    title: `Issue ${number}`,
    status: "open",
    state: "open",
    updatedAt: "2026-12-01T10:00:00Z",
    via: "daemon",
    ...overrides,
  };
}

const MILESTONE: SourceItemBody = {
  system: "github",
  externalId: `${REPO}/milestone/1`,
  type: "milestone",
  url: `https://github.com/${REPO}/milestone/1`,
  title: "December launch",
  status: "open",
  updatedAt: "2026-12-01T09:00:00Z",
  fields: { due: "2026-12-18" },
  via: "daemon",
};

function seen(body: SourceItemBody, options: { author?: string; ms?: number } = {}) {
  return makeEvent("SourceItemSeen", body, {
    author: options.author,
    ms: TEST_EPOCH_MS + (options.ms ?? 0),
  });
}

describe("SourceItemSeen validation", () => {
  const valid = seen(issue(1));

  function withBody(body: Record<string, unknown>): unknown {
    return { ...valid, body: { ...valid.body, ...body } };
  }

  it("accepts an item on its system's host", () => {
    expect(parseEvent(valid).kind).toBe("SourceItemSeen");
    expect(
      parseEvent(
        withBody({
          system: "notion",
          externalId: "2b9c0d3e-1f2a-4b5c-8d9e-0a1b2c3d4e5f",
          type: "row",
          url: "https://www.notion.so/Tasks-2b9c0d3e1f2a4b5c8d9e0a1b2c3d4e5f",
        }),
      ).kind,
    ).toBe("SourceItemSeen");
  });

  it.each([
    ["http", "http://github.com/example-org/billing/issues/1"],
    ["another host", "https://gist.github.com/example-org/1"],
    ["a look-alike host", "https://github.com.example.org/issues/1"],
    ["a user name", "https://ana@github.com/example-org/billing/issues/1"],
    ["a port", "https://github.com:8443/example-org/billing/issues/1"],
    ["an escape the parser decodes", "https://github.com/%2e%2e/issues/1"],
    ["a path the parser rewrites", "https://github.com/a/../issues/1"],
    ["a space", "https://github.com/example org/issues/1"],
    ["a javascript URL", "javascript:alert(1)"],
    ["the other system's host", "https://www.notion.so/page-1"],
  ])("refuses a url with %s", (_, url) => {
    expect(() => parseEvent(withBody({ url }))).toThrow(EventValidationError);
  });

  it("refuses an item beyond the LLD's size limits", () => {
    expect(() => parseEvent(withBody({ excerpt: "x".repeat(MAX_EXCERPT_LENGTH + 1) }))).toThrow(
      EventValidationError,
    );
    expect(() => parseEvent(withBody({ externalId: "x".repeat(513) }))).toThrow(
      EventValidationError,
    );
    expect(() => parseEvent(withBody({ externalId: "owner/repo #1" }))).toThrow(
      EventValidationError,
    );
    expect(() => parseEvent(withBody({ state: "s".repeat(65) }))).toThrow(EventValidationError);
    const fields = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`f${i}`, "v"]));
    expect(() => parseEvent(withBody({ fields }))).toThrow(EventValidationError);
    expect(() => parseEvent(withBody({ fields: { labels: "v".repeat(257) } }))).toThrow(
      EventValidationError,
    );
    expect(() => parseEvent(withBody({ fields: { ["k".repeat(65)]: "v" } }))).toThrow(
      EventValidationError,
    );
    expect(() =>
      parseEvent(withBody({ links: Array.from({ length: 65 }, (_, i) => `${REPO}#${i}`) })),
    ).toThrow(EventValidationError);
    expect(() => parseEvent(withBody({ updatedAt: "2026-12-01T10:00:00+01:00" }))).toThrow(
      EventValidationError,
    );
    expect(() => parseEvent(withBody({ token: "x" }))).toThrow(EventValidationError);
    // A time after the event's own would win over every real import.
    expect(() => parseEvent(withBody({ updatedAt: "9999-12-31T23:59:59Z" }))).toThrow(
      EventValidationError,
    );
  });
});

describe("sourceEntityId and source references", () => {
  it("is the same for every importer, and differs by project, system, and item", async () => {
    const id = await sourceEntityId(TEST_PROJECT, "github", `${REPO}#1`);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(await sourceEntityId(TEST_PROJECT, "github", `${REPO}#1`)).toBe(id);
    expect(await sourceEntityId("other", "github", `${REPO}#1`)).not.toBe(id);
    expect(await sourceEntityId(TEST_PROJECT, "notion", `${REPO}#1`)).not.toBe(id);
    expect(await sourceEntityId(TEST_PROJECT, "github", `${REPO}#2`)).not.toBe(id);
  });

  it("names the same node whoever imports the item", async () => {
    const projector = await openTestProjector();
    await projector.apply([seen(issue(1), { author: "ana" }), seen(issue(1), { author: "bob" })]);
    const items = await projector.sourceItems();
    expect(items.map((item) => item.id)).toEqual([
      await sourceEntityId(TEST_PROJECT, "github", `${REPO}#1`),
    ]);
  });

  it("reads github: and notion: references, and nothing else", () => {
    expect(parseSourceRef(`github:${REPO}#12`)).toEqual({
      system: "github",
      externalId: `${REPO}#12`,
    });
    expect(formatSourceRef({ system: "notion", externalId: "abc" })).toBe("notion:abc");
    expect(parseSourceRef("gitlab:x#1")).toBeNull();
    expect(parseSourceRef("github:")).toBeNull();
    expect(parseSourceRef("github:a b")).toBeNull();
    expect(parseSourceRef(`github:${"x".repeat(513)}`)).toBeNull();
  });
});

describe("the Projector's source items", () => {
  it("keeps the latest updatedAt, then the latest clock, then the lowest event ID", async () => {
    const projector = await openTestProjector();
    const old = seen(issue(1, { title: "Old", updatedAt: "2026-12-01T10:00:00Z" }), { ms: 50 });
    const newer = seen(issue(1, { title: "New", updatedAt: "2026-12-02T10:00:00Z" }), { ms: 0 });
    // An older version arriving later changes nothing.
    await projector.apply(newer);
    await projector.apply(old);
    expect((await projector.sourceItems())[0]?.title).toBe("New");

    const sameTime = seen(issue(1, { title: "Later clock", updatedAt: "2026-12-02T10:00:00Z" }), {
      ms: 10,
    });
    await projector.apply(sameTime);
    expect((await projector.sourceItems())[0]?.title).toBe("Later clock");

    const a = await makeEventWithId(
      "SourceItemSeen",
      issue(2, { title: "A", updatedAt: "2026-12-02T10:00:00Z" }),
      { ms: TEST_EPOCH_MS + 5 },
    );
    const b = await makeEventWithId(
      "SourceItemSeen",
      issue(2, { title: "B", updatedAt: "2026-12-02T10:00:00Z" }),
      { ms: TEST_EPOCH_MS + 5 },
    );
    await projector.apply([a.event, b.event]);
    const lowest = a.id < b.id ? "A" : "B";
    const item = (await projector.sourceItems()).find((row) => row.externalId === `${REPO}#2`);
    expect(item?.title).toBe(lowest);
  });

  it("links IN to the parent and REFERS_TO the links, from the winning version", async () => {
    const projector = await openTestProjector();
    const milestone = await sourceEntityId(TEST_PROJECT, "github", MILESTONE.externalId);
    const one = await sourceEntityId(TEST_PROJECT, "github", `${REPO}#1`);
    const pull = issue(5, {
      type: "pull",
      url: `https://github.com/${REPO}/pull/5`,
      parent: MILESTONE.externalId,
      links: [`${REPO}#1`],
    });
    await projector.apply([seen(pull), seen(MILESTONE)]);
    let rows = await projector.sourceItems();
    let found = rows.find((row) => row.type === "pull");
    // #1 is not imported yet: the link waits on a node no reader shows.
    expect(found?.parent).toBe(milestone);
    expect(found?.links).toEqual([]);
    await projector.apply(seen(issue(1)));
    rows = await projector.sourceItems();
    found = rows.find((row) => row.type === "pull");
    expect(found?.links).toEqual([one]);
    // The lookup by ID reads the same view as the full list.
    expect(await projector.sourceItem(found?.id ?? "")).toEqual(found);
    expect(await projector.sourceItem("0".repeat(64))).toBeNull();
    expect(rows.find((row) => row.id === one)?.referredBy).toEqual([found?.id]);
    // A newer version without the parent or links drops them.
    await projector.apply(
      seen({ ...pull, parent: undefined, links: undefined, updatedAt: "2026-12-03T00:00:00Z" }),
    );
    found = (await projector.sourceItems()).find((row) => row.type === "pull");
    expect(found?.parent).toBeNull();
    expect(found?.links).toEqual([]);
  });

  it("hides every version on retraction, and the connector skips the item after", async () => {
    const projector = await openTestProjector();
    const item = await sourceEntityId(TEST_PROJECT, "github", `${REPO}#1`);
    const v1 = await makeEventWithId("SourceItemSeen", issue(1, { excerpt: "Body one" }), {
      author: "bob",
    });
    const v2 = await makeEventWithId(
      "SourceItemSeen",
      issue(1, { excerpt: "Body two", updatedAt: "2026-12-02T00:00:00Z" }),
      { author: "bob", ms: TEST_EPOCH_MS + 1 },
    );
    await projector.apply([v1.event, v2.event]);
    expect(await projector.skipsExternalId("github", `${REPO}#1`)).toBe(false);
    expect((await projector.sourceItem(item))?.excerpt).toBe("Body two");
    await projector.apply(
      makeEvent(
        "Retracted",
        { target: item, targetKind: "SourceItemSeen", reason: "Shared by mistake" },
        { author: "bob", ms: TEST_EPOCH_MS + 2 },
      ),
    );
    expect(await projector.sourceItems()).toEqual([]);
    expect(await projector.sourceItem(item)).toBeNull();
    expect(await projector.skipsExternalId("github", `${REPO}#1`)).toBe(true);
    expect(await projector.projectedSourceItem("github", `${REPO}#1`)).toEqual({
      retracted: true,
    });
    // A later version, from anyone, stays hidden.
    await projector.apply(
      seen(issue(1, { excerpt: "Body three", updatedAt: "2026-12-03T12:00:00Z" }), { ms: 9 }),
    );
    expect(await projector.sourceItems()).toEqual([]);
    // Only the Event nodes keep the text, as for a retracted fact.
    const nodes: { labels: string[]; properties: { retracted?: boolean } }[] = JSON.parse(
      await projector.dump(),
    ).nodes;
    expect(JSON.stringify(nodes.filter((node) => !node.labels.includes("Event")))).not.toContain(
      "Body",
    );
    const versions = nodes.filter((node) => node.labels.includes("SourceVersion"));
    expect(versions).toHaveLength(3);
    expect(versions.every((node) => node.properties.retracted)).toBe(true);
  });

  it("lets only the creator or an importer of a version retract an item", async () => {
    const projector = await openTestProjector();
    const item = await sourceEntityId(TEST_PROJECT, "github", `${REPO}#1`);
    const retraction = (author: string) =>
      makeEvent(
        "Retracted",
        { target: item, targetKind: "SourceItemSeen", reason: "No" },
        { author, ms: TEST_EPOCH_MS + 3 },
      );
    await projector.apply([seen(issue(1), { author: "bob" }), retraction("cy")]);
    expect(await projector.sourceItems()).toHaveLength(1);
    // cy's retraction counts once cy imports a version too.
    await projector.apply(seen(issue(1), { author: "cy", ms: 4 }));
    expect(await projector.sourceItems()).toEqual([]);
  });

  it("resolves decisions and facts that cite a source item, before or after the import", async () => {
    const projector = await openTestProjector();
    const item = await sourceEntityId(TEST_PROJECT, "github", `${REPO}#1`);
    const fact = await makeEventWithId("FactAdded", {
      text: "The issue reports rounding errors",
      sources: [{ kind: "other", ref: `github:${REPO}#1` }],
      scope: "project",
    });
    const decision = await makeEventWithId(
      "DecisionMade",
      { choice: "Round once", reason: "The issue says so", basedOn: [item, fact.id] },
      { ms: TEST_EPOCH_MS + 1 },
    );
    await projector.apply([decision.event, fact.event]);
    // Not imported yet: neither shows the link, and the decision keeps the fact.
    expect((await projector.decisions())[0]?.basedOn).toEqual([fact.id]);
    expect((await projector.decisions())[0]?.basedOnSources).toEqual([]);
    await projector.apply(seen(issue(1), { ms: 2 }));
    const [view] = await projector.sourceItems();
    expect(view?.decisions).toEqual([decision.id]);
    expect(view?.facts).toEqual([fact.id]);
    expect((await projector.decisions())[0]?.basedOnSources).toEqual([item]);
    expect((await projector.facts())[0]?.sourceItems).toEqual([item]);
    // No Fact stub is left for the source item's ID.
    expect(await projector.dump()).not.toMatch(
      new RegExp(`"labels":\\["Fact"\\],"properties":\\{"id":"${item}"`),
    );
  });

  it("builds the same graph from any arrival order (property)", async () => {
    const author = fc.constantFrom("ana", "bob", "cy");
    const version = fc.record({
      k: fc.constant("seen" as const),
      author,
      ms: fc.nat({ max: 6 }),
      item: fc.nat({ max: 2 }),
      day: fc.nat({ max: 3 }),
      title: fc.constantFrom("A", "B", "C"),
      status: fc.constantFrom("open", "doing", "done", "closed" as const),
      parent: fc.option(fc.nat({ max: 2 }), { nil: undefined }),
      link: fc.option(fc.nat({ max: 3 }), { nil: undefined }),
    });
    const decision = fc.record({
      k: fc.constant("decide" as const),
      author,
      ms: fc.nat({ max: 6 }),
      item: fc.nat({ max: 3 }),
    });
    const fact = fc.record({
      k: fc.constant("fact" as const),
      author,
      ms: fc.nat({ max: 6 }),
      item: fc.nat({ max: 3 }),
    });
    const retract = fc.record({
      k: fc.constant("retract" as const),
      author,
      ms: fc.nat({ max: 6 }),
      item: fc.nat({ max: 2 }),
    });
    const operations = fc.array(fc.oneof(version, version, decision, fact, retract), {
      minLength: 1,
      maxLength: 12,
    });
    await fc.assert(
      fc.asyncProperty(operations, fc.integer(), async (ops, seed) => {
        const externalId = (n: number) => `${REPO}#${n}`;
        const events: Event[] = [];
        for (const op of ops) {
          const options = { author: op.author, ms: TEST_EPOCH_MS + op.ms };
          if (op.k === "seen") {
            events.push(
              makeEvent(
                "SourceItemSeen",
                issue(op.item, {
                  title: op.title,
                  status: op.status,
                  updatedAt: `2026-12-0${op.day + 1}T00:00:00Z`,
                  ...(op.parent === undefined ? {} : { parent: externalId(op.parent) }),
                  ...(op.link === undefined ? {} : { links: [externalId(op.link)] }),
                }),
                options,
              ),
            );
          } else if (op.k === "decide") {
            const id = await sourceEntityId(TEST_PROJECT, "github", externalId(op.item));
            events.push(
              makeEvent("DecisionMade", { choice: "C", reason: "R", basedOn: [id] }, options),
            );
          } else if (op.k === "fact") {
            events.push(
              makeEvent(
                "FactAdded",
                { text: "T", sources: [{ kind: "other", ref: `github:${externalId(op.item)}` }] },
                options,
              ),
            );
          } else {
            const id = await sourceEntityId(TEST_PROJECT, "github", externalId(op.item));
            events.push(
              makeEvent(
                "Retracted",
                { target: id, targetKind: "SourceItemSeen", reason: "R" },
                options,
              ),
            );
          }
        }
        const shuffled = shuffle(events, seed);
        const inOrder = await openTestProjector(nodeMemoryStore());
        for (const event of events) {
          await inOrder.apply(event);
        }
        const outOfOrder = await openTestProjector(nodeMemoryStore());
        for (const event of shuffled) {
          await outOfOrder.apply(event);
        }
        // Applying every event again changes nothing.
        await outOfOrder.apply(shuffled.slice(0, 50));
        expect(await outOfOrder.dump()).toBe(await inOrder.dump());
        const rebuilt = await openTestProjector(nodeMemoryStore());
        await rebuilt.apply(events.slice(0, 50));
        await rebuilt.rebuild();
        expect(await rebuilt.dump()).toBe(await inOrder.dump());
      }),
      { numRuns: 40 },
    );
  }, 120_000);
});

describe("dedupe", () => {
  it("writes nothing for a version the project already has", async () => {
    const projector = await openTestProjector();
    const body = issue(1, { excerpt: "Body" });
    expect(needsWrite(await projector.projectedSourceItem("github", `${REPO}#1`), body)).toBe(true);
    await projector.apply(seen(body));
    const projected = await projector.projectedSourceItem("github", `${REPO}#1`);
    // The same version from the browser instead of the daemon is the same content.
    const fromBrowser: SourceItemBody = { ...body, via: "browser" };
    expect(needsWrite(projected, fromBrowser)).toBe(false);
    expect(needsWrite(projected, { ...body, updatedAt: "2026-11-01T00:00:00Z" })).toBe(false);
    // Other content at the same updatedAt is not written, so two importers that read one
    // version differently never take turns writing theirs, unless it has more fields.
    const edited: SourceItemBody = { ...body, title: "Edited" };
    expect(needsWrite(projected, edited)).toBe(false);
    expect(needsWrite(projected, { ...body, fields: { iteration: "Sprint 4" } })).toBe(true);
    expect(needsWrite(projected, body, 1)).toBe(true);
    expect(needsWrite(projected, { ...body, updatedAt: "2026-12-09T00:00:00Z" })).toBe(true);
    expect(projected).toEqual({
      retracted: false,
      updatedAt: body.updatedAt,
      contentHash: await sourceContentHash(body),
      fields: {},
    });
  });
});

describe("the secret scrub", () => {
  it("replaces token shapes in the title, excerpt, and fields before the event exists", () => {
    const token = `ghp_${"a".repeat(36)}`;
    const { body, removed } = scrubSourceItem(
      issue(1, {
        title: `Rotate ${token}`,
        excerpt: `Use ${token} and AKIA${"B".repeat(16)} to deploy`,
        fields: { note: `key ${token}` },
      }),
    );
    expect(removed).toBe(4);
    expect(JSON.stringify(body)).not.toContain(token);
    expect(body.excerpt).toBe(`Use ${SECRET_PLACEHOLDER} and ${SECRET_PLACEHOLDER} to deploy`);
    expect(parseEvent(makeEvent("SourceItemSeen", body)).kind).toBe("SourceItemSeen");
  });

  it("removes a private key's whole block, not only its first line", () => {
    const key =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA0abc\n-----END RSA PRIVATE KEY-----";
    const { body, removed } = scrubSourceItem(issue(1, { excerpt: `Before\n${key}\nAfter` }));
    expect(removed).toBe(1);
    expect(body.excerpt).toBe(`Before\n${SECRET_PLACEHOLDER}\nAfter`);
  });

  it("keeps a scrubbed excerpt within the limit and valid Unicode", () => {
    const text = `${"x".repeat(MAX_EXCERPT_LENGTH - 25)}AKIA${"C".repeat(16)}🙂`;
    const { body } = scrubSourceItem(issue(1, { excerpt: text }));
    expect(body.excerpt?.length).toBeLessThanOrEqual(MAX_EXCERPT_LENGTH);
    expect(() => makeEvent("SourceItemSeen", body)).not.toThrow();
  });
});

describe("budgets", () => {
  it("stops at the item limit", () => {
    expect(reachedBudget({ items: MAX_IMPORT_ITEMS - 1, requests: 0, projectEvents: 0 })).toBe(
      null,
    );
    expect(reachedBudget({ items: MAX_IMPORT_ITEMS, requests: 0, projectEvents: 0 })).toBe("items");
  });
});

describe("views", () => {
  it("puts tasks and source items on one board, and shows milestone progress", async () => {
    const projector = await openTestProjector();
    const work = await makeEventWithId("WorkItemOpened", { title: "Invoices" });
    const task = await makeEventWithId(
      "TaskCreated",
      { title: "Map line items", workItem: work.id },
      { ms: TEST_EPOCH_MS + 1 },
    );
    await projector.apply([
      work.event,
      task.event,
      seen(MILESTONE),
      seen(issue(1, { parent: MILESTONE.externalId, fields: { labels: "bug, billing" } })),
      seen(issue(2, { parent: MILESTONE.externalId, status: "done", state: "closed" })),
      seen(issue(3, { status: "closed", state: "not planned" })),
    ]);
    const cards = await boardCards(projector, TEST_EPOCH_MS);
    expect(cards.map((card) => [card.origin, card.column, card.title])).toEqual([
      ["github", "todo", "Issue 1"],
      ["commons", "todo", "Map line items"],
      ["github", "done", "Issue 2"],
      ["github", "closed", "Issue 3"],
    ]);
    expect(cards[0]?.labels).toEqual(["bug", "billing"]);
    expect(cards[0]?.movable).toBe(false);
    expect(cards[1]?.movable).toBe(true);
    const rows = await milestones(projector);
    expect(rows.map((row) => [row.origin, row.title, row.done, row.total, row.due])).toEqual([
      ["github", "December launch", 1, 2, "2026-12-18"],
      ["commons", "Invoices", 0, 1, null],
    ]);
    const current = await currentSourceItems(projector);
    expect(current.map((row) => [row.item.title, row.container.title])).toEqual([
      ["Issue 1", "December launch"],
    ]);
  });
});

describe("a task linked to a source item", () => {
  it("is one card with the item's labels, assignees, and memory", async () => {
    const projector = await openTestProjector();
    const task = await makeEventWithId("TaskCreated", {
      title: "Alert on failed webhooks",
      source: { kind: "other", ref: `github:${REPO}#7` },
    });
    const other = await makeEventWithId(
      "TaskCreated",
      { title: "Unlinked task" },
      { ms: TEST_EPOCH_MS + 1 },
    );
    await projector.apply([
      task.event,
      other.event,
      seen(
        issue(7, {
          parent: MILESTONE.externalId,
          fields: { labels: "webhooks", assignees: "ana" },
        }),
      ),
      seen(MILESTONE),
      seen(issue(8)),
    ]);
    const cards = await boardCards(projector, TEST_EPOCH_MS);
    expect(cards.map((card) => [card.origin, card.title])).toEqual([
      ["commons", "Alert on failed webhooks"],
      ["github", "Issue 8"],
      ["commons", "Unlinked task"],
    ]);
    const linked = cards[0];
    expect(linked?.id).toBe(task.id);
    expect(linked?.movable).toBe(true);
    expect(linked?.labels).toEqual(["webhooks"]);
    expect(linked?.assignees).toEqual(["ana"]);
    expect(linked?.linked).toMatchObject({
      system: "github",
      type: "issue",
      url: `https://github.com/${REPO}/issues/7`,
      container: (await projector.sourceItems()).find((item) => item.type === "milestone")?.id,
    });
    expect(cards[2]?.linked).toBe(null);
  });
});

// A deterministic shuffle, so a failing case can be replayed from its seed.
function shuffle<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  let state = seed >>> 0 || 1;
  for (let i = copy.length - 1; i > 0; i--) {
    state = (state * 1_103_515_245 + 12_345) >>> 0;
    const j = state % (i + 1);
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy;
}
