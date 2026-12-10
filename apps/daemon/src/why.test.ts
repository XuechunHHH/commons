// The MCP tool `why` on the committed sample project: the chain behind a
// decision, hop by hop, what rests on an imported item, the errors, and
// what a retraction hides. The sample's events come from
// data/sample-events.json, the file the sample's Relate store is built from.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Event, eventId, formatHlc, parseEvent, parseHlc } from "@commons/core";
import { sourceEntityId } from "@commons/core/sources";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeEach, describe, expect, it } from "vitest";
import { CommonsHome } from "./home.js";
import { createMcpServer } from "./mcp.js";
import { type OpenProject, openProject } from "./open-project.js";
import { DEFAULT_TEMPLATE } from "./template.js";
import { TEST_IDENTITY } from "./test-support.js";

const SAMPLE_EVENTS = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "data",
  "sample-events.json",
);

type SampleFile = {
  project: { id: string; name: string; goal: string; creator: string };
  events: unknown[];
};

const sample = JSON.parse(readFileSync(SAMPLE_EVENTS, "utf8")) as SampleFile;
const events = sample.events.map((value) => parseEvent(value));
// Each sample decision's ID, by its choice.
const decisionIds = new Map(
  await Promise.all(
    events
      .filter((event) => event.kind === "DecisionMade")
      .map(
        async (event) => [(event.body as { choice: string }).choice, await eventId(event)] as const,
      ),
  ),
);
const decisionId = (choice: string): string => decisionIds.get(choice) as string;

const STRIPE = "Use Stripe invoices, not our own PDFs";
const CHROMIUM = "Render invoice PDFs ourselves with headless Chromium";
const HTML = "Email invoices as HTML, with no PDF";
const ISSUE = "github:commons-sample/billing#9";

let project: OpenProject;
let client: Client;
let counter = 0;

async function call(name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text: string }[];
  };
  const text = result.content.map((part) => part.text).join("");
  return { isError: result.isError === true, text };
}

// biome-ignore lint/suspicious/noExplicitAny: test results are read loosely.
async function why(args: Record<string, unknown>): Promise<any> {
  const result = await call("why", args);
  expect(result.isError, result.text).toBe(false);
  return JSON.parse(result.text);
}

// The sample's creator retracts `target`, after every sample event.
async function retract(target: string, targetKind: string): Promise<void> {
  const last = parseHlc((events.at(-1) as Event).hlc);
  const event = parseEvent({
    v: 1,
    kind: "Retracted",
    project: sample.project.id,
    author: sample.project.creator,
    hlc: formatHlc({ ms: last.ms + 1000, counter: counter++, member: sample.project.creator }),
    body: { target, targetKind, reason: "test" },
  });
  const [outcome] = (await project.projector.apply(event)).outcomes;
  expect(outcome?.status).toBe("applied");
}

