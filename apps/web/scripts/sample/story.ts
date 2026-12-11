// The sample project "Billing rewrite": four days of a small team's work,
// from Mon Dec 7 to Thu Dec 10 2026, the launch day, written as readable
// steps. `buildSampleEvents` turns the steps into real events with real IDs,
// in order, so a step can refer to an earlier fact, decision, work item,
// task, or claim by name.
//
// The story follows HLD section 20. On Dec 7 the team plans to email
// invoices as HTML. Finance needs a PDF, so on Dec 8 the team decides to
// render PDFs itself, and Ana's Claude claims the work and hands it off.
// On Dec 9 Claude learns that would take about 4 more days, and the team
// switches to Stripe invoices, linked to the decision it replaced. Two facts
// disagree on VAT rounding, so the brief has something to settle. Bob works
// with Codex and Chen with Kiro, and on launch day Ana's Codex writes to
// the same memory as her Claude. Chen decides to store money as integer
// cents, and the refund flow waits for finance's refund policy.
//
// The memory also holds a few items from the team's GitHub repo and a small
// Notion task database (LLD-10), imported by the daemons as they changed.
// The Stripe decision cites GitHub issue #9. Five tasks link to imported
// items, so each task and its item show as one card. When two of them are
// done, Commons proposes the matching update (LLD-12): close GitHub issue
// #15, and set a Notion row's Status to Done. Both wait for a person. Issue
// #9 closes on Dec 9 and finance edits it on Dec 10, both after the Stripe
// decision rested on it, so `check` flags that one decision as changed and
// shows the Dec 10 edit (LLD-14). The repo, the database, and every item
// are made up.

import {
  EVENT_SCHEMA_VERSION,
  type Event,
  type EventKind,
  eventId,
  formatHlc,
  parseEvent,
  type SourceSystem,
} from "@commons/core";
import { type SourceItemBody, sourceEntityId } from "@commons/core/sources";

/** The sample project's id. */
export const SAMPLE_PROJECT_ID = "sample-billing-rewrite";

/** The sample project's name. */
export const SAMPLE_PROJECT_NAME = "Billing rewrite";

/** The sample project's goal. */
export const SAMPLE_PROJECT_GOAL =
  "Replace the legacy billing scripts with one service that sends every customer a correct invoice.";

/** The member who created the sample project. */
export const SAMPLE_CREATOR = "ana";

/** The format marker of `data/sample-events.json`. */
export const SAMPLE_FILE_FORMAT = "commons-sample-events";

/** The shape of `data/sample-events.json`. */
export type SampleFile = {
  format: typeof SAMPLE_FILE_FORMAT;
  version: 1;
  project: { id: string; name: string; goal: string; creator: string };
  events: Event[];
};

type Ref = { ref: string; prefix?: string };

// A body as written in a step: an event body whose id fields may hold a Ref.
// `parseEvent` checks each built event, so the type here stays loose.
type StepBody = Record<string, unknown>;

type Step = {
  /** The name later steps use to refer to what this step creates. */
  name?: string;
  at: string;
  author: string;
  agent?: string;
  kind: EventKind;
  body: StepBody;
};

const r = (ref: string): Ref => ({ ref });

// The fields that make a fact one of a work item's template sections (LLD-08).
const section = (workItem: string, heading: string) => ({
  workItem: r(workItem),
  section: heading,
});

function step(
  at: string,
  author: string,
  kind: EventKind,
  body: StepBody,
  options: { name?: string; agent?: string } = {},
): Step {
  return { at, author, kind, body, ...options };
}

// The made-up GitHub repo the team imported.
const REPO = "commons-sample/billing";

