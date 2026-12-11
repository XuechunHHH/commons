// @vitest-environment happy-dom
// L1 component tests for context integrity (LLD-14): the Brief's "To check"
// card in both states, the flagged-decision view, its two actions, and an
// axe scan of each. One test runs the real service on the sample.

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CheckFlagView,
  DecisionCard,
  DecisionDetail,
  FactCard,
  Method,
  Params,
  Result,
} from "../../shared/protocol";
import { SAMPLE_ID } from "../../shared/sample";
import { renderWith, serviceClient } from "../../test/render";
import { checkSummary } from "../../worker/assistant/turn";
import { startTestService } from "../../worker/test-support";
import { EMPTY_SESSION, reduceSession } from "../agent/session";
import type { Client } from "../client";
import { SessionView } from "./Agent";
import { Brief } from "./Brief";
import { Check, causeDate, holdsLine, itemName, ToCheckCard } from "./Check";

const P = "p1";
const NOW = Date.UTC(2026, 11, 11, 18);
const id = (c: string) => c.repeat(64);
const ana = { id: "ana", name: "Ana Ruiz" };

const OLD: DecisionCard = {
  id: id("1"),
  choice: "Render invoice PDFs ourselves",
  reason: "Finance needs a PDF.",
  author: ana,
  agent: null,
  at: Date.UTC(2026, 11, 8, 18),
  current: false,
};
const STRIPE: DecisionCard = {
  id: id("2"),
  choice: "Use Stripe invoices, not our own PDFs",
  reason: "Stripe attaches a PDF.",
  author: ana,
  agent: "claude",
  at: Date.UTC(2026, 11, 9, 16, 35),
  current: true,
};
const FACT: FactCard = {
  id: id("3"),
  text: "Stripe Invoicing attaches a PDF.",
  author: ana,
  agent: "claude",
  at: Date.UTC(2026, 11, 9, 16, 20),
  estimate: false,
  sources: [{ kind: "url", ref: "https://docs.stripe.com/invoicing" }],
  about: [],
};
const ITEM = {
  id: id("4"),
  ref: "github:acme/billing#9",
  title: "Finance needs a PDF attached to each invoice",
  url: "https://github.com/acme/billing/issues/9",
};

function flagOf(decision: DecisionCard, kind: CheckFlagView["kind"] = "changed"): CheckFlagView {
  return {
    kind,
    decision,
    reason: "Rests on GitHub #9, which changed on Dec 10.",
    evidence:
      kind === "no-evidence"
        ? null
        : {
            id: ITEM.id,
            label: `GitHub #9: ${ITEM.title}`,
            used: "Finance needs a PDF attached to each invoice.",
            now: "Finance needs a PDF attached to each invoice, and the PDF must show the VAT number.",
            changedAt: Date.UTC(2026, 11, 10, 15),
            url: ITEM.url,
          },
  };
}

const DETAIL: DecisionDetail = {
  ...STRIPE,
  workItem: null,
  replaces: [OLD],
  replacedBy: [],
  basedOn: [FACT],
  chain: [
    { ...STRIPE, basedOn: [FACT], items: [ITEM] },
    { ...OLD, basedOn: [], items: [ITEM] },
  ],
  flags: [flagOf(STRIPE)],
};

type Call = { method: Method; params: unknown };

// A client that answers the flagged view's reads and records every call.
function fakeClient(detail: DecisionDetail = DETAIL): Client & { calls: Call[] } {
  const calls: Call[] = [];
  const answers: Partial<{ [M in Method]: Result<M> }> = {
    decision: detail,
    decisions: [STRIPE, OLD],
    facts: [FACT],
    recordDecision: { id: id("5") },
    reaffirmDecision: { id: id("6") },
  };
  return {
    calls,
    call: <M extends Method>(method: M, params: Params<M>) => {
      calls.push({ method, params });
      return Promise.resolve(answers[method] as Result<M>);
    },
    onNotice: () => () => undefined,
  };
}

async function noAxeViolations() {
  // happy-dom has no layout, so color contrast is left to the L3 axe scan in e2e/axe.spec.ts.
  const results = await axe.run(document.body, {
    rules: { "color-contrast": { enabled: false } },
  });
  expect(results.violations.map((violation) => violation.id)).toEqual([]);
}

afterEach(() => {
  window.location.hash = "";
});

