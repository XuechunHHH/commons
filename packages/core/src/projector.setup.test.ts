// Shared skills and MCP servers (LLD-13): the events' strict checks, the
// latest version by clock wins, `replaces` links, removal hides, the limits,
// and the same graph whatever order the events arrive in, on both builds.

import { describe, expect, it } from "vitest";
import {
  type EventBody,
  EventValidationError,
  MAX_SHARED_MCP_SERVERS,
  MAX_SKILL_BYTES,
} from "./events.js";
import { GRAPH_LABELS, RELATIONSHIPS } from "./projector.js";
import {
  makeEvent,
  makeEventWithId,
  openTestProjector,
  STORE_BUILDS,
  TEST_CREATOR,
  TEST_EPOCH_MS,
} from "./test-support.js";

const skill = (name: string, body = "Write release notes.", replaces?: string) =>
  ({
    name,
    description: `How to ${name}`,
    body,
    ...(replaces === undefined ? {} : { replaces }),
  }) satisfies EventBody<"SkillShared">;

const server = (name: string, args: string[] = ["-y", "example-mcp"]) =>
  ({
    name,
    description: `The ${name} server`,
    transport: { type: "stdio", command: "npx", args },
    env: ["LINEAR_API_KEY"],
  }) satisfies EventBody<"McpServerShared">;

describe("the setup events", () => {
  it("are strict: unknown fields, bad names, env values, and agents are refused", () => {
    expect(() => makeEvent("SkillShared", { ...skill("notes"), extra: 1 } as never)).toThrow(
      EventValidationError,
    );
    expect(() => makeEvent("SkillShared", skill("Release Notes"))).toThrow(/body.name/);
    expect(() =>
      makeEvent("McpServerShared", { ...server("linear"), env: ["LINEAR_API_KEY=abc"] }),
    ).toThrow(/body.env/);
    expect(() =>
      makeEvent("McpServerShared", { ...server("linear"), env: ["A_KEY", "A_KEY"] }),
    ).toThrow(/each name only once/);
    expect(() =>
      makeEvent("McpServerShared", {
        ...server("linear"),
        transport: { type: "http", url: "http://example.com/mcp" },
      }),
    ).toThrow(/body.transport/);
    expect(() =>
      makeEvent("McpServerShared", {
        ...server("linear"),
        transport: { type: "http", url: "https://user@example.com/mcp" },
      }),
    ).toThrow(/body.transport/);
    for (const kind of ["SkillShared", "McpServerShared", "SetupRemoved"] as const) {
      const body =
        kind === "SkillShared"
          ? skill("notes")
          : kind === "McpServerShared"
            ? server("linear")
            : { target: "a".repeat(64) };
      expect(() => makeEvent(kind, body as never, { agent: "claude" })).toThrow(
        /a person shares or removes setup/,
      );
    }
  });

  it("refuse a line break or other control character a person would read before approving", () => {
    for (const bad of ["two\nlines", "escape \u001b[2J", "bidi \u202e"]) {
      expect(() => makeEvent("McpServerShared", { ...server("linear"), description: bad })).toThrow(
        /body.description/,
      );
      expect(() => makeEvent("McpServerShared", server("linear", ["-y", bad]))).toThrow(
        /body.transport.args/,
      );
      expect(() =>
        makeEvent("McpServerShared", {
          ...server("linear"),
          transport: { type: "stdio", command: bad, args: [] },
        }),
      ).toThrow(/body.transport.command/);
      expect(() => makeEvent("SkillShared", { ...skill("notes"), description: bad })).toThrow(
        /body.description/,
      );
    }
    // A skill's body is markdown: lines are fine there.
    expect(() => makeEvent("SkillShared", skill("notes", "one\ntwo"))).not.toThrow();
  });

  it("hold a skill of at most 32 KB of UTF-8", () => {
    expect(() => makeEvent("SkillShared", skill("big", "a".repeat(MAX_SKILL_BYTES)))).not.toThrow();
    expect(() =>
      makeEvent("SkillShared", skill("big", "é".repeat(MAX_SKILL_BYTES / 2 + 1))),
    ).toThrow(/32768 bytes/);
  });
});