// Each step's time is UTC. The team works in Pacific time, so 17:00Z is 9 AM.
const STEPS: Step[] = [
  // Mon Dec 7: the team plans the launch, and sends invoices as HTML email.
  step("2026-12-07T17:00:00Z", "ana", "MemberAdded", { member: "ana", name: "Ana Ruiz" }),
  step("2026-12-07T17:01:00Z", "bob", "MemberAdded", { member: "bob", name: "Bob Okafor" }),
  step("2026-12-07T17:02:00Z", "chen", "MemberAdded", { member: "chen", name: "Chen Wei" }),
  step(
    "2026-12-07T17:05:00Z",
    "ana",
    "WorkItemOpened",
    {
      title: "Launch invoices",
      goal: "Send every customer a correct invoice by the launch on Dec 10.",
    },
    { name: "w-invoices" },
  ),
  step("2026-12-07T17:06:00Z", "ana", "FactAdded", {
    text: "Each invoice lists every line item with quantity and unit price, and shows tax separately.",
    sources: [{ kind: "other", ref: "Agreed with finance in the Dec 7 kickoff" }],
    ...section("w-invoices", "Requirements"),
    scope: "project",
  }),
  step(
    "2026-12-07T17:20:00Z",
    "chen",
    "FactAdded",
    {
      text: "Amounts in the legacy database are floats in dollars, and 37 invoices last year were off by one cent.",
      sources: [{ kind: "command", ref: "psql billing -f checks/cent-drift.sql (37 rows)" }],
      about: ["Money"],
      scope: "project",
    },
    { name: "f-floats" },
  ),
  step(
    "2026-12-07T17:25:00Z",
    "chen",
    "DecisionMade",
    {
      choice: "Store money as integer cents",
      reason: "Floats in dollars caused 37 one-cent errors on last year's invoices.",
      basedOn: [r("f-floats")],
      workItem: r("w-invoices"),
    },
    { name: "d-cents" },
  ),
  step(
    "2026-12-07T17:30:00Z",
    "ana",
    "DecisionMade",
    {
      choice: "Email invoices as HTML, with no PDF",
      reason: "Customers read invoices in email, and skipping PDFs saves building a renderer.",
      workItem: r("w-invoices"),
    },
    { name: "d-email" },
  ),
  step(
    "2026-12-07T17:40:00Z",
    "ana",
    "TaskCreated",
    { title: "Webhook retries", workItem: r("w-invoices") },
    { name: "t-webhooks" },
  ),
  step(
    "2026-12-07T17:45:00Z",
    "bob",
    "TaskCreated",
    { title: "Refund flow", workItem: r("w-invoices") },
    { name: "t-refunds" },
  ),
  step(
    "2026-12-07T19:00:00Z",
    "ana",
    "FactAdded",
    {
      text: "Finance needs a PDF attached to each invoice for their accounting system.",
      sources: [{ kind: "other", ref: "Said by finance in the Dec 7 billing review" }],
      about: ["Invoices", "Finance"],
      scope: "project",
    },
    { name: "f-finance-pdf" },
  ),
  step(
    "2026-12-07T21:00:00Z",
    "chen",
    "FactAdded",
    {
      text: "Finance rounds VAT once, on the invoice total.",
      sources: [{ kind: "other", ref: "Said by finance in the Dec 7 tax review" }],
      about: ["Tax", "VAT rounding"],
      scope: "project",
    },
    { name: "f-round-total" },
  ),
  step(
    "2026-12-07T21:15:00Z",
    "chen",
    "TaskCreated",
    {
      title: "Settle VAT rounding",
      workItem: r("w-invoices"),
      source: { kind: "other", ref: `github:${REPO}#20` },
    },
    { name: "t-vat" },
  ),

  // Tue Dec 8: finance wants PDFs, so the team decides to render them itself.
  step(
    "2026-12-08T17:00:00Z",
    "ana",
    "FactAdded",
    {
      text: "Finance wants invoice line items grouped by project, with a subtotal for each.",
      sources: [{ kind: "other", ref: "Said by finance in the Dec 8 invoice review" }],
      about: ["Invoices", "Finance"],
      scope: "project",
    },
    { name: "f-grouping", agent: "claude" },
  ),
  step(
    "2026-12-08T17:20:00Z",
    "ana",
    "DecisionMade",
    {
      choice: "Render invoice PDFs ourselves with headless Chromium",
      reason:
        "Finance needs a PDF attached, and grouping line items by project is a layout we control best ourselves.",
      supersedes: [r("d-email")],
      basedOn: [r("f-finance-pdf"), r("f-grouping")],
      workItem: r("w-invoices"),
    },
    { name: "d-pdf" },
  ),
  step(
    "2026-12-08T17:25:00Z",
    "ana",
    "TaskCreated",
    {
      title: "Render invoice PDFs",
      workItem: r("w-invoices"),
      source: { kind: "other", ref: `github:${REPO}#10` },
    },
    { name: "t-pdf" },
  ),
  step(
    "2026-12-08T17:40:00Z",
    "ana",
    "Claimed",
    { task: r("t-pdf"), until: Date.parse("2026-12-09T01:00:00Z") },
    { name: "c-pdf", agent: "claude" },
  ),
  step(
    "2026-12-08T17:41:00Z",
    "ana",
    "TaskStatusChanged",
    { task: r("t-pdf"), status: "doing" },
    { agent: "claude" },
  ),
  step(
    "2026-12-08T18:30:00Z",
    "bob",
    "FactAdded",
    {
      text: "The legacy scripts round VAT on each line item, so 1,240 of last year's invoices differ from finance's totals by 1 or 2 cents.",
      sources: [
        { kind: "file", ref: "legacy/billing/tax.py:88" },
        { kind: "command", ref: "./compare_vat_rounding --year 2025 (1,240 differ)" },
      ],
      about: ["Tax", "VAT rounding"],
      contradicts: [r("f-round-total")],
      scope: "project",
    },
    { name: "f-round-line", agent: "codex" },
  ),
  step(
    "2026-12-08T18:40:00Z",
    "chen",
    "TaskStatusChanged",
    {
      task: r("t-vat"),
      status: "blocked",
      note: "Two facts disagree on where VAT is rounded.",
    },
    { agent: "kiro" },
  ),
  step(
    "2026-12-08T23:50:00Z",
    "ana",
    "HandedOff",
    {
      task: r("t-pdf"),
      done: "A headless Chromium renderer draws 3 of the 11 invoice templates.",
      remaining:
        "8 templates, page breaks inside long line-item tables, and fonts for non-Latin names.",
    },
    { agent: "claude" },
  ),

  // Wed Dec 9: Claude finds PDFs need 4 more days, and the team switches to Stripe.
  step(
    "2026-12-09T16:10:00Z",
    "ana",
    "FactAdded",
    {
      text: "Rendering PDFs ourselves needs about 4 more days: 8 templates remain, and page breaks in long tables are unsolved.",
      sources: [
        { kind: "file", ref: "billing/pdf/SPIKE.md" },
        { kind: "command", ref: "npm test -w billing/pdf (3 of 11 templates pass)" },
      ],
      about: ["Invoices", "PDF rendering"],
      task: r("t-pdf"),
      estimate: true,
      scope: "project",
    },
    { name: "f-four-days", agent: "claude" },
  ),
  step(
    "2026-12-09T16:20:00Z",
    "ana",
    "FactAdded",
    {
      text: "Stripe Invoicing groups line items, adds custom fields, and emails a hosted invoice page with a PDF.",
      sources: [{ kind: "url", ref: "https://docs.stripe.com/invoicing" }],
      about: ["Invoices", "Stripe"],
      scope: "project",
    },
    { name: "f-stripe", agent: "claude" },
  ),
  step(
    "2026-12-09T16:35:00Z",
    "ana",
    "DecisionMade",
    {
      choice: "Use Stripe invoices, not our own PDFs",
      reason:
        "Rendering PDFs ourselves would take about 4 more days, and Stripe invoices already group line items and attach a PDF.",
      supersedes: [r("d-pdf")],
      basedOn: [r("f-four-days"), r("f-stripe"), r("f-finance-pdf"), r("gh-finance-pdf")],
      workItem: r("w-invoices"),
    },
    { name: "d-stripe", agent: "claude" },
  ),
  step(
    "2026-12-09T16:40:00Z",
    "ana",
    "TaskStatusChanged",
    {
      task: r("t-pdf"),
      status: "done",
      note: "Stopped: Stripe invoices replace our own PDFs.",
    },
    { agent: "claude" },
  ),
  step(
    "2026-12-09T16:45:00Z",
    "ana",
    "TaskCreated",
    {
      title: "Create Stripe invoice items from usage",
      workItem: r("w-invoices"),
      source: { kind: "other", ref: `github:${REPO}#12` },
    },
    { name: "t-stripe-items" },
  ),
  step(
    "2026-12-09T21:00:00Z",
    "bob",
    "TaskStatusChanged",
    { task: r("t-stripe-items"), status: "doing" },
    { agent: "codex" },
  ),
];