describe("the To check card", () => {
  it("shows the count, one row per decision, its author, age, and tag", async () => {
    renderWith(
      fakeClient(),
      <main>
        <ToCheckCard
          project={P}
          toCheck={{ flags: [flagOf(STRIPE), flagOf(STRIPE, "agent-only")], decisions: 4 }}
        />
      </main>,
    );
    const card = screen.getByRole("region", { name: "To check: 1" });
    const rows = within(card).getAllByRole("listitem");
    expect(rows).toHaveLength(1);
    // The row names the decision, and dates the cause, not the decision's agent.
    const link = within(card).getByRole("link", { name: `"${STRIPE.choice}"` });
    expect(link.getAttribute("href")).toBe(`#/p/${P}/d/${STRIPE.id}/check`);
    expect(link.parentElement?.textContent).toBe(
      `"${STRIPE.choice}" rests on GitHub #9, which changed on Dec 10.`,
    );
    expect(within(card).getByText("Changed")).toBeTruthy();
    expect(within(card).getByText("Decided by Ana Ruiz's Claude · changed Dec 10")).toBeTruthy();
    await noAxeViolations();
  });

  it("shows at most three rows", () => {
    const flags = ["a", "b", "c", "d"].map((c) => flagOf({ ...STRIPE, id: id(c) }));
    renderWith(fakeClient(), <ToCheckCard project={P} toCheck={{ flags, decisions: 4 }} />);
    const card = screen.getByRole("region", { name: "To check: 4" });
    expect(within(card).getAllByRole("listitem")).toHaveLength(3);
    expect(within(card).getByText("1 more to check.")).toBeTruthy();
  });

  it("is one grey line when every decision holds", async () => {
    renderWith(
      fakeClient(),
      <main>
        <ToCheckCard project={P} toCheck={{ flags: [], decisions: 4 }} />
      </main>,
    );
    expect(screen.getByText("All 4 decisions hold. Checked just now.")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
    expect(holdsLine(1)).toBe("The one decision holds. Checked just now.");
    await noAxeViolations();
  });

  it("is not there when the project has no decisions", () => {
    const { container } = renderWith(
      fakeClient(),
      <ToCheckCard project={P} toCheck={{ flags: [], decisions: 0 }} />,
    );
    expect(container.textContent).toBe("");
  });
});

describe("the flagged-decision view", () => {
  it("names an imported item the way people say it", () => {
    expect(itemName("github:acme/billing#9")).toBe("GitHub #9");
    expect(itemName("notion:b4e5f607-1829")).toBe("Notion");
    expect(causeDate(flagOf(STRIPE))).toBe("changed Dec 10");
    expect(causeDate(flagOf(STRIPE, "no-evidence"))).toBe("decided Dec 9");
  });

  it("marks only the weak hop, and sets what the decision used against the source now", async () => {
    renderWith(
      fakeClient(),
      <main>
        <Check project={P} id={STRIPE.id} />
      </main>,
    );
    expect(
      await screen.findByRole("heading", { name: "Use Stripe invoices, not our own PDFs" }),
    ).toBeTruthy();
    expect(screen.getByText("Decided by Ana Ruiz's Claude on Dec 9.")).toBeTruthy();
    const chain = screen.getByRole("list", { name: "Why chain" });
    // GitHub #9 is in both hops, but only the current decision's is weak.
    expect(within(chain).getAllByText(ITEM.title)).toHaveLength(2);
    expect(within(chain).getAllByText("Changed")).toHaveLength(1);
    const weak = within(chain).getByText("Changed").closest("li");
    expect(weak?.textContent).toContain(ITEM.title);
    expect(within(chain).getByText(FACT.text).closest("li")?.textContent).not.toContain("Changed");
    const card = screen.getByRole("region", { name: /Rests on GitHub #9/ });
    expect(within(card).getByRole("heading", { name: "What the decision used" })).toBeTruthy();
    expect(within(card).getByRole("heading", { name: "The source now" })).toBeTruthy();
    expect(within(card).getByText(/must show the VAT number/)).toBeTruthy();
    expect(within(card).getByText(/Changed Dec 10/)).toBeTruthy();
    expect(within(card).getByRole("link", { name: "Open the source" }).getAttribute("href")).toBe(
      ITEM.url,
    );
    await noAxeViolations();
  });

  it("marks the decision itself when the flag names no evidence", async () => {
    renderWith(
      fakeClient({ ...DETAIL, flags: [flagOf(STRIPE, "no-evidence")] }),
      <Check project={P} id={STRIPE.id} />,
    );
    const chain = await screen.findByRole("list", { name: "Why chain" });
    const weak = within(chain).getByText("No evidence").closest("li");
    expect(weak?.textContent).toContain(STRIPE.choice);
    expect(screen.queryByRole("heading", { name: "What the decision used" })).toBeNull();
  });

  it("Make a new decision opens the decide flow with supersedes and the evidence, then goes to the Brief", async () => {
    const client = fakeClient();
    renderWith(client, <Check project={P} id={STRIPE.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Make a new decision" }));
    expect((screen.getByLabelText("Replaces") as HTMLSelectElement).value).toBe(STRIPE.id);
    expect((screen.getByLabelText("Based on") as HTMLSelectElement).value).toBe(ITEM.id);
    expect(document.activeElement).toBe(screen.getByLabelText("Decision"));
    await userEvent.type(
      screen.getByLabelText("Decision"),
      "Use Stripe invoices with the VAT number",
    );
    await userEvent.type(screen.getByLabelText("Reason"), "Finance now needs the VAT number.");
    await userEvent.click(screen.getByRole("button", { name: "Record decision" }));
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${P}`));
    expect(client.calls.find((call) => call.method === "recordDecision")?.params).toEqual({
      project: P,
      choice: "Use Stripe invoices with the VAT number",
      reason: "Finance now needs the VAT number.",
      supersedes: [STRIPE.id],
      basedOn: [ITEM.id],
      workItem: null,
    });
  });

  it("Still holds asks for a one-line reason and writes it", async () => {
    const client = fakeClient();
    renderWith(client, <Check project={P} id={STRIPE.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Still holds" }));
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await userEvent.type(
      screen.getByLabelText("Why it still holds"),
      "Stripe's PDF shows the VAT number.",
    );
    await userEvent.click(save);
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${P}`));
    expect(client.calls.find((call) => call.method === "reaffirmDecision")?.params).toEqual({
      project: P,
      decision: STRIPE.id,
      reason: "Stripe's PDF shows the VAT number.",
    });
  });

  it("Cancel goes back to the two actions", async () => {
    renderWith(fakeClient(), <Check project={P} id={STRIPE.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Still holds" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Make a new decision" })).toBeTruthy();
  });

  it("says so when the decision holds", async () => {
    renderWith(fakeClient({ ...DETAIL, flags: [] }), <Check project={P} id={STRIPE.id} />);
    expect(await screen.findByText("This decision holds")).toBeTruthy();
  });
});

describe("the live view", () => {
  it("shows a check call as a quiet card that links to the flagged view", () => {
    const check = checkSummary({
      flags: [{ decision: { id: STRIPE.id } }, { decision: { id: STRIPE.id } }],
      decisions: 4,
      ms: 1,
    });
    expect(check).toEqual({ decisions: 4, flagged: 1, decision: STRIPE.id });
    expect(checkSummary({ text: "not a check" })).toBeUndefined();
    const state = reduceSession(EMPTY_SESSION, {
      kind: "tool_call",
      call: {
        id: "c1",
        title: "Check what still holds",
        kind: "read",
        status: "completed",
        locations: [],
        content: [],
        ...(check === undefined ? {} : { check }),
      },
    });
    renderWith(
      fakeClient(),
      <SessionView
        state={state}
        running={false}
        live
        onAnswer={() => undefined}
        onStop={() => undefined}
        project={P}
      />,
    );
    expect(screen.getByText("Checked 4 decisions. 1 to check.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "See why" }).getAttribute("href")).toBe(
      `#/p/${P}/d/${STRIPE.id}/check`,
    );
  });
});

describe("the sample", () => {
  it("has one decision to check, and a new decision clears it", async () => {
    const { service } = await startTestService();
    const client = serviceClient(service);
    renderWith(client, <Brief project={SAMPLE_ID} />);
    const card = await screen.findByRole("region", { name: "To check: 1" });
    const link = within(card).getByRole("link");
    const stripe = (await service.handle("decisions", { project: SAMPLE_ID })).find((d) =>
      d.choice.startsWith("Use Stripe"),
    );
    expect(link.getAttribute("href")).toBe(`#/p/${SAMPLE_ID}/d/${stripe?.id}/check`);
    const { flags } = await service.handle("check", { project: SAMPLE_ID });
    const evidence = flags[0]?.evidence?.id;
    await service.handle("recordDecision", {
      project: SAMPLE_ID,
      choice: "Use Stripe invoices that show the VAT number",
      reason: "Finance now needs the VAT number on each PDF.",
      supersedes: [stripe?.id ?? ""],
      basedOn: evidence === undefined ? [] : [evidence],
      workItem: null,
    });
    const after = await service.handle("brief", { project: SAMPLE_ID, now: NOW });
    expect(after.toCheck.flags).toEqual([]);
  });

  it("Still holds writes DecisionReaffirmed, which clears the flag, and needs a reason", async () => {
    const { service } = await startTestService();
    const { flags } = await service.handle("check", { project: SAMPLE_ID });
    const decision = flags[0]?.decision.id ?? "";
    await expect(
      service.handle("reaffirmDecision", { project: SAMPLE_ID, decision, reason: "  " }),
    ).rejects.toThrow();
    await service.handle("reaffirmDecision", {
      project: SAMPLE_ID,
      decision,
      reason: "Stripe's PDF already shows the VAT number.",
    });
    expect((await service.handle("check", { project: SAMPLE_ID })).flags).toEqual([]);
    const detail = await service.handle("decision", { project: SAMPLE_ID, id: decision });
    expect(detail.flags).toEqual([]);
  });
});