describe.each(STORE_BUILDS)("shared setup on the $name build", ({ open }) => {
  it("shows the latest version of a name by clock, with REPLACES to the one it replaces", async () => {
    const projector = await openTestProjector(open());
    const first = await makeEventWithId("SkillShared", skill("notes", "Version one."));
    const second = await makeEventWithId("SkillShared", skill("notes", "Version two.", first.id), {
      author: "ben",
      ms: TEST_EPOCH_MS + 10,
    });
    // The newer one arrives first: the order does not matter.
    await projector.apply([second.event]);
    await projector.apply([first.event]);
    const skills = await projector.sharedSkills();
    expect(skills).toEqual([
      {
        id: second.id,
        name: "notes",
        description: "How to notes",
        body: "Version two.",
        author: "ben",
        at: TEST_EPOCH_MS + 10,
        hlc: second.event.hlc,
        replaces: first.id,
      },
    ]);
    const dump = JSON.parse(await projector.dump()) as {
      relationships: {
        type: string;
        from: { key: { id?: string } };
        to: { key: { key?: string } };
      }[];
    };
    expect(
      dump.relationships.filter((r) => r.type === RELATIONSHIPS.replaces).map((r) => r.from.key.id),
    ).toEqual([second.id]);
    expect(
      dump.relationships
        .filter((r) => r.type === RELATIONSHIPS.sharedBy)
        .map((r) => r.to.key.key)
        .sort(),
    ).toEqual(["ana", "ben"]);
  });

  it("resolves two versions shared at once by clock, then event ID", async () => {
    const projector = await openTestProjector(open());
    const a = await makeEventWithId("SkillShared", skill("notes", "From Ana."));
    const b = await makeEventWithId("SkillShared", skill("notes", "From Ben."), { author: "ben" });
    await projector.apply([a.event, b.event]);
    // Same ms and counter: "ben" sorts after "ana" in the clock.
    expect((await projector.sharedSkills()).map((s) => s.body)).toEqual(["From Ben."]);
  });

  it("hides a removed version and every earlier one; a later share shows again", async () => {
    const projector = await openTestProjector(open());
    const one = await makeEventWithId("McpServerShared", server("linear", ["one"]));
    const two = await makeEventWithId("McpServerShared", server("linear", ["two"]), {
      ms: TEST_EPOCH_MS + 1,
    });
    const removeOne = await makeEventWithId(
      "SetupRemoved",
      { target: one.id },
      { ms: TEST_EPOCH_MS + 2 },
    );
    await projector.apply([removeOne.event, one.event, two.event]);
    // Removing the older version leaves the newer one.
    expect((await projector.sharedMcpServers()).map((s) => s.id)).toEqual([two.id]);
    const removeTwo = await makeEventWithId(
      "SetupRemoved",
      { target: two.id },
      { ms: TEST_EPOCH_MS + 3 },
    );
    await projector.apply([removeTwo.event]);
    expect(await projector.sharedMcpServers()).toEqual([]);
    const three = await makeEventWithId("McpServerShared", server("linear", ["three"]), {
      ms: TEST_EPOCH_MS + 4,
    });
    await projector.apply([three.event]);
    expect((await projector.sharedMcpServers()).map((s) => s.transport)).toEqual([
      { type: "stdio", command: "npx", args: ["three"] },
    ]);
  });

  it("counts a removal only by the version's author or the creator", async () => {
    const projector = await openTestProjector(open());
    const shared = await makeEventWithId("SkillShared", skill("notes"), { author: "ben" });
    const byCara = await makeEventWithId("SetupRemoved", { target: shared.id }, { author: "cara" });
    await projector.apply([shared.event, byCara.event]);
    expect(await projector.sharedSkills()).toHaveLength(1);
    const byCreator = await makeEventWithId(
      "SetupRemoved",
      { target: shared.id },
      { author: TEST_CREATOR, ms: TEST_EPOCH_MS + 1 },
    );
    await projector.apply([byCreator.event]);
    expect(await projector.sharedSkills()).toEqual([]);
  });

  it("links REPLACES only to a version of the same name", async () => {
    const projector = await openTestProjector(open());
    const other = await makeEventWithId("SkillShared", skill("other"));
    const notes = await makeEventWithId("SkillShared", skill("notes", "x", other.id), {
      ms: TEST_EPOCH_MS + 1,
    });
    await projector.apply([other.event, notes.event]);
    const rows = await projector.dump();
    expect(rows).not.toContain(RELATIONSHIPS.replaces);
    expect((await projector.sharedSkills()).map((s) => s.name)).toEqual(["notes", "other"]);
  });

  it("shows at most the first MAX_SHARED_MCP_SERVERS names, by their first version", async () => {
    const projector = await openTestProjector(open());
    const events = [];
    for (let i = 0; i <= MAX_SHARED_MCP_SERVERS; i += 1) {
      events.push(
        makeEvent("McpServerShared", server(`server-${String(i).padStart(2, "0")}`), {
          ms: TEST_EPOCH_MS + i,
        }),
      );
    }
    await projector.apply(events.reverse());
    const names = (await projector.sharedMcpServers()).map((s) => s.name);
    expect(names).toHaveLength(MAX_SHARED_MCP_SERVERS);
    expect(names).not.toContain(`server-${MAX_SHARED_MCP_SERVERS}`);
  });

  it("builds the same graph in any order, and again on a rebuild", async () => {
    const one = await makeEventWithId("SkillShared", skill("notes", "one"));
    const two = await makeEventWithId("SkillShared", skill("notes", "two", one.id), {
      ms: TEST_EPOCH_MS + 1,
    });
    const gone = await makeEventWithId(
      "SetupRemoved",
      { target: one.id },
      { ms: TEST_EPOCH_MS + 2 },
    );
    const mcp = await makeEventWithId("McpServerShared", server("linear"));
    const all = [one.event, two.event, gone.event, mcp.event];
    const forward = await openTestProjector(open());
    await forward.apply(all);
    const backward = await openTestProjector(open());
    for (const event of [...all].reverse()) {
      await backward.apply(event);
    }
    expect(await backward.dump()).toBe(await forward.dump());
    await forward.rebuild();
    expect(await forward.dump()).toBe(await backward.dump());
    expect((await forward.sharedSkills()).map((s) => s.id)).toEqual([two.id]);
    expect(await forward.dump()).toContain(GRAPH_LABELS.setupRemoval);
  });
});