// The GitHub repo's pages, and the Notion task database the team imported.
const GITHUB = `https://github.com/${REPO}`;
const NOTION_DATABASE = "6f1c2a9e-4b7d-4e2a-9c3f-1d8e5b0a7c21";
const NOTION_DATABASE_URL =
  "https://www.notion.so/Billing-launch-tasks-6f1c2a9e4b7d4e2a9c3f1d8e5b0a7c21";

// Each imported item, by the name steps refer to it by: its system and ID.
const SOURCE_ITEMS = new Map<string, { system: SourceSystem; externalId: string }>();

type ItemVersion = { at: string; author?: string } & Partial<SourceItemBody>;

// The versions of one item, each written by a daemon's import at `at`. Each
// version repeats the item's fixed fields and changes what moved.
function item(
  name: string,
  fixed: Omit<SourceItemBody, "updatedAt" | "via" | "status"> &
    Partial<Pick<SourceItemBody, "status">>,
  versions: ItemVersion[],
): Step[] {
  SOURCE_ITEMS.set(name, { system: fixed.system, externalId: fixed.externalId });
  return versions.map(({ at, author = "ana", ...changes }) => {
    // The system's updated time is a few minutes before the import that saw it.
    const updatedAt = new Date(Date.parse(at) - 4 * 60_000).toISOString().replace(".000Z", "Z");
    return step(at, author, "SourceItemSeen", {
      status: "open",
      updatedAt,
      via: "daemon",
      ...fixed,
      ...changes,
    });
  });
}

