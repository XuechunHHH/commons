// The sample project "Billing rewrite": two weeks of a small team's history,
// from Nov 20 to Dec 4 2026, written as readable steps. `buildSampleEvents`
// turns the steps into real events with real IDs, in order, so a step can
// refer to an earlier fact, decision, work item, task, or claim by name.
//
// The story follows HLD section 20: on 12/3 the team decides to render PDFs
// themselves, on 12/4 an agent learns that would take about 4 more days, and
// the team switches to Stripe invoices, linked to the decision it replaced.
// Two facts disagree on VAT rounding, so the brief has something to settle.
// On Dec 4 Ana runs Claude and Codex side by side on the webhook work: Codex
// finds the timeouts, and Claude decides from what Codex recorded.
//
// The memory also holds what the team wrote elsewhere (LLD-10): about 30
// items from the team's GitHub repo (issues, pull requests that close them,
// three milestones, the README, and ADRs) and a small Notion task database,
// imported by Ana's and Bob's daemons as they changed. Three decisions and
// two facts cite them. Two tasks link to imported items, and when each is
// done, Commons proposes the matching update (LLD-12): close GitHub issue
// #15, and set a Notion row's Status to Done. Both wait for a person. The
// repo, the database, and every item are made up.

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
  // Nov 20: the project starts with discovery.
  step("2026-11-20T17:00:00Z", "ana", "MemberAdded", { member: "ana", name: "Ana Ruiz" }),
  step(
    "2026-11-20T17:02:00Z",
    "ana",
    "WorkItemOpened",
    {
      title: "Discovery",
      goal: "Find out what the legacy billing scripts do before we replace them.",
    },
    { name: "w-discovery" },
  ),
  step(
    "2026-11-20T17:05:00Z",
    "ana",
    "TaskCreated",
    { title: "Read the legacy invoice scripts", workItem: r("w-discovery") },
    { name: "t-read-scripts" },
  ),
  step(
    "2026-11-20T17:06:00Z",
    "ana",
    "TaskCreated",
    {
      title: "Audit legacy discount codes",
      workItem: r("w-discovery"),
      source: { kind: "other", ref: `github:${REPO}#3` },
    },
    { name: "t-discounts" },
  ),
  step("2026-11-20T17:40:00Z", "bob", "MemberAdded", { member: "bob", name: "Bob Okafor" }),
  step("2026-11-20T18:10:00Z", "chen", "MemberAdded", { member: "chen", name: "Chen Wei" }),
  step(
    "2026-11-20T21:40:00Z",
    "ana",
    "TaskStatusChanged",
    { task: r("t-read-scripts"), status: "doing" },
    { agent: "claude" },
  ),
  step(
    "2026-11-20T22:10:00Z",
    "ana",
    "FactAdded",
    {
      text: "The legacy billing is 14 Python scripts that cron runs at 02:00 UTC on the 1st of each month.",
      sources: [{ kind: "file", ref: "legacy/billing/crontab" }],
      about: ["Legacy billing"],
      task: r("t-read-scripts"),
      scope: "project",
    },
    { name: "f-cron", agent: "claude" },
  ),
  step(
    "2026-11-20T22:15:00Z",
    "ana",
    "FactAdded",
    {
      text: "The monthly CSV export has one row per line item, with customer, plan, quantity, and unit price in cents.",
      sources: [{ kind: "file", ref: "legacy/billing/export_csv.py@4e1c9a2" }],
      about: ["Legacy billing", "Invoices"],
      task: r("t-read-scripts"),
      scope: "project",
    },
    { name: "f-csv", agent: "claude" },
  ),

  // Nov 23: money as cents, and invoice generation opens.
  step(
    "2026-11-23T17:20:00Z",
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
    "2026-11-23T17:40:00Z",
    "chen",
    "DecisionMade",
    {
      choice: "Store money as integer cents",
      reason: "Floats in dollars caused 37 one-cent errors on last year's invoices.",
      basedOn: [r("f-floats"), r("gh-floats")],
    },
    { name: "d-cents" },
  ),
  step(
    "2026-11-23T18:00:00Z",
    "ana",
    "WorkItemOpened",
    {
      title: "Invoice generation",
      goal: "Every customer gets a correct monthly invoice they can download as a PDF.",
    },
    { name: "w-invoices" },
  ),
  step("2026-11-23T18:10:00Z", "ana", "FactAdded", {
    text: "Each invoice lists every line item with quantity and unit price, shows tax separately, and comes as a PDF a customer can download.",
    sources: [{ kind: "other", ref: "Agreed with finance in the Nov 23 kickoff" }],
    ...section("w-invoices", "Requirements"),
    scope: "project",
  }),
  step(
    "2026-11-23T18:30:00Z",
    "ana",
    "DecisionMade",
    {
      choice: "Build the first invoices from the legacy CSV export",
      reason:
        "The new usage pipeline won't be ready until mid-December, and the CSV already has every line item.",
      basedOn: [r("f-csv")],
      workItem: r("w-invoices"),
    },
    { name: "d-csv" },
  ),
  step(
    "2026-11-23T18:35:00Z",
    "ana",
    "TaskCreated",
    { title: "Map line items from the legacy CSV", workItem: r("w-invoices") },
    { name: "t-map" },
  ),
  step(
    "2026-11-23T18:36:00Z",
    "ana",
    "TaskCreated",
    { title: "Design the invoice layout", workItem: r("w-invoices") },
    { name: "t-layout" },
  ),

  // Nov 24: email-only invoices, and usage import opens.
  step(
    "2026-11-24T17:30:00Z",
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
    "2026-11-24T18:00:00Z",
    "bob",
    "WorkItemOpened",
    { title: "Usage import", goal: "Import metered usage from the event pipeline every hour." },
    { name: "w-usage" },
  ),
  step(
    "2026-11-24T18:05:00Z",
    "bob",
    "TaskCreated",
    { title: "Parser speed", workItem: r("w-usage") },
    { name: "t-parser" },
  ),
  step(
    "2026-11-24T18:06:00Z",
    "bob",
    "TaskCreated",
    { title: "Deduplicate usage rows", workItem: r("w-usage") },
    { name: "t-dedupe" },
  ),
  step(
    "2026-11-24T20:15:00Z",
    "bob",
    "FactAdded",
    {
      text: "Parsing one day of usage events takes 41 minutes with the current parser.",
      sources: [{ kind: "command", ref: "time ./parse_usage --day 2026-11-23" }],
      about: ["Usage import"],
      task: r("t-parser"),
      scope: "project",
    },
    { name: "f-parse-slow", agent: "codex" },
  ),

  // Nov 25: cron cleanup opens, discount codes and line items.
  step(
    "2026-11-25T17:10:00Z",
    "ana",
    "WorkItemOpened",
    {
      title: "Legacy cron cleanup",
      goal: "Turn off the legacy billing cron jobs once the new service sends invoices.",
    },
    { name: "w-cron" },
  ),
  step(
    "2026-11-25T17:12:00Z",
    "ana",
    "TaskCreated",
    { title: "Archive the legacy scripts", workItem: r("w-cron") },
    { name: "t-archive" },
  ),
  step(
    "2026-11-25T17:13:00Z",
    "ana",
    "TaskCreated",
    { title: "Delete the old cron job", workItem: r("w-cron") },
    { name: "t-delete-cron" },
  ),
  step("2026-11-25T18:00:00Z", "bob", "TaskStatusChanged", { task: r("t-map"), status: "doing" }),
  step(
    "2026-11-25T19:20:00Z",
    "chen",
    "FactAdded",
    {
      text: "Discount codes in the legacy database have no expiry date, and 212 codes are still active.",
      sources: [{ kind: "command", ref: "psql billing -f checks/active-discounts.sql (212 rows)" }],
      about: ["Discounts"],
      task: r("t-discounts"),
      scope: "project",
    },
    { name: "f-discounts" },
  ),
  step(
    "2026-11-25T22:45:00Z",
    "bob",
    "FactAdded",
    {
      text: "Line items map one to one from the CSV, except bundles, which split into one row per product.",
      sources: [{ kind: "file", ref: "billing/import/csv_map.ts" }],
      about: ["Invoices"],
      task: r("t-map"),
      scope: "project",
    },
    { name: "f-bundles", agent: "codex" },
  ),

  // Nov 26 and 27: line items done, discovery closes.
  step(
    "2026-11-26T17:30:00Z",
    "bob",
    "TaskStatusChanged",
    { task: r("t-map"), status: "done" },
    { agent: "codex" },
  ),
  step(
    "2026-11-26T18:00:00Z",
    "bob",
    "TaskStatusChanged",
    { task: r("t-dedupe"), status: "doing" },
    { agent: "codex" },
  ),
  step(
    "2026-11-26T21:30:00Z",
    "bob",
    "FactAdded",
    {
      text: "The event pipeline delivers usage at least once, and 0.4% of one sample day were duplicates.",
      sources: [{ kind: "command", ref: "./dedupe_report --day 2026-11-25" }],
      about: ["Usage import"],
      task: r("t-dedupe"),
      scope: "project",
    },
    { name: "f-dupes", agent: "codex" },
  ),
  step("2026-11-27T17:15:00Z", "ana", "TaskStatusChanged", {
    task: r("t-read-scripts"),
    status: "done",
  }),
  step("2026-11-27T17:30:00Z", "ana", "WorkItemClosed", {
    workItem: r("w-discovery"),
    moves: [{ task: r("t-discounts"), to: r("w-invoices") }],
  }),
  step(
    "2026-11-27T19:00:00Z",
    "ana",
    "FactAdded",
    {
      text: "Finance needs a PDF attached to each invoice for their accounting system.",
      sources: [{ kind: "other", ref: "Said by finance in the Nov 27 billing review" }],
      about: ["Invoices", "Finance"],
      scope: "project",
    },
    { name: "f-finance-pdf" },
  ),

  // Nov 30: payments open, the ledger and batches are decided.
  step(
    "2026-11-30T17:00:00Z",
    "ana",
    "WorkItemOpened",
    {
      title: "Payments and webhooks",
      goal: "Take payments through Stripe, and keep our records in step with Stripe's webhooks.",
    },
    { name: "w-payments" },
  ),
  step("2026-11-30T17:01:00Z", "ana", "FactAdded", {
    text: "A payment recorded by Stripe is in our ledger within a minute, even when a webhook is delivered twice or late.",
    sources: [{ kind: "other", ref: "Written by Ana when the work item opened" }],
    ...section("w-payments", "Requirements"),
    scope: "project",
  }),
  step(
    "2026-11-30T17:02:00Z",
    "ana",
    "TaskCreated",
    { title: "Webhook retries", workItem: r("w-payments") },
    { name: "t-webhooks" },
  ),
  step(
    "2026-11-30T17:03:00Z",
    "ana",
    "TaskCreated",
    { title: "Handle failed payments", workItem: r("w-payments") },
    { name: "t-failed" },
  ),
  step(
    "2026-11-30T17:04:00Z",
    "bob",
    "TaskCreated",
    { title: "Refund flow", workItem: r("w-payments") },
    { name: "t-refunds" },
  ),
  step(
    "2026-11-30T18:30:00Z",
    "chen",
    "DecisionMade",
    {
      choice: "Keep the billing ledger in Postgres",
      reason:
        "Invoices and payments must change together in one transaction, and the team already runs Postgres.",
      workItem: r("w-payments"),
    },
    { name: "d-postgres" },
  ),
  step(
    "2026-11-30T21:00:00Z",
    "bob",
    "DecisionMade",
    {
      choice: "Import usage in hourly batches, not as a stream",
      reason:
        "Invoices need only hourly totals, and a batch is easy to run again after a duplicate delivery.",
      basedOn: [r("f-dupes")],
      workItem: r("w-usage"),
    },
    { name: "d-batches" },
  ),

  // Dec 1: tax opens, the parser gets faster.
  step(
    "2026-12-01T17:00:00Z",
    "chen",
    "WorkItemOpened",
    { title: "Tax calculation", goal: "Charge the right VAT and sales tax on every invoice." },
    { name: "w-tax" },
  ),
  step(
    "2026-12-01T17:02:00Z",
    "chen",
    "TaskCreated",
    { title: "EU VAT rates table", workItem: r("w-tax") },
    { name: "t-vat-table" },
  ),
  step(
    "2026-12-01T17:03:00Z",
    "chen",
    "TaskCreated",
    { title: "Rounding rule for VAT", workItem: r("w-tax") },
    { name: "t-rounding" },
  ),
  step("2026-12-01T17:30:00Z", "chen", "TaskStatusChanged", {
    task: r("t-vat-table"),
    status: "doing",
  }),
  step(
    "2026-12-01T19:10:00Z",
    "chen",
    "FactAdded",
    {
      text: "EU VAT rates change a few times a year, and the EU's TEDB database lists the current rate for each country.",
      sources: [{ kind: "url", ref: "https://ec.europa.eu/taxation_customs/tedb/" }],
      about: ["Tax"],
      task: r("t-vat-table"),
      scope: "project",
    },
    { name: "f-tedb" },
  ),
  step(
    "2026-12-01T20:00:00Z",
    "bob",
    "TaskStatusChanged",
    { task: r("t-parser"), status: "doing" },
    { agent: "codex" },
  ),
  step(
    "2026-12-01T23:40:00Z",
    "bob",
    "FactAdded",
    {
      text: "Streaming the JSON instead of loading it whole cut one day of usage from 41 minutes to 6.",
      sources: [{ kind: "command", ref: "time ./parse_usage --day 2026-11-23 --streaming" }],
      about: ["Usage import"],
      task: r("t-parser"),
      scope: "project",
    },
    { name: "f-parse-fast", agent: "codex" },
  ),

  // Dec 2: VAT rates done, cron cleanup closes with a task left behind.
  step("2026-12-02T17:20:00Z", "chen", "TaskStatusChanged", {
    task: r("t-vat-table"),
    status: "done",
  }),
  step(
    "2026-12-02T18:00:00Z",
    "chen",
    "FactAdded",
    {
      text: "Finance rounds VAT once, on the invoice total.",
      sources: [{ kind: "other", ref: "Said by finance in the Dec 2 tax review" }],
      about: ["Tax", "VAT rounding"],
      scope: "project",
    },
    { name: "f-round-total" },
  ),
  step("2026-12-02T18:30:00Z", "ana", "TaskStatusChanged", {
    task: r("t-archive"),
    status: "done",
  }),
  step("2026-12-02T18:40:00Z", "ana", "WorkItemClosed", { workItem: r("w-cron"), moves: [] }),
  step(
    "2026-12-02T19:00:00Z",
    "bob",
    "FactAdded",
    {
      text: "Stripe test clocks move a subscription through billing cycles without waiting for real time.",
      sources: [{ kind: "url", ref: "https://docs.stripe.com/billing/testing/test-clocks" }],
      about: ["Stripe", "Testing"],
      scope: "project",
    },
    { name: "f-test-clocks" },
  ),
  step(
    "2026-12-02T19:20:00Z",
    "bob",
    "DecisionMade",
    {
      choice: "Test billing cycles with Stripe test clocks",
      reason:
        "A test clock runs a customer through a whole month in seconds, so cycle tests fit in CI.",
      basedOn: [r("f-test-clocks")],
      workItem: r("w-payments"),
    },
    { name: "d-test-clocks" },
  ),
  step("2026-12-02T21:00:00Z", "bob", "TaskStatusChanged", {
    task: r("t-refunds"),
    status: "blocked",
    note: "Waiting for finance's refund policy.",
  }),
  step("2026-12-02T22:00:00Z", "ana", "TaskStatusChanged", {
    task: r("t-layout"),
    status: "doing",
  }),

  // Dec 3: VAT facts disagree, and the team decides to render PDFs.
  step(
    "2026-12-03T17:30:00Z",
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
  step("2026-12-03T18:00:00Z", "chen", "TaskStatusChanged", {
    task: r("t-rounding"),
    status: "blocked",
    note: "Two facts disagree on where VAT is rounded.",
  }),
  step(
    "2026-12-03T19:00:00Z",
    "ana",
    "FactAdded",
    {
      text: "Finance wants invoice line items grouped by project, with a subtotal for each.",
      sources: [{ kind: "other", ref: "Said by finance in the Dec 3 invoice review" }],
      about: ["Invoices", "Finance"],
      scope: "project",
    },
    { name: "f-grouping", agent: "claude" },
  ),
  step(
    "2026-12-03T19:20:00Z",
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
    "2026-12-03T19:25:00Z",
    "ana",
    "TaskCreated",
    { title: "Render invoice PDFs", workItem: r("w-invoices") },
    { name: "t-pdf" },
  ),
  step(
    "2026-12-03T19:40:00Z",
    "ana",
    "Claimed",
    { task: r("t-pdf"), until: Date.parse("2026-12-04T01:00:00Z") },
    { name: "c-pdf", agent: "claude" },
  ),
  step(
    "2026-12-03T19:41:00Z",
    "ana",
    "TaskStatusChanged",
    { task: r("t-pdf"), status: "doing" },
    { agent: "claude" },
  ),
  step(
    "2026-12-03T23:50:00Z",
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

  // Dec 4: the agent learns PDFs would take 4 more days, and the team switches to Stripe.
  step(
    "2026-12-04T16:10:00Z",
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
    "2026-12-04T16:20:00Z",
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
    "2026-12-04T16:35:00Z",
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
    "2026-12-04T16:40:00Z",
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
    "2026-12-04T16:45:00Z",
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
    "2026-12-04T17:10:00Z",
    "ana",
    "TaskStatusChanged",
    { task: r("t-webhooks"), status: "doing" },
    { agent: "claude" },
  ),
  step(
    "2026-12-04T18:00:00Z",
    "bob",
    "Claimed",
    { task: r("t-parser"), until: Date.parse("2026-12-04T23:00:00Z") },
    { name: "c-parser", agent: "codex" },
  ),
  step(
    "2026-12-04T18:30:00Z",
    "ana",
    "FactAdded",
    {
      text: "Stripe retries a failed webhook for up to 3 days, with exponential backoff.",
      sources: [{ kind: "url", ref: "https://docs.stripe.com/webhooks" }],
      about: ["Stripe", "Webhooks"],
      task: r("t-webhooks"),
      scope: "project",
    },
    { name: "f-retries", agent: "claude" },
  ),
  step(
    "2026-12-04T18:34:00Z",
    "ana",
    "FactAdded",
    {
      text: "Every webhook event has an id, so storing it lets the handler ignore duplicates.",
      sources: [{ kind: "url", ref: "https://docs.stripe.com/webhooks#handle-duplicate-events" }],
      about: ["Stripe", "Webhooks"],
      task: r("t-webhooks"),
      scope: "project",
    },
    { name: "f-event-ids", agent: "codex" },
  ),
  step(
    "2026-12-04T18:40:00Z",
    "ana",
    "FactAdded",
    {
      text: "Our webhook handler timed out on 2% of invoice.paid events, because it waited for the email to send.",
      sources: [
        { kind: "command", ref: "grep -c timeout logs/webhooks-2026-12-03.log (212 of 10,480)" },
      ],
      about: ["Webhooks"],
      task: r("t-webhooks"),
      scope: "project",
    },
    { name: "f-timeouts", agent: "codex" },
  ),
  step(
    "2026-12-04T19:00:00Z",
    "ana",
    "DecisionMade",
    {
      choice: "Acknowledge webhooks at once, then process them from a queue",
      reason:
        "Stripe retries slow handlers, and waiting for email made 2% of our handlers time out.",
      basedOn: [r("f-retries"), r("f-event-ids"), r("f-timeouts"), r("gh-timeouts")],
      workItem: r("w-payments"),
    },
    { name: "d-queue", agent: "claude" },
  ),
  step(
    "2026-12-04T19:05:00Z",
    "ana",
    "TaskStatusChanged",
    { task: r("t-webhooks"), status: "done" },
    { agent: "claude" },
  ),
  step(
    "2026-12-04T19:06:00Z",
    "ana",
    "HandedOff",
    {
      task: r("t-webhooks"),
      done: "Webhooks are acknowledged at once and processed from a queue, and duplicates are ignored by event id.",
      remaining: "Alert when one event fails 6 times in a row.",
    },
    { agent: "claude" },
  ),
  step(
    "2026-12-04T21:00:00Z",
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

const doc = (path: string, title: string, excerpt: string) => ({
  system: "github" as const,
  externalId: `${REPO}/doc/${path}`,
  type: "doc" as const,
  url: `${GITHUB}/blob/main/${path}`,
  title,
  excerpt,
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
const merged = { status: "done" as const, state: "merged" };

const SOURCE_STEPS: Step[] = [
  // Nov 20: Ana connects the repo, and her daemon imports what is there.
  ...item(
    "gh-m-discovery",
    milestone(1, "Discovery", "2026-11-27", "Learn what the legacy billing scripts do."),
    [{ at: "2026-11-20T17:30:30Z" }, { at: "2026-11-27T17:40:30Z", ...done }],
  ),
  ...item(
    "gh-m-invoices",
    milestone(2, "Invoices v1", "2026-12-18", "Every customer gets a correct monthly invoice."),
    [{ at: "2026-11-20T17:31:30Z" }],
  ),
  ...item(
    "gh-m-usage",
    milestone(3, "Usage pipeline", "2026-12-11", "Import metered usage every hour."),
    [{ at: "2026-11-20T17:32:30Z" }],
  ),
  ...item(
    "gh-readme",
    doc(
      "README.md",
      "Billing service",
      "One service that replaces the legacy billing scripts: it imports usage, builds invoices, and takes payments through Stripe. See docs/adr for the decisions behind it.",
    ),
    [{ at: "2026-11-20T17:33:30Z" }],
  ),
  ...item(
    "gh-inventory",
    issue(
      1,
      "Inventory the legacy billing scripts",
      "List every script cron runs on the 1st, what it reads, and what it writes.",
      { milestone: 1, assignees: "ana" },
    ),
    [{ at: "2026-11-20T17:34:30Z" }, { at: "2026-11-27T17:20:30Z", ...done }],
  ),
  ...item(
    "gh-discounts",
    issue(
      3,
      "Audit legacy discount codes",
      "Some codes look years old. Find which are still used before we migrate them.",
      { milestone: 2, labels: "migration", assignees: "chen" },
    ),
    [{ at: "2026-11-20T17:35:30Z" }],
  ),
  ...item(
    "gh-cron",
    issue(
      22,
      "Turn off the legacy cron jobs",
      "Once the new service sends a month of invoices, remove the cron entries and keep the scripts archived.",
      { labels: "cleanup" },
    ),
    [{ at: "2026-11-20T17:36:30Z" }],
  ),
  ...item(
    "gh-archive",
    issue(
      23,
      "Archive the legacy billing scripts",
      "Move the 14 scripts into an archive folder with a note on what replaced each one.",
      { labels: "cleanup" },
    ),
    [{ at: "2026-11-20T17:37:30Z" }],
  ),

  // Nov 22 and 23: the cent errors, and the fix.
  ...item(
    "gh-floats",
    issue(
      2,
      "Invoices off by one cent",
      "A customer reported a one-cent difference between the invoice and their card charge. Amounts are floats in dollars.",
      { milestone: 1, labels: "bug, money", assignees: "chen" },
    ),
    [
      { at: "2026-11-22T19:10:30Z", author: "bob" },
      { at: "2026-11-24T21:10:30Z", ...done },
    ],
  ),
  ...item(
    "gh-cents",
    issue(
      4,
      "Store amounts as integer cents",
      "Change every money column and type to integer cents.",
      {
        milestone: 2,
        labels: "money",
        assignees: "chen",
      },
    ),
    [{ at: "2026-11-23T17:50:30Z" }, { at: "2026-11-24T21:11:30Z", ...done }],
  ),
  ...item(
    "gh-cents-pr",
    pull(
      5,
      "Switch money columns to integer cents",
      "Closes #4 and #2. Adds a Money type in cents and migrates the ledger columns.",
      [4, 2],
      { milestone: 2, labels: "money", assignees: "chen" },
    ),
    [{ at: "2026-11-24T20:30:30Z" }, { at: "2026-11-24T21:12:30Z", ...merged }],
  ),
  ...item(
    "gh-adr-cents",
    doc(
      "docs/adr/0001-integer-cents.md",
      "ADR 1: Store money as integer cents",
      "Status: accepted. Floats in dollars caused 37 one-cent errors on last year's invoices, so every amount is an integer number of cents.",
    ),
    [{ at: "2026-11-24T21:13:30Z" }],
  ),
  ...item(
    "gh-map",
    issue(
      6,
      "Map CSV line items to invoice rows",
      "Each CSV row becomes one invoice line with quantity and unit price.",
      { milestone: 2, labels: "csv", assignees: "bob" },
    ),
    [{ at: "2026-11-24T17:40:30Z" }, { at: "2026-11-26T18:10:30Z", author: "bob", ...done }],
  ),
  ...item(
    "gh-map-pr",
    pull(
      7,
      "CSV import for line items",
      "Closes #6. Reads the monthly CSV export into invoice lines.",
      [6],
      {
        milestone: 2,
        labels: "csv",
        assignees: "bob",
      },
    ),
    [{ at: "2026-11-26T18:11:30Z", author: "bob", ...merged }],
  ),
  ...item(
    "gh-bundles",
    issue(
      8,
      "Bundles split into one row per product",
      "A bundle is one CSV row but several products on the invoice.",
      { milestone: 2, labels: "csv", assignees: "bob" },
    ),
    [{ at: "2026-11-25T22:50:30Z", author: "bob" }],
  ),

  // Nov 27: finance asks for PDFs.
  ...item(
    "gh-finance-pdf",
    issue(
      9,
      "Finance needs a PDF attached to each invoice",
      "Finance's accounting system takes invoices only as PDF attachments. HTML email alone won't do.",
      { milestone: 2, labels: "finance", assignees: "ana" },
    ),
    [{ at: "2026-11-27T19:10:30Z" }, { at: "2026-12-04T16:50:30Z", ...done }],
  ),
  ...item(
    "gh-postgres-adr",
    doc(
      "docs/adr/0002-postgres-ledger.md",
      "ADR 2: Keep the billing ledger in Postgres",
      "Status: accepted. Invoices and payments change together in one transaction, and the team already runs Postgres.",
    ),
    [{ at: "2026-11-30T18:40:30Z", author: "bob" }],
  ),
  ...item(
    "gh-refunds",
    issue(
      24,
      "Credit notes for partial refunds",
      "A partial refund needs a credit note that finance can match to the invoice.",
      {
        labels: "payments",
      },
    ),
    [{ at: "2026-11-30T17:10:30Z" }],
  ),

  // Usage: the slow parser and the duplicates.
  ...item(
    "gh-parser",
    issue(16, "Parse a day of usage in under 10 minutes", "Today one day takes 41 minutes.", {
      milestone: 3,
      labels: "performance",
      assignees: "bob",
    }),
    [
      { at: "2026-11-24T20:20:30Z", author: "bob" },
      { at: "2026-12-01T23:50:30Z", author: "bob", ...done },
    ],
  ),
  ...item(
    "gh-parser-pr",
    pull(
      17,
      "Stream usage JSON instead of loading it whole",
      "Closes #16. One day now parses in 6 minutes.",
      [16],
      {
        milestone: 3,
        labels: "performance",
        assignees: "bob",
      },
    ),
    [{ at: "2026-12-01T23:51:30Z", author: "bob", ...merged }],
  ),
  ...item(
    "gh-dupes",
    issue(
      18,
      "Drop duplicate usage events by event id",
      "The pipeline delivers at least once, and 0.4% of one sample day were duplicates.",
      { milestone: 3, labels: "data", assignees: "bob" },
    ),
    [
      { at: "2026-11-26T21:40:30Z", author: "bob" },
      { at: "2026-12-04T21:10:30Z", author: "bob", status: "doing" },
    ],
  ),
  ...item(
    "gh-hourly",
    issue(
      19,
      "Import usage hourly in batches",
      "Invoices need only hourly totals, so a batch every hour is enough.",
      {
        milestone: 3,
        labels: "data",
      },
    ),
    [{ at: "2026-11-30T21:10:30Z", author: "bob" }],
  ),

  // Tax.
  ...item(
    "gh-vat-rounding",
    issue(
      20,
      "Round VAT per line item or on the invoice total?",
      "The legacy scripts round each line; finance's totals round once on the invoice. They differ by 1 or 2 cents.",
      { milestone: 2, labels: "tax, question", assignees: "chen" },
    ),
    [{ at: "2026-12-02T21:10:30Z", author: "bob" }],
  ),
  ...item(
    "gh-vat-table",
    issue(
      21,
      "Load EU VAT rates from TEDB",
      "Rates change a few times a year; read them from the EU's TEDB.",
      {
        milestone: 2,
        labels: "tax",
        assignees: "chen",
      },
    ),
    [{ at: "2026-12-01T17:40:30Z" }],
  ),

  // Dec 3 and 4: PDFs, then Stripe; the webhook timeouts.
  ...item(
    "gh-pdf-pr",
    pull(
      10,
      "Render invoice PDFs with headless Chromium",
      "Refs #9. Draws 3 of the 11 invoice templates so far.",
      [9],
      { milestone: 2, labels: "invoices", assignees: "ana" },
    ),
    [
      { at: "2026-12-03T23:55:30Z" },
      { at: "2026-12-04T16:45:30Z", status: "closed", state: "closed" },
    ],
  ),
  ...item(
    "gh-stripe",
    issue(
      11,
      "Use Stripe invoices instead of our own PDFs",
      "Stripe Invoicing groups line items and attaches a PDF, which covers what finance asked for in #9.",
      { milestone: 2, labels: "invoices", assignees: "ana", links: [9] },
    ),
    // Closed once the Dec 4 decision settles it.
    [{ at: "2026-12-04T16:40:30Z" }, { at: "2026-12-04T16:51:30Z", ...done }],
  ),
  ...item(
    "gh-stripe-adr",
    doc(
      "docs/adr/0003-stripe-invoices.md",
      "ADR 3: Use Stripe invoices, not our own PDFs",
      "Status: accepted. Supersedes rendering PDFs with headless Chromium, which needed about 4 more days.",
    ),
    [{ at: "2026-12-04T16:55:30Z" }],
  ),
  ...item(
    "gh-stripe-items",
    pull(
      12,
      "Create Stripe invoice items from usage",
      "Refs #11. Turns hourly usage totals into Stripe invoice items.",
      [11],
      { milestone: 2, labels: "invoices", assignees: "bob" },
    ),
    [{ at: "2026-12-04T21:05:30Z", author: "bob", status: "doing" }],
  ),
  ...item(
    "gh-timeouts",
    issue(
      13,
      "Webhook handler times out on invoice.paid",
      "212 of 10,480 invoice.paid deliveries timed out yesterday. The handler waits for the email to send.",
      { milestone: 2, labels: "bug, webhooks", assignees: "ana" },
    ),
    [{ at: "2026-12-04T18:45:30Z" }, { at: "2026-12-04T19:10:30Z", ...done }],
  ),
  ...item(
    "gh-queue-pr",
    pull(
      14,
      "Acknowledge webhooks at once and queue the work",
      "Closes #13. Returns 200 at once, and a worker sends the email from a queue.",
      [13],
      { milestone: 2, labels: "webhooks", assignees: "ana" },
    ),
    [{ at: "2026-12-04T19:09:30Z", ...merged }],
  ),
  ...item(
    "gh-alert",
    issue(
      15,
      "Alert when a webhook event fails 6 times",
      "Page the on-call person when one event fails 6 times in a row.",
      {
        milestone: 2,
        labels: "webhooks",
      },
    ),
    [{ at: "2026-12-04T19:11:30Z" }],
  ),
  ...item(
    "gh-queue-adr",
    doc(
      "docs/adr/0004-webhook-queue.md",
      "ADR 4: Acknowledge webhooks at once, then process them from a queue",
      "Status: accepted. Stripe retries slow handlers for up to 3 days, and waiting for email made 2% of handlers time out.",
    ),
    [{ at: "2026-12-04T19:12:30Z" }],
  ),

  // Notion: finance's launch checklist, a small task database.
  ...item(
    "notion-database",
    {
      system: "notion",
      externalId: NOTION_DATABASE,
      type: "page",
      url: NOTION_DATABASE_URL,
      title: "Billing launch tasks",
      excerpt: "What finance and support need before the first invoices go out.",
    },
    [{ at: "2026-11-27T19:20:30Z" }],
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
      { at: "2026-11-27T19:21:30Z", state: "In progress" },
      { at: "2026-12-03T18:10:30Z", ...done, state: "Done" },
    ],
  ),
  ...item(
    "notion-tell-finance",
    row(
      "b4e5f607-1829-43a4-9b5c-6d7e8f901234",
      "Tell finance about Stripe invoice PDFs",
      "Show finance a Stripe test invoice and confirm the attached PDF works for them.",
      { assignees: "Ana Ruiz" },
    ),
    [{ at: "2026-12-04T17:00:30Z", status: "doing", state: "In progress" }],
  ),
  ...item(
    "notion-email",
    row(
      "c5f60718-293a-44b5-8c6d-7e8f90123456",
      "Draft the customer email about new invoices",
      "Explain the new invoice email and where to download the PDF.",
      { assignees: "Chen Wei" },
    ),
    [{ at: "2026-12-04T17:01:30Z", state: "Not started" }],
  ),
  ...item(
    "notion-vat",
    row(
      "d6071829-3a4b-45c6-9d7e-8f9012345678",
      "Confirm VAT treatment for EU customers",
      "Finance confirms we round VAT once on the invoice total for every EU country.",
      { assignees: "Chen Wei", due: "2026-12-11" },
    ),
    [{ at: "2026-12-02T17:30:30Z", state: "Not started" }],
  ),
  ...item(
    "notion-sign-off",
    row(
      "e7182930-4b5c-46d7-8e8f-901234567890",
      "Sign off the December invoice run",
      "Finance reviews the first full run before invoices go to customers.",
      { assignees: "Ana Ruiz", due: "2026-12-18" },
    ),
    [{ at: "2026-12-04T17:02:30Z", state: "Not started" }],
  ),

  // Two tasks link to imported items (LLD-12). When each is done, Commons
  // proposes the matching update, and the two proposals wait for a person:
  // close GitHub issue #15, and set the Notion row's Status to Done.
  step(
    "2026-12-04T17:03:00Z",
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
    "2026-12-04T19:13:00Z",
    "ana",
    "TaskCreated",
    {
      title: "Alert when a webhook event fails 6 times",
      workItem: r("w-payments"),
      source: { kind: "other", ref: `github:${REPO}#15` },
    },
    { name: "t-alert" },
  ),
  step("2026-12-04T21:20:00Z", "ana", "TaskStatusChanged", {
    task: r("t-alert"),
    status: "done",
  }),
  step("2026-12-04T21:20:30Z", "ana", "UpdateProposed", {
    target: r("gh-alert"),
    system: "github",
    externalId: `${REPO}#15`,
    baseUpdatedAt: "2026-12-04T19:07:30Z",
    baseState: "open",
    change: [
      { op: "set-state", to: "closed" },
      {
        op: "comment",
        text: '"Alert when a webhook event fails 6 times" is done in Commons, set by Ana Ruiz.',
      },
    ],
    because: [r("t-alert")],
    reason: 'Task "Alert when a webhook event fails 6 times" is done',
  }),
  step("2026-12-04T21:30:00Z", "ana", "TaskStatusChanged", {
    task: r("t-tell-finance"),
    status: "done",
  }),
  step("2026-12-04T21:30:30Z", "ana", "UpdateProposed", {
    target: r("notion-tell-finance"),
    system: "notion",
    externalId: "b4e5f607-1829-43a4-9b5c-6d7e8f901234",
    baseUpdatedAt: "2026-12-04T16:56:30Z",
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
  step("2026-12-02T21:20:30Z", "chen", "FactAdded", {
    text: "Issue #20 is still open: the team hasn't chosen between rounding VAT per line and on the invoice total.",
    sources: [{ kind: "other", ref: `github:${REPO}#20` }],
    about: ["Tax", "VAT"],
    scope: "project",
  }),
  step(
    "2026-12-04T17:05:30Z",
    "ana",
    "FactAdded",
    {
      text: "Finance signs off the December invoice run by Dec 18, before invoices go to customers.",
      sources: [{ kind: "other", ref: "notion:e7182930-4b5c-46d7-8e8f-901234567890" }],
      about: ["Finance", "Invoices"],
      scope: "project",
    },
    { agent: "claude" },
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
