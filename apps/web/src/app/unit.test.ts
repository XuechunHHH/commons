import { INVITE_PATH, JOIN_FRAGMENT_KEY } from "@commons/core";
import { describe, expect, it } from "vitest";
import { APP_PATH, JOIN_HASH, NEW_PROJECT_HASH } from "../shared/routes";
import { keywords } from "../worker/ask";
import { MAX_EMBED_TOKENS, truncateTokens } from "../worker/embedder";
import { plainProjectFile, projectFileName } from "../worker/projectFile";
import { answerPermission, EMPTY_SESSION, reduceSession } from "./agent/session";
import { forgetJoinLink, heldJoinLink, onJoinLink, takeJoinLinkFromAddress } from "./joinLink";
import { boardHref, boardQuery, href, parseRoute } from "./router";
import { agentName } from "./ui/format";
import { isSafeLink } from "./ui/ui";

describe("routes", () => {
  it("round-trip through their links", () => {
    for (const route of [
      { name: "home" },
      { name: "home", create: true },
      { name: "project", project: "p1", tab: "brief" },
      { name: "project", project: "p1", tab: "time" },
      { name: "decision", project: "p1", id: "a".repeat(64) },
      { name: "check", project: "p1", id: "a".repeat(64) },
      { name: "project", project: "p1", tab: "board" },
      { name: "milestones", project: "p1" },
    ] as const) {
      expect(parseRoute(href(route))).toEqual(route);
    }
  });

  it("keep the board's filters and open item in a query the route ignores", () => {
    const link = boardHref("p1", { source: "github", label: "bug & money", item: "x" });
    expect(link).toBe("#/p/p1/board?source=github&label=bug+%26+money&item=x");
    expect(parseRoute(link)).toEqual({ name: "project", project: "p1", tab: "board" });
    expect(boardQuery(link)).toEqual({
      source: "github",
      in: null,
      assignee: null,
      label: "bug & money",
      item: "x",
    });
    expect(boardHref("p1", { source: null, item: "" })).toBe("#/p/p1/board");
    expect(boardQuery("#/p/p1/board?source=&other=1").source).toBeNull();
    expect(parseRoute("#/p/p1/milestones/x")).toEqual({ name: "missing" });
  });

  it("treat an invite fragment as the join screen and unknown paths as missing", () => {
    expect(parseRoute("#join=abc.secret")).toEqual({ name: "join" });
    expect(parseRoute("#/p/x/nope")).toEqual({ name: "missing" });
    expect(parseRoute("#/p/x/d/abc/nope")).toEqual({ name: "missing" });
    expect(parseRoute("#/p/%E0%A4%A")).toEqual({ name: "missing" });
  });

  it("open the new-project dialog only at #/new", () => {
    expect(parseRoute(NEW_PROJECT_HASH)).toEqual({ name: "home", create: true });
    expect(href({ name: "home", create: true })).toBe(NEW_PROJECT_HASH);
    expect(parseRoute("#new")).toEqual({ name: "missing" });
    expect(parseRoute("#/new/x")).toEqual({ name: "missing" });
  });

  it("use the same app path and join fragment as core's invite links", () => {
    expect(APP_PATH).toBe(INVITE_PATH);
    expect(JOIN_HASH).toBe(`#${JOIN_FRAGMENT_KEY}`);
  });
});

describe("source links", () => {
  it("are clickable only for http and https", () => {
    expect(isSafeLink("https://docs.stripe.com/invoicing")).toBe(true);
    expect(isSafeLink("javascript:alert(1)")).toBe(false);
    expect(isSafeLink("data:text/html,hi")).toBe(false);
    expect(isSafeLink("legacy/billing/tax.py:88")).toBe(false);
  });
});