const milestone = (number: number, title: string, due: string, excerpt: string) => ({
  system: "github" as const,
  externalId: `${REPO}/milestone/${number}`,
  type: "milestone" as const,
  url: `${GITHUB}/milestone/${number}`,
  title,
  excerpt,
  fields: { due },
});

const issue = (
  number: number,
  title: string,
  excerpt: string,
  options: { milestone?: number; labels?: string; assignees?: string; links?: number[] } = {},
) => ({
  system: "github" as const,
  externalId: `${REPO}#${number}`,
  type: "issue" as const,
  url: `${GITHUB}/issues/${number}`,
  title,
  excerpt,
  state: "open",
  ...(options.milestone === undefined ? {} : { parent: `${REPO}/milestone/${options.milestone}` }),
  ...(options.links === undefined
    ? {}
    : { links: options.links.map((linked) => `${REPO}#${linked}`) }),
  ...fieldsOf(options),
});

const pull = (
  number: number,
  title: string,
  excerpt: string,
  closes: number[],
  options: { milestone?: number; labels?: string; assignees?: string } = {},
) => ({
  ...issue(number, title, excerpt, { ...options, links: closes }),
  type: "pull" as const,
  url: `${GITHUB}/pull/${number}`,
});

const row = (id: string, title: string, excerpt: string, fields: Record<string, string>) => ({
  system: "notion" as const,
  externalId: id,
  type: "row" as const,
  url: `https://www.notion.so/${title.replace(/[^A-Za-z0-9]+/g, "-")}-${id.replaceAll("-", "")}`,
  title,
  excerpt,
  parent: NOTION_DATABASE,
  fields,
});

function fieldsOf(options: { labels?: string; assignees?: string }) {
  const fields = {
    ...(options.labels === undefined ? {} : { labels: options.labels }),
    ...(options.assignees === undefined ? {} : { assignees: options.assignees }),
  };
  return Object.keys(fields).length === 0 ? {} : { fields };
}