beforeEach(async () => {
  project = await openProject({
    home: new CommonsHome("/nonexistent"),
    settings: {
      id: sample.project.id,
      name: sample.project.name,
      goal: sample.project.goal,
      creator: sample.project.creator,
      template: DEFAULT_TEMPLATE,
    },
    identity: TEST_IDENTITY,
    file: ":memory:",
  });
  const outcomes = (await project.projector.apply(events)).outcomes;
  expect(outcomes.filter((outcome) => outcome.status !== "applied")).toEqual([]);
  const server = createMcpServer(project.memory, { agent: "claude" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
});

describe("why", () => {
  it("walks a decision back 3 hops, with each hop's reason, facts, sources, and items", async () => {
    const found = await why({ decision: "stripe invoices, not our own" });
    expect(found.decision).toEqual({ id: decisionId(STRIPE), choice: STRIPE, current: true });
    expect(found.head).toBe(decisionId(STRIPE));
    expect(found.chain.truncated).toBe(false);
    const chain = found.chain.rows;
    expect(chain.map((hop: { hop: number; choice: string }) => [hop.hop, hop.choice])).toEqual([
      [0, STRIPE],
      [1, CHROMIUM],
      [2, HTML],
    ]);
    expect(chain[0]).toMatchObject({ current: true, asked: true, by: "Ana Ruiz" });
    expect(chain[0].reason).toContain("about 4 more days");
    expect(chain[0].based_on.items).toEqual([
      expect.objectContaining({
        ref: ISSUE,
        title: "Finance needs a PDF attached to each invoice",
        url: "https://github.com/commons-sample/billing/issues/9",
      }),
    ]);
    const spike = chain[0].based_on.facts.find((fact: { text: string }) =>
      fact.text.startsWith("Rendering PDFs ourselves"),
    );
    expect(spike.sources).toEqual([
      "command: npm test -w billing/pdf (3 of 11 templates pass)",
      "file: billing/pdf/SPIKE.md",
    ]);
    expect(chain[1].based_on.facts).toHaveLength(2);
    expect(chain[1].current).toBe(false);
    // The first decision rested on no evidence, and says so.
    expect(chain[2].based_on).toEqual({ facts: [], items: [] });
  });

  it("starts at the newest decision when asked about an older one by ID", async () => {
    const found = await why({ decision: decisionId(CHROMIUM) });
    expect(found.decision).toMatchObject({ choice: CHROMIUM, current: false });
    expect(found.head).toBe(decisionId(STRIPE));
    expect(
      found.chain.rows.map((hop: { choice: string; asked: boolean }) => [hop.choice, hop.asked]),
    ).toEqual([
      [STRIPE, false],
      [CHROMIUM, true],
      [HTML, false],
    ]);
    const short = await why({ decision: decisionId(CHROMIUM), limit: 1 });
    expect(short.chain).toMatchObject({ rows: [{ choice: STRIPE }], truncated: true });
  });

  it("lists other decisions whose choice holds the words", async () => {
    const found = await why({ decision: "pdf" });
    expect(found.decision.choice).toBe(STRIPE);
    expect(found.other_matches.rows.map((row: { choice: string }) => row.choice).sort()).toEqual(
      [CHROMIUM, HTML].sort(),
    );
  });

  it("shows what rests on an imported item", async () => {
    const found = await why({ source: ISSUE });
    expect(found.item).toMatchObject({
      ref: ISSUE,
      title: "Finance needs a PDF attached to each invoice",
      type: "issue",
    });
    expect(found.decisions.rows).toEqual([
      expect.objectContaining({ id: decisionId(STRIPE), choice: STRIPE, current: true }),
    ]);
    expect(found.referred_by.rows.map((row: { title: string }) => row.title).sort()).toEqual([
      "Render invoice PDFs with headless Chromium",
      "Use Stripe invoices instead of our own PDFs",
    ]);
  });

  it("says how to fix an unknown decision, an unknown item, and a bad call", async () => {
    const unknownId = "0".repeat(64);
    expect(await call("why", { decision: unknownId })).toEqual({
      isError: true,
      text: `No decision has id "${unknownId}". Call recall with words from that decision to find its id.`,
    });
    expect(await call("why", { decision: "carrier pigeons" })).toEqual({
      isError: true,
      text: `No decision's choice holds "carrier pigeons". Call recall with other words to find the decision's id.`,
    });
    expect(await call("why", { source: "github:commons-sample/billing#999" })).toEqual({
      isError: true,
      text: 'No imported item is "github:commons-sample/billing#999". Import it into the project first, or call recall to find one.',
    });
    const both = await call("why", { decision: "pdf", source: ISSUE });
    expect(both.isError).toBe(true);
    expect(both.text).toContain('Pass "decision"');
    expect((await call("why", {})).isError).toBe(true);
    expect((await call("why", { source: "issue 9" })).text).toContain('"source" must be');
  });

  it("hides a retracted decision, fact, and item", async () => {
    await retract(decisionId(CHROMIUM), "DecisionMade");
    const spike = events.find(
      (event) =>
        event.kind === "FactAdded" && event.body.text.startsWith("Rendering PDFs ourselves"),
    ) as Event;
    await retract(await eventId(spike), "FactAdded");
    const issue = await sourceEntityId(sample.project.id, "github", "commons-sample/billing#9");
    await retract(issue, "SourceItemSeen");

    const found = await why({ decision: STRIPE });
    const text = JSON.stringify(found);
    // The chain still follows SUPERSEDES through the retracted step, but never shows it.
    expect(
      found.chain.rows.map((hop: { hop: number; choice: string }) => [hop.hop, hop.choice]),
    ).toEqual([
      [0, STRIPE],
      [2, HTML],
    ]);
    expect(text).not.toContain(CHROMIUM);
    expect(text).not.toContain("8 templates remain");
    expect(found.chain.rows[0].based_on.items).toEqual([]);
    expect((await call("why", { decision: decisionId(CHROMIUM) })).isError).toBe(true);
    expect((await call("why", { source: ISSUE })).isError).toBe(true);
  });

  it("recall finds the sample's decisions through Cypher, as of a past time", async () => {
    const now = await project.memory.recall("pdf invoices");
    expect(now.decisions.rows.map((row) => row.choice)).toContain(STRIPE);
    const chromium = now.decisions.rows.find((row) => row.choice === CHROMIUM);
    expect(chromium).toMatchObject({ current: false, superseded_by: [decisionId(STRIPE)] });
    // Before the Stripe decision, the Chromium one was current and Stripe unknown.
    const stripeAt = parseHlc(
      (
        events.find(
          (event) => event.kind === "DecisionMade" && event.body.choice === STRIPE,
        ) as Event
      ).hlc,
    ).ms;
    const before = await project.memory.recall("pdf invoices", stripeAt - 1);
    expect(before.decisions.rows.map((row) => row.choice)).not.toContain(STRIPE);
    expect(before.decisions.rows.find((row) => row.choice === CHROMIUM)?.current).toBe(true);
  });
});