describe("the session reducer", () => {
  it("replaces the plan whole, streams thinking, and updates tool calls in place", () => {
    let state = reduceSession(EMPTY_SESSION, {
      kind: "plan",
      entries: [{ content: "a", priority: "high", status: "pending" }],
    });
    state = reduceSession(state, { kind: "plan", entries: [] });
    expect(state.plan).toEqual([]);
    state = reduceSession(state, { kind: "thought", text: "one " });
    state = reduceSession(state, { kind: "thought", text: "two" });
    expect(state.thought).toBe("one two");
    state = reduceSession(state, {
      kind: "tool_call",
      call: { id: "t", title: "Read", kind: "read", status: "pending", locations: [], content: [] },
    });
    state = reduceSession(state, {
      kind: "tool_call_update",
      id: "t",
      patch: { status: "failed" },
    });
    expect(state.items[0]).toMatchObject({ kind: "tool", call: { status: "failed" } });
    state = reduceSession(state, {
      kind: "permission",
      request: { id: "p", title: "Run?", detail: "x", options: [] },
    });
    expect(answerPermission(state, "p", "allow-once").items[1]).toMatchObject({
      answer: "allow-once",
    });
  });
});

describe("the embedder's token limit", () => {
  it("cuts long text to the limit and keeps the closing token", () => {
    const ids = Array.from({ length: 600 }, (_, i) => i);
    const { ids: cut, mask } = truncateTokens({ ids, attention_mask: ids.map(() => 1) });
    expect(cut).toHaveLength(MAX_EMBED_TOKENS);
    expect(mask).toHaveLength(MAX_EMBED_TOKENS);
    expect(cut.at(-1)).toBe(599);
    expect(truncateTokens({ ids: [1, 2], attention_mask: [1, 1] }).ids).toEqual([1, 2]);
  });
});

describe("keyword search", () => {
  it("drops stopwords and common endings", () => {
    expect(keywords("Why did we switch to Stripe invoices?")).toEqual([
      "switch",
      "stripe",
      "invoic",
    ]);
  });
});

describe("the project file", () => {
  it("names files from the project name", () => {
    expect(projectFileName("Billing rewrite")).toBe("billing-rewrite.commons.json");
    expect(projectFileName("!!!")).toBe("project.commons.json");
  });

  it("refuses files that are not project files, or hold events of another project", () => {
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    expect(() => plainProjectFile.decode(new Uint8Array([0xff]))).toThrow("isn't a Commons");
    expect(() => plainProjectFile.decode(bytes({ format: "x" }))).toThrow("another version");
    const event = {
      v: 1,
      kind: "MemberAdded",
      project: "other",
      author: "ana",
      hlc: "001795194000000-000000-ana",
      body: { member: "ana", name: "Ana" },
    };
    const file = plainProjectFile.encode({
      project: { id: "mine", name: "Mine", goal: null, creator: "ana" },
      events: [event],
    });
    expect(() => plainProjectFile.decode(file)).toThrow("another project");
  });
});

describe("join links", () => {
  it("leave the address at once, and a later one reaches the screen that listens", () => {
    const replaced: string[] = [];
    const history = {
      replaceState: (_data: unknown, _title: string, url: string) => replaced.push(url),
    } as unknown as History;
    const at = (hash: string) =>
      ({ hash, href: `https://site.test/app/${hash}`, pathname: "/app/", search: "" }) as Location;
    const seen: string[] = [];
    const stop = onJoinLink((link) => seen.push(link));
    takeJoinLinkFromAddress(at("#join=p1.s1"), history);
    takeJoinLinkFromAddress(at("#join=p2.s2"), history);
    stop();
    takeJoinLinkFromAddress(at("#join=p3.s3"), history);
    expect(replaced).toEqual(["/app/#join", "/app/#join", "/app/#join"]);
    expect(seen).toEqual([
      "https://site.test/app/#join=p1.s1",
      "https://site.test/app/#join=p2.s2",
    ]);
    expect(heldJoinLink()).toBe("https://site.test/app/#join=p3.s3");
    forgetJoinLink();
    expect(heldJoinLink()).toBeNull();
  });
});

describe("agent names", () => {
  it("shows known agents by brand, and a second session of one as its number", () => {
    expect(agentName("kiro")).toBe("Kiro");
    expect(agentName("kiro-2")).toBe("Kiro 2");
    expect(agentName("gemini")).toBe("Gemini");
    expect(agentName("my-agent-3")).toBe("my-agent-3");
    expect(agentName("assistant")).toBe("Assistant");
  });

  it("shows an id that names an object property as written", () => {
    for (const id of ["__proto__", "constructor", "toString", "constructor-2"]) {
      expect(agentName(id)).toBe(id);
    }
  });
});