const done = { status: "done" as const, state: "closed" };

const SOURCE_STEPS: Step[] = [
  // Mon Dec 7: Ana connects the repo and the Notion database, and her daemon
  // imports what is there.
  ...item(
    "gh-m-invoices",
    milestone(1, "Invoices v1", "2026-12-10", "Every customer gets a correct invoice at launch."),
    [{ at: "2026-12-07T17:10:30Z" }],
  ),
  ...item(
    "gh-finance-pdf",
    issue(
      9,
      "Finance needs a PDF attached to each invoice",
      "Finance's accounting system takes invoices only as PDF attachments. HTML email alone won't do.",
      { milestone: 1, labels: "finance", assignees: "ana" },
    ),
    // Closed once the Dec 9 decision settles it. On launch day finance edits
    // it, the newest change after the Stripe decision, which `check` shows
    // (LLD-14).
    [
      { at: "2026-12-07T19:10:30Z" },
      { at: "2026-12-09T16:50:30Z", ...done },
      {
        at: "2026-12-10T16:10:30Z",
        ...done,
        excerpt:
          "Finance needs a PDF attached to each invoice, and the PDF must show the VAT number.",
      },
    ],
  ),
  ...item(
    "gh-vat-rates",
    issue(
      21,
      "Load EU VAT rates from TEDB",
      "Rates change a few times a year; read them from TEDB.",
      {
        milestone: 1,
        labels: "tax",
        assignees: "chen",
      },
    ),
    [
      { at: "2026-12-07T17:12:30Z", author: "chen" },
      { at: "2026-12-07T23:10:30Z", author: "chen", ...done },
    ],
  ),
  ...item(
    "gh-timeouts",
    issue(
      13,
      "Webhook handler times out on invoice.paid",
      "212 of 10,480 invoice.paid deliveries timed out. The handler waits for the email to send.",
      { milestone: 1, labels: "bug, webhooks" },
    ),
    [{ at: "2026-12-07T17:35:30Z" }],
  ),
  ...item(
    "notion-database",
    {
      system: "notion",
      externalId: NOTION_DATABASE,
      type: "page",
      url: NOTION_DATABASE_URL,
      title: "Billing launch tasks",
      excerpt: "What finance needs before the first invoices go out.",
    },
    [{ at: "2026-12-07T19:20:30Z" }],
  ),
  ...item(
    "notion-fields",
    row(
      "a3d4e5f6-0718-4293-8a4b-5c6d7e8f9012",
      "Collect finance's invoice field list",
      "Finance listed the fields their accounting system reads from each invoice.",
      { assignees: "Ana Ruiz" },
    ),
    [
      { at: "2026-12-07T19:21:30Z", state: "In progress" },
      { at: "2026-12-08T18:10:30Z", ...done, state: "Done" },
    ],
  ),
  ...item(
    "notion-sign-off",
    row(
      "e7182930-4b5c-46d7-8e8f-901234567890",
      "Sign off the launch invoice run",
      "Finance reviews the first invoice run before invoices go to customers.",
      { assignees: "Ana Ruiz", due: "2026-12-10" },
    ),
    [{ at: "2026-12-07T19:22:30Z", state: "Not started" }],
  ),
  ...item(
    "gh-vat-rounding",
    issue(
      20,
      "Round VAT per line or on the total?",
      "The legacy scripts round each line; finance's totals round once on the invoice. They differ by 1 or 2 cents.",
      { milestone: 1, labels: "tax, question", assignees: "chen" },
    ),
    [{ at: "2026-12-07T21:10:30Z", author: "chen" }],
  ),

  // Tue Dec 8: the PDF renderer.
  ...item(
    "gh-pdf-pr",
    pull(
      10,
      "Render invoice PDFs with headless Chromium",
      "Refs #9. Draws 3 of the 11 invoice templates so far.",
      [9],
      { milestone: 1, labels: "invoices", assignees: "ana" },
    ),
    [
      { at: "2026-12-08T23:55:30Z" },
      { at: "2026-12-09T16:45:30Z", status: "closed", state: "closed" },
    ],
  ),

  // Wed Dec 9: Stripe instead.
  ...item(
    "gh-stripe",
    issue(
      11,
      "Use Stripe invoices instead of our own PDFs",
      "Stripe Invoicing groups line items and attaches a PDF, which covers what finance asked for in #9.",
      { milestone: 1, labels: "invoices", assignees: "ana", links: [9] },
    ),
    [{ at: "2026-12-09T16:40:30Z" }, { at: "2026-12-09T16:51:30Z", ...done }],
  ),
  ...item(
    "notion-tell-finance",
    row(
      "b4e5f607-1829-43a4-9b5c-6d7e8f901234",
      "Tell finance about Stripe invoice PDFs",
      "Show finance a Stripe test invoice and confirm the attached PDF works for them.",
      { assignees: "Ana Ruiz" },
    ),
    [{ at: "2026-12-09T17:00:30Z", status: "doing", state: "In progress" }],
  ),
  ...item(
    "gh-alert",
    issue(
      15,
      "Alert when a webhook event fails 6 times",
      "Page the on-call person when one event fails 6 times in a row.",
      { milestone: 1, labels: "webhooks", assignees: "bob" },
    ),
    [{ at: "2026-12-09T19:11:30Z", author: "bob" }],
  ),
  ...item(
    "gh-stripe-items",
    pull(
      12,
      "Create Stripe invoice items from usage",
      "Refs #11. Turns hourly usage totals into Stripe invoice items.",
      [11],
      { milestone: 1, labels: "invoices", assignees: "bob" },
    ),
    [{ at: "2026-12-09T21:05:30Z", author: "bob", status: "doing" }],
  ),

  // Three tasks link to imported items (LLD-12), and when two of them are
  // done on Dec 10, Commons proposes the matching update. Both proposals
  // wait for a person: close GitHub issue #15, and set the Notion row's
  // Status to Done.
  step(
    "2026-12-09T17:03:00Z",
    "ana",
    "TaskCreated",
    {
      title: "Tell finance about Stripe invoice PDFs",
      workItem: r("w-invoices"),
      source: { kind: "other", ref: "notion:b4e5f607-1829-43a4-9b5c-6d7e8f901234" },
    },
    { name: "t-tell-finance" },
  ),
  step(
    "2026-12-09T19:13:00Z",
    "bob",
    "TaskCreated",
    {
      title: "Alert when a webhook event fails 6 times",
      workItem: r("w-invoices"),
      source: { kind: "other", ref: `github:${REPO}#15` },
    },
    { name: "t-alert" },
  ),

  // Thu Dec 10, launch day: the refund flow waits for finance, and two
  // linked tasks are done.
  step("2026-12-10T16:25:00Z", "bob", "FactAdded", {
    text: "The refund flow is blocked until finance sends its refund policy for partial refunds.",
    sources: [{ kind: "other", ref: "Said by finance in the Dec 10 launch check" }],
    about: ["Refunds", "Finance"],
    task: r("t-refunds"),
    scope: "project",
  }),
  step("2026-12-10T16:30:00Z", "bob", "TaskStatusChanged", {
    task: r("t-refunds"),
    status: "blocked",
    note: "Waiting for finance's refund policy.",
  }),
  step(
    "2026-12-10T17:00:00Z",
    "bob",
    "TaskStatusChanged",
    { task: r("t-alert"), status: "done" },
    { agent: "codex" },
  ),
  step("2026-12-10T17:00:30Z", "bob", "UpdateProposed", {
    target: r("gh-alert"),
    system: "github",
    externalId: `${REPO}#15`,
    baseUpdatedAt: "2026-12-09T19:07:30Z",
    baseState: "open",
    change: [
      { op: "set-state", to: "closed" },
      {
        op: "comment",
        text: '"Alert when a webhook event fails 6 times" is done in Commons, set by Bob Okafor.',
      },
    ],
    because: [r("t-alert")],
    reason: 'Task "Alert when a webhook event fails 6 times" is done',
  }),
  step("2026-12-10T17:30:00Z", "ana", "TaskStatusChanged", {
    task: r("t-tell-finance"),
    status: "done",
  }),
  step("2026-12-10T17:30:30Z", "ana", "UpdateProposed", {
    target: r("notion-tell-finance"),
    system: "notion",
    externalId: "b4e5f607-1829-43a4-9b5c-6d7e8f901234",
    baseUpdatedAt: "2026-12-09T16:56:30Z",
    baseState: "In progress",
    change: [
      { op: "set-status", property: "Status", to: "Done" },
      {
        op: "comment",
        text: '"Tell finance about Stripe invoice PDFs" is done in Commons, set by Ana Ruiz.',
      },
    ],
    because: [r("t-tell-finance")],
    reason: 'Task "Tell finance about Stripe invoice PDFs" is done',
  }),

  // Two facts cite imported items.
  step(
    "2026-12-08T18:45:00Z",
    "chen",
    "FactAdded",
    {
      text: "Issue #20 is still open: the team hasn't chosen between rounding VAT per line and on the invoice total.",
      sources: [{ kind: "other", ref: `github:${REPO}#20` }],
      about: ["Tax", "VAT rounding"],
      scope: "project",
    },
    { agent: "kiro" },
  ),
  step(
    "2026-12-10T18:00:00Z",
    "ana",
    "FactAdded",
    {
      text: "Finance signs off the first invoice run on Dec 10, before invoices go to customers.",
      sources: [{ kind: "other", ref: "notion:e7182930-4b5c-46d7-8e8f-901234567890" }],
      about: ["Finance", "Invoices"],
      scope: "project",
    },
    // Ana runs Codex beside Claude, and both write to the same memory.
    { agent: "codex" },
  ),
];

