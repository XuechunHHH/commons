import { InMemorySecretStore } from "@commons/core";
import { describe, expect, it } from "vitest";
import { NO_EMBEDDER } from "./embedder";
import { SAMPLE_ID } from "./sample";
import { startTestService } from "./test-support";

const NOW = Date.UTC(2026, 11, 4, 22, 0);

describe("the sample project", () => {
  it("is created on first start with every committed event", async () => {
    const { service } = await startTestService();
    const header = await service.handle("header", { project: SAMPLE_ID });
    expect(header.name).toBe("Billing rewrite");
    expect(header.eventCount).toBe(75);
    expect(header.members.map((m) => m.name)).toEqual(["Ana Ruiz", "Bob Okafor", "Chen Wei"]);
  });

  it("answers why we switched to Stripe with the decision chain and sources", async () => {
    const { service } = await startTestService();
    const answer = await service.handle("ask", {
      project: SAMPLE_ID,
      question: "Why did we switch to Stripe invoices?",
    });
    expect(answer.mode).toBe("vector");
    expect(answer.chain.map((step) => step.choice)).toEqual([
      "Use Stripe invoices, not our own PDFs",
      "Render invoice PDFs ourselves with headless Chromium",
      "Email invoices as HTML, with no PDF",
    ]);
    const stripe = answer.chain[0];
    expect(stripe?.author.name).toBe("Ana Ruiz");
    expect(stripe?.basedOn.some((fact) => fact.estimate)).toBe(true);
    expect(stripe?.basedOn.flatMap((fact) => fact.sources.map((s) => s.ref))).toContain(
      "https://docs.stripe.com/invoicing",
    );
  });

  it("falls back to keywords without the model, and says so", async () => {
    const { service } = await startTestService({ embedder: NO_EMBEDDER });
    const answer = await service.handle("ask", {
      project: SAMPLE_ID,
      question: "Why did we switch to Stripe invoices?",
    });
    expect(answer.mode).toBe("keyword");
    expect(answer.modeNote).not.toBeNull();
    expect(answer.chain[0]?.choice).toBe("Use Stripe invoices, not our own PDFs");
  });

  it("shows the project before the switch on Dec 3", async () => {
    const { service } = await startTestService();
    const at = await service.handle("timelineAt", {
      project: SAMPLE_ID,
      at: Date.UTC(2026, 11, 3, 23, 0),
    });
    const current = at.decisions.filter((d) => d.current).map((d) => d.choice);
    expect(current).toContain("Render invoice PDFs ourselves with headless Chromium");
    expect(current).not.toContain("Use Stripe invoices, not our own PDFs");
    const diff = await service.handle("diff", {
      project: SAMPLE_ID,
      from: Date.UTC(2026, 11, 3, 23, 0),
      to: Date.UTC(2026, 11, 4, 23, 0),
    });
    expect(diff.changes.some((c) => c.kind === "decision")).toBe(true);
  });

  it("briefs the latest changes and the open disagreement", async () => {
    const { service } = await startTestService();
    const brief = await service.handle("brief", { project: SAMPLE_ID, now: NOW });
    expect(brief.firstVisit).toBe(true);
    const decision = brief.changes.find((c) => c.kind === "decision" && c.replaces.length > 0);
    expect(decision?.kind === "decision" && decision.replaces[0]?.choice).toBe(
      "Render invoice PDFs ourselves with headless Chromium",
    );
    expect(brief.disagreements.some((d) => d.kind === "contradiction")).toBe(true);
    expect(brief.liveClaims).toHaveLength(1);
  });

  it("finds open tasks left in a closed work item on the all-projects page", async () => {
    const { service } = await startTestService();
    const overview = await service.handle("overview", { now: NOW });
    expect(overview.leftBehind.map((item) => item.task.title)).toEqual(["Delete the old cron job"]);
    expect(overview.blocked.map((item) => item.task.title).sort()).toEqual([
      "Refund flow",
      "Rounding rule for VAT",
    ]);
    expect(overview.agents.map((a) => a.agent).sort()).toEqual(["claude", "codex"]);
  });
});

describe("a new project", () => {
  it("records a decision that replaces another, and keeps both", async () => {
    const { service } = await startTestService();
    const { id: project } = await service.handle("createProject", {
      name: "Launch site",
      goal: "Ship the site",
    });
    const { id: first } = await service.handle("recordDecision", {
      project,
      choice: "Host on our own server",
      reason: "We know it well.",
      supersedes: [],
      basedOn: [],
      workItem: null,
    });
    const { id: second } = await service.handle("recordDecision", {
      project,
      choice: "Host as a static site",
      reason: "No server code runs, so a static host is enough.",
      supersedes: [first],
      basedOn: [],
      workItem: null,
    });
    const detail = await service.handle("decision", { project, id: first });
    expect(detail.current).toBe(false);
    expect(detail.replacedBy.map((d) => d.id)).toEqual([second]);
    const chain = await service.handle("decision", { project, id: second });
    expect(chain.chain.map((d) => d.id)).toEqual([second, first]);
  });

  it("survives a restart on the same stores", async () => {
    const secrets = new InMemorySecretStore();
    const first = await startTestService({ secrets });
    const { id } = await first.service.handle("createProject", { name: "Keep me", goal: "" });
    const again = await startTestService({
      secrets,
      stores: first.stores,
      registry: first.registry,
    });
    expect(again.service.me.id).toBe(first.service.me.id);
    const header = await again.service.handle("header", { project: id });
    expect(header.name).toBe("Keep me");
    expect(header.eventCount).toBe(1);
  });

  it("exports and imports into another device with the same events", async () => {
    const { service } = await startTestService();
    const file = await service.handle("exportProject", { project: SAMPLE_ID });
    const other = await startTestService({ now: NOW });
    const result = await other.service.handle("importProject", { bytes: file.bytes });
    expect(result.id).toBe(SAMPLE_ID);
    const header = await other.service.handle("header", { project: SAMPLE_ID });
    expect(header.eventCount).toBe(file.eventCount);
  });

  it("refuses a file that isn't a project file", async () => {
    const { service } = await startTestService();
    await expect(
      service.handle("importProject", { bytes: new TextEncoder().encode("{}") }),
    ).rejects.toThrow("another version");
  });

  it("keeps the assistant key out of every answer", async () => {
    const { service } = await startTestService();
    const saved = await service.handle("saveAssistant", { provider: "anthropic", key: "sk-test" });
    expect(saved).toEqual({ provider: "anthropic", hasKey: true });
    expect(JSON.stringify(saved)).not.toContain("sk-test");
    const cleared = await service.handle("clearAssistant", {});
    expect(cleared.hasKey).toBe(false);
  });

  it("reports invites and sync as unavailable, not as working", async () => {
    const { service } = await startTestService();
    const invite = await service.handle("invite", { project: SAMPLE_ID });
    expect(invite.available).toBe(false);
    const sync = await service.handle("setSyncPaused", { paused: true });
    expect(sync.state).toBe("unavailable");
  });
});