// Every step of the story in time order: the team's own events, and the
// imports and citations of source items.
function storySteps(): Step[] {
  const steps = [...STEPS, ...SOURCE_STEPS].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return steps;
}

function resolve(value: unknown, ids: Map<string, string>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => resolve(item, ids));
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    if ("ref" in value && keys.every((key) => key === "ref" || key === "prefix")) {
      const { ref, prefix = "" } = value as Ref;
      const id = ids.get(ref);
      if (id === undefined) {
        throw new Error(`the sample refers to ${ref} before it exists`);
      }
      return prefix + id;
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolve(item, ids)]),
    );
  }
  return value;
}

/** Builds every sample event, validated, in story order, with references resolved. */
export async function buildSampleEvents(): Promise<Event[]> {
  const ids = new Map<string, string>();
  // A source item's ID is derived, so a step may name it before its import.
  for (const [name, ref] of SOURCE_ITEMS) {
    ids.set(name, await sourceEntityId(SAMPLE_PROJECT_ID, ref.system, ref.externalId));
  }
  const events: Event[] = [];
  let previousMs = 0;
  for (const s of storySteps()) {
    const ms = Date.parse(s.at);
    if (!(ms > previousMs)) {
      throw new Error(`sample steps must move forward in time: ${s.at}`);
    }
    previousMs = ms;
    const event = parseEvent({
      v: EVENT_SCHEMA_VERSION,
      kind: s.kind,
      project: SAMPLE_PROJECT_ID,
      author: s.author,
      ...(s.agent === undefined ? {} : { agent: s.agent }),
      hlc: formatHlc({ ms, counter: 0, member: s.author }),
      body: resolve(s.body, ids),
    });
    if (s.name !== undefined) {
      ids.set(s.name, await eventId(event));
    }
    events.push(event);
  }
  return events;
}

/** The whole sample file. */
export async function buildSampleFile(): Promise<SampleFile> {
  return {
    format: SAMPLE_FILE_FORMAT,
    version: 1,
    project: {
      id: SAMPLE_PROJECT_ID,
      name: SAMPLE_PROJECT_NAME,
      goal: SAMPLE_PROJECT_GOAL,
      creator: SAMPLE_CREATOR,
    },
    events: await buildSampleEvents(),
  };
}
