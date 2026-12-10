import { formatHlc, GraphStoreError, InMemorySecretStore, parseEvent } from "@commons/core";
import { describe, expect, it, vi } from "vitest";
import { SAMPLE_EDITION, SAMPLE_ID } from "../shared/sample";
import { SEMANTIC_LOADING_NOTE, SEMANTIC_TIMEOUT_NOTE, SEMANTIC_WAIT_MS } from "./ask";
import { type Embedder, NO_EMBEDDER } from "./embedder";
import { MAX_OPEN_STORES } from "./limits";
import { WriteError } from "./project";
import { plainProjectFile } from "./projectFile";
import type { RegistryData } from "./registry";
import { emptyRegistry, memoryRegistry, RegistryCorruptError } from "./registry";
import { DEFAULT_TEMPLATE, writeFailure } from "./service";
import { startTestService, UNREACHABLE_RELAY, wordEmbedder } from "./test-support";

const NOW = Date.UTC(2026, 11, 10, 22, 0);
/** Dec 8, 2026, noon in California, while Claude holds its claim on the PDF work. */
const DEC_8 = Date.UTC(2026, 11, 8, 20, 0);

describe("the sample project", () => {
  it("is created on first start with every committed event", async () => {
    const { service } = await startTestService();
    const header = await service.handle("header", { project: SAMPLE_ID });
    expect(header.name).toBe("Billing rewrite");
    expect(header.eventCount).toBe(55);
    expect(header.members.map((m) => m.name)).toEqual(["Ana Ruiz", "Bob Okafor", "Chen Wei"]);
  });

  it("answers why we switched to Stripe with the decision chain and sources", async () => {
    const { service } = await startTestService();
    const answer = await service.handle("ask", {
      project: SAMPLE_ID,
      question: "Why did we switch to Stripe invoices?",
      wait: true,
    });
    expect(answer.mode).toBe("vector");
    expect(answer.semanticPending).toBe(false);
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
    ); // The embedded source items are searched by meaning too (LLD-10).
    expect(answer.items.map((item) => item.title)).toContain(
      "Use Stripe invoices instead of our own PDFs",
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
    // The model is known to be missing, so the page has nothing to wait for.
    expect(answer.semanticPending).toBe(false);
    // Imported items are searched too (LLD-10).
    expect(answer.items).toContainEqual(
      expect.objectContaining({
        system: "GitHub",
        type: "issue",
        title: "Use Stripe invoices instead of our own PDFs",
      }),
    );
  });

  it("answers by keywords at once while the model loads, then by meaning", async () => {
    let release = () => {};
    const loaded = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: Embedder = {
      ready: async () => {
        await loaded;
        return wordEmbedder.ready();
      },
      embed: async (text) => {
        await loaded;
        return wordEmbedder.embed(text);
      },
    };
    const { service } = await startTestService({ embedder: slow });
    const question = { project: SAMPLE_ID, question: "Why did we switch to Stripe invoices?" };
    const exact = await service.handle("ask", question);
    expect(exact.mode).toBe("keyword");
    expect(exact.semanticPending).toBe(true);
    expect(exact.modeNote).toBe(SEMANTIC_LOADING_NOTE);
    expect(exact.chain.map((step) => step.choice)).toEqual([
      "Use Stripe invoices, not our own PDFs",
      "Render invoice PDFs ourselves with headless Chromium",
      "Email invoices as HTML, with no PDF",
    ]);
    const semantic = service.handle("ask", { ...question, wait: true });
    release();
    const answer = await semantic;
    expect(answer.mode).toBe("vector");
    expect(answer.semanticPending).toBe(false);
    expect(answer.chain[0]?.choice).toBe("Use Stripe invoices, not our own PDFs");
  });

  it("keeps the exact-match answer, with a note, when the model takes too long", async () => {
    const never: Embedder = {
      ready: () => new Promise(() => {}),
      embed: () => new Promise(() => {}),
    };
    const { service } = await startTestService({ embedder: never });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const waiting = service.handle("ask", {
        project: SAMPLE_ID,
        question: "Why did we switch to Stripe invoices?",
        wait: true,
      });
      await vi.advanceTimersByTimeAsync(SEMANTIC_WAIT_MS);
      const answer = await waiting;
      expect(answer.mode).toBe("keyword");
      expect(answer.semanticPending).toBe(false);
      expect(answer.modeNote).toBe(SEMANTIC_TIMEOUT_NOTE);
      expect(answer.chain[0]?.choice).toBe("Use Stripe invoices, not our own PDFs");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the project before the switch on Dec 8", async () => {
    const { service } = await startTestService();
    const at = await service.handle("timelineAt", {
      project: SAMPLE_ID,
      at: Date.UTC(2026, 11, 8, 23, 0),
    });
    const current = at.decisions.filter((d) => d.current).map((d) => d.choice);
    expect(current).toContain("Render invoice PDFs ourselves with headless Chromium");
    expect(current).not.toContain("Use Stripe invoices, not our own PDFs");
    const diff = await service.handle("diff", {
      project: SAMPLE_ID,
      from: Date.UTC(2026, 11, 8, 23, 0),
      to: Date.UTC(2026, 11, 9, 23, 0),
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
    // Claude's claim on the PDF work ended on Dec 9.
    expect(brief.liveClaims).toHaveLength(0);
  });

  it("lists what's blocked and each member's agent on the all-projects page", async () => {
    const { service } = await startTestService();
    const overview = await service.handle("overview", { now: NOW });
    expect(overview.leftBehind).toEqual([]);
    expect(overview.blocked.map((item) => item.task.title).sort()).toEqual([
      "Refund flow",
      "Settle VAT rounding",
    ]);
    // Ana runs two agents on the project, and Bob and Chen one each.
    expect(overview.agents.map((a) => `${a.member.name}'s ${a.agent}`)).toEqual([
      "Ana Ruiz's claude",
      "Ana Ruiz's codex",
      "Bob Okafor's codex",
      "Chen Wei's kiro",
    ]);
  });
});

describe("an older edition of the sample", () => {
  it("is replaced with the current story on the next start", async () => {
    const secrets = new InMemorySecretStore();
    const first = await startTestService({ secrets });
    const tasks = await first.service.handle("tasks", { project: SAMPLE_ID, now: NOW });
    await first.service.handle("setTaskStatus", {
      project: SAMPLE_ID,
      task: tasks[0]?.id as string,
      status: "blocked",
      note: null,
    });
    expect((await first.service.handle("header", { project: SAMPLE_ID })).eventCount).toBe(56);
    first.service.stop();
    // A registry from before editions holds edition 1.
    const saved = (await first.registry.load()) as RegistryData;
    const { sampleEdition, ...older } = saved;
    expect(sampleEdition).toBe(SAMPLE_EDITION);
    await first.registry.save(older);
    const again = await startTestService({
      secrets,
      stores: first.stores,
      registry: first.registry,
    });
    const header = await again.service.handle("header", { project: SAMPLE_ID });
    expect(header.eventCount).toBe(55);
    expect((await again.registry.load())?.sampleEdition).toBe(SAMPLE_EDITION);
    // The current edition stays as it is.
    again.service.stop();
    const third = await startTestService({
      secrets,
      stores: first.stores,
      registry: first.registry,
    });
    expect((await third.service.handle("header", { project: SAMPLE_ID })).eventCount).toBe(55);
  });

  it("stays deleted when the person deleted it", async () => {
    const registry = memoryRegistry({ ...emptyRegistry(), sampleCreated: true });
    const { service } = await startTestService({ registry });
    expect((await service.handle("overview", { now: NOW })).projects).toEqual([]);
    expect((await registry.load())?.sampleEdition).toBe(SAMPLE_EDITION);
  });
});

describe("a new project", () => {
  it("records a decision that replaces another, and keeps both", async () => {
    const { service } = await startTestService();
    const { id: project } = await service.handle("createProject", {
      name: "Launch site",
      goal: "Ship the site",
      template: "",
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
    const { id } = await first.service.handle("createProject", {
      name: "Keep me",
      goal: "",
      template: "",
    });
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
    const other = await startTestService({
      now: NOW,
      registry: memoryRegistry({ ...emptyRegistry(), sampleCreated: true }),
    });
    const result = await other.service.handle("importProject", { bytes: file.bytes });
    expect(result.id).toBe(SAMPLE_ID);
    const header = await other.service.handle("header", { project: SAMPLE_ID });
    expect(header.eventCount).toBe(file.eventCount);
  });

  it("never merges a file into a project that is already on this device", async () => {
    const { service } = await startTestService();
    const file = await service.handle("exportProject", { project: SAMPLE_ID });
    await expect(service.handle("importProject", { bytes: file.bytes })).rejects.toThrow(
      "already in this browser",
    );
  });

  it("refuses a file with events in this device's name, and marks imports as unsigned", async () => {
    const { service } = await startTestService();
    // A plain file, as an older device exports a local project, that speaks as this device.
    const me = service.me.id;
    const file = plainProjectFile.encode({
      project: { id: "local-project", name: "Mine", goal: null, creator: me },
      events: [
        parseEvent({
          v: 1,
          kind: "MemberAdded",
          project: "local-project",
          author: me,
          hlc: formatHlc({ ms: NOW, counter: 0, member: me }),
          body: { member: me, name: "Me" },
        }),
      ],
    });
    await expect(service.handle("importProject", { bytes: file })).rejects.toThrow("in your name");
    const sample = await service.handle("exportProject", { project: SAMPLE_ID });
    // A device that never created the sample.
    const fresh = await startTestService({
      registry: memoryRegistry({ ...emptyRegistry(), sampleCreated: true }),
    });
    await fresh.service.handle("importProject", { bytes: sample.bytes });
    expect((await fresh.service.handle("header", { project: SAMPLE_ID })).imported).toBe(true);
  });

  it("stores a long fact even when the model fails on it", async () => {
    const failing = {
      ready: async () => ({ available: true, note: null }),
      embed: async (text: string) => {
        if (text.length > 500) {
          throw new Error("failed to call OrtRun()");
        }
        return wordEmbedder.embed(text);
      },
    };
    const { service } = await startTestService({ embedder: failing });
    const remember = (text: string) =>
      service.handle("remember", {
        project: SAMPLE_ID,
        text,
        source: { kind: "other", ref: "test" },
        about: [],
        task: null,
        estimate: false,
      });
    await expect(remember("word ".repeat(1500))).resolves.toHaveProperty("id");
    await expect(remember("A short fact after it.")).resolves.toHaveProperty("id");
    const answer = await service.handle("ask", {
      project: SAMPLE_ID,
      question: "short fact",
      wait: true,
    });
    expect(answer.mode).toBe("vector");
  });

  it("refuses a file that isn't a project file", async () => {
    const { service } = await startTestService();
    await expect(
      service.handle("importProject", { bytes: new TextEncoder().encode("{}") }),
    ).rejects.toThrow("another version");
  });

  it("keeps the assistant key out of every answer", async () => {
    const { service } = await startTestService();
    const saved = await service.handle("saveAssistant", {
      provider: "anthropic",
      key: "sk-test",
      model: null,
    });
    expect(saved).toEqual({ provider: "anthropic", hasKey: true, model: null });
    expect(JSON.stringify(saved)).not.toContain("sk-test");
    const cleared = await service.handle("clearAssistant", {});
    expect(cleared.hasKey).toBe(false);
  });

  it("says the sample can't be shared, since it lives only on this device", async () => {
    const { service } = await startTestService();
    const header = await service.handle("header", { project: SAMPLE_ID });
    expect(header).toMatchObject({ sync: null, canInvite: false });
    await expect(
      service.handle("invite", { project: SAMPLE_ID, site: "http://127.0.0.1" }),
    ).rejects.toThrow("lives on this device");
    const settings = await service.handle("setSyncPaused", { paused: true });
    expect(settings).toMatchObject({ paused: true, relayUrl: UNREACHABLE_RELAY });
  });

  it("takes only relays the worker's policy allows: the build's own, or one on 127.0.0.1", async () => {
    const { service } = await startTestService();
    for (const url of [
      "http://evil.example",
      "ws://evil.example",
      "wss://relay.example",
      "ws://localhost:8791",
      "ws://user:pw@127.0.0.1:8791",
      "ws://127.0.0.1:8791/#x",
      "ws://127.0.0.1:8791#",
    ]) {
      await expect(service.handle("setRelayUrl", { url })).rejects.toThrow(
        "can connect only to its own relay",
      );
    }
    // Stored as the URL parser writes it.
    expect((await service.handle("setRelayUrl", { url: "ws://127.0.0.1:8791" })).relayUrl).toBe(
      "ws://127.0.0.1:8791",
    );
    expect((await service.handle("setRelayUrl", { url: UNREACHABLE_RELAY })).relayUrl).toBe(
      UNREACHABLE_RELAY,
    );
    expect((await service.handle("setRelayUrl", { url: "" })).relayUrl).toBe(UNREACHABLE_RELAY);
  });

  it("stops sync, and never switches relays, when the saved relay is one the policy blocks", async () => {
    const first = await startTestService();
    const { id: project } = await first.service.handle("createProject", {
      name: "Self-hosted",
      goal: "",
      template: "",
    });
    first.service.stop();
    const saved = await first.registry.load();
    await first.registry.save({ ...(saved as RegistryData), relayUrl: "wss://relay.example" });
    const { service } = await startTestService({
      stores: first.stores,
      registry: first.registry,
      secrets: first.deps.secrets as InMemorySecretStore,
      syncPlaces: first.syncPlaces,
    });
    // Settings still shows the saved relay, and nothing connects anywhere else.
    expect((await service.handle("hello", {})).sync.relayUrl).toBe("wss://relay.example");
    const header = await service.handle("header", { project });
    expect(header.sync?.state).toBe("relay-blocked");
    await expect(
      service.handle("recordDecision", {
        project,
        choice: "Kept local",
        reason: "The relay is blocked.",
        supersedes: [],
        basedOn: [],
        workItem: null,
      }),
    ).rejects.toThrow("Choose a relay in Settings");
    await expect(service.handle("invite", { project, site: "http://127.0.0.1" })).rejects.toThrow(
      "Choose a relay in Settings",
    );
    service.stop();
  });
});

/** Dec 18, 2026: more than a week after the sample's last decision. */
const DEC_18 = Date.UTC(2026, 11, 18, 18, 0);

describe("time, without any write in between", () => {
  it("ends a claim once its time passes, and shows recent decisions after a quiet week", async () => {
    const { service } = await startTestService();
    const before = await service.handle("brief", { project: SAMPLE_ID, now: DEC_8 });
    expect(before.liveClaims).toHaveLength(1);
    const after = await service.handle("brief", { project: SAMPLE_ID, now: DEC_18 });
    expect(after.liveClaims).toHaveLength(0);
    const tasks = await service.handle("tasks", { project: SAMPLE_ID, now: DEC_18 });
    expect(tasks.flatMap((task) => task.claims).every((claim) => !claim.live)).toBe(true);
    const overview = await service.handle("overview", { now: DEC_18 });
    expect(overview.decisionsWindow).toBe("recent");
    expect(overview.decisionsThisWeek[0]?.decision.choice).toBe(
      "Use Stripe invoices, not our own PDFs",
    );
  });

  it("counts an event at the diff's start as already there, and one at its end as a change", async () => {
    const { service } = await startTestService();
    const decisions = await service.handle("decisions", { project: SAMPLE_ID });
    const stripe = decisions.find((d) => d.choice.startsWith("Use Stripe"));
    const at = stripe?.at ?? 0;
    const lines = async (from: number, to: number) =>
      (await service.handle("diff", { project: SAMPLE_ID, from, to })).changes.filter(
        (c) => c.kind === "decision" && c.decision.id === stripe?.id,
      );
    expect(await lines(at, at + 1)).toHaveLength(0);
    expect(await lines(at - 1, at)).toHaveLength(1);
  });
});

describe("memory", () => {
  it("keeps at most MAX_OPEN_STORES project stores open between requests", async () => {
    const { service, closed } = await startTestService();
    const ids: string[] = [];
    for (let i = 0; i < MAX_OPEN_STORES + 2; i++) {
      ids.push(
        (await service.handle("createProject", { name: `P${i}`, goal: "", template: "" })).id,
      );
    }
    expect(service.openStores).toBeLessThanOrEqual(MAX_OPEN_STORES);
    expect(closed.length).toBeGreaterThan(0);
    // A closed project opens again with its data.
    const header = await service.handle("header", { project: ids[0] ?? "" });
    expect(header.name).toBe("P0");
  });

  it("frees the store each past hour is built in", async () => {
    const { service, memory } = await startTestService();
    await service.handle("timelineAt", { project: SAMPLE_ID, at: Date.UTC(2026, 11, 3, 23) });
    await service.handle("timelineAt", { project: SAMPLE_ID, at: Date.UTC(2026, 11, 2, 23) });
    expect(memory).toEqual({ opened: 2, freed: 2 });
  });
});

describe("templates", () => {
  it("lists the default first, and asks a new work item for its template's sections", async () => {
    const { service } = await startTestService();
    const templates = await service.handle("templates", {});
    expect(templates[0]?.id).toBe(DEFAULT_TEMPLATE);
    const feature = templates.find((t) => t.sections.includes("Requirements"));
    const { id: project } = await service.handle("createProject", {
      name: "Feature",
      goal: "",
      template: feature?.id ?? "",
    });
    expect((await service.handle("header", { project })).template?.sections).toEqual(
      feature?.sections,
    );
    await service.handle("openWorkItem", {
      project,
      title: "Login",
      goal: "",
      sections: [{ heading: "Requirements", text: "Passkeys first." }],
    });
    const [item] = await service.handle("workItems", { project, now: NOW });
    expect(item?.sections).toEqual([{ heading: "Requirements", text: "Passkeys first." }]);
    await expect(
      service.handle("openWorkItem", {
        project,
        title: "Bad",
        goal: "",
        sections: [{ heading: "Not a section", text: "x" }],
      }),
    ).rejects.toThrow("isn't in this project's template");
    await expect(
      service.handle("createProject", { name: "X", goal: "", template: "no-such" }),
    ).rejects.toThrow("Pick one of the templates");
  });
});

describe("the project list", () => {
  it("is rebuilt from the stores when the list file is unreadable", async () => {
    const first = await startTestService();
    const { id } = await first.service.handle("createProject", {
      name: "Kept",
      goal: "A goal",
      template: "",
    });
    let saved: unknown;
    const broken = {
      load: async () => {
        throw new RegistryCorruptError("not JSON");
      },
      save: async (data: unknown) => {
        saved = data;
      },
      setAside: async () => undefined,
    };
    const again = await startTestService({ stores: first.stores, registry: broken });
    const header = await again.service.handle("header", { project: id });
    expect(header).toMatchObject({ name: "Kept", goal: "A goal" });
    expect((await again.service.handle("header", { project: SAMPLE_ID })).sample).toBe(true);
    expect(saved).toBeDefined();
  });

  it("fails to start, rather than start empty, when the list can't be read", async () => {
    const failing = {
      load: async () => {
        throw new Error("disk error");
      },
      save: async () => undefined,
    };
    await expect(startTestService({ registry: failing })).rejects.toThrow("disk error");
  });

  it("leaves no project behind when its store fails to open", async () => {
    const { service, deps } = await startTestService();
    const open = deps.openStore;
    deps.openStore = async () => {
      throw new Error("storage locked");
    };
    await expect(
      service.handle("createProject", { name: "Orphan", goal: "", template: "" }),
    ).rejects.toThrow();
    deps.openStore = open;
    const overview = await service.handle("overview", { now: NOW });
    expect(overview.projects.map((p) => p.name)).not.toContain("Orphan");
  });

  it("opens a project whose sync can't start to read, and refuses its writes", async () => {
    const first = await startTestService();
    const { id: project } = await first.service.handle("createProject", {
      name: "Locked",
      goal: "",
      template: "",
    });
    first.service.stop();
    const real = first.deps.secrets;
    // The project's keys can't be read now, so its sync can't open.
    const failing = {
      get: (name: string) =>
        name.startsWith("epoch-key/") ? Promise.reject(new Error("locked")) : real.get(name),
      put: (name: string, value: Uint8Array) => real.put(name, value),
      delete: (name: string) => real.delete(name),
    } as unknown as InMemorySecretStore;
    const { service } = await startTestService({
      stores: first.stores,
      registry: first.registry,
      secrets: failing,
      syncPlaces: first.syncPlaces,
    });
    expect((await service.handle("header", { project })).sync?.state).toBe("stopped");
    await expect(
      service.handle("recordDecision", {
        project,
        choice: "Never sealed",
        reason: "Sync is off.",
        supersedes: [],
        basedOn: [],
        workItem: null,
      }),
    ).rejects.toThrow("couldn't start");
    service.stop();
  });

  it("forgets a failed project's keys too", async () => {
    // Records which secrets the project wrote, so the test can check each is gone.
    class Watched extends InMemorySecretStore {
      readonly written = new Set<string>();
      override async put(name: string, value: Uint8Array): Promise<void> {
        this.written.add(name);
        await super.put(name, value);
      }
    }
    const secrets = new Watched();
    const { service, deps } = await startTestService({ secrets });
    const before = new Set(secrets.written);
    deps.openStore = async () => {
      throw new Error("storage locked");
    };
    await expect(
      service.handle("createProject", { name: "Orphan", goal: "", template: "" }),
    ).rejects.toThrow();
    const added = [...secrets.written].filter((name) => !before.has(name));
    expect(added.length).toBeGreaterThan(0);
    for (const name of added) {
      expect(await secrets.get(name)).toBeUndefined();
    }
  });

  it("refuses method names that aren't requests", async () => {
    const { service } = await startTestService();
    await expect(service.handle("constructor" as "hello", {})).rejects.toThrow("Unknown request");
  });
});

describe("a failed write", () => {
  it("is the person's input, a conflict, or the engine's, never all one code", () => {
    expect(writeFailure(new WriteError("bad")).code).toBe("invalid");
    expect(writeFailure(new GraphStoreError("Neo.TransientError.Transaction.Outdated")).code).toBe(
      "conflict",
    );
    expect(writeFailure(new GraphStoreError("disk full")).code).toBe("internal");
  });
});

describe("visits", () => {
  it("move only on visit, and the same worker keeps comparing against the visit before", async () => {
    const registry = memoryRegistry();
    const first = await startTestService({ registry });
    await first.service.handle("brief", { project: SAMPLE_ID, now: NOW });
    expect((await registry.load())?.projects.find((p) => p.id === SAMPLE_ID)?.lastVisit).toBeNull();
    await first.service.handle("visit", { project: SAMPLE_ID, now: NOW });
    expect((await registry.load())?.projects.find((p) => p.id === SAMPLE_ID)?.lastVisit).toBe(NOW);
    // This worker still shows what changed since before this session.
    const same = await first.service.handle("brief", { project: SAMPLE_ID, now: NOW + 1 });
    expect(same.firstVisit).toBe(true);
    // A restart compares against the visit just recorded.
    const restarted = await startTestService({ registry, stores: first.stores });
    const next = await restarted.service.handle("brief", { project: SAMPLE_ID, now: NOW + 2 });
    expect(next.firstVisit).toBe(false);
  });
});

describe("the event window", () => {
  it("refuses a write once a project holds the window's events, with a message", async () => {
    const { service } = await startTestService({ eventWindow: 3 });
    const { id: project } = await service.handle("createProject", {
      name: "Small",
      goal: "",
      template: "",
    });
    const decide = (choice: string) =>
      service.handle("recordDecision", {
        project,
        choice,
        reason: "A reason.",
        supersedes: [],
        basedOn: [],
        workItem: null,
      });
    await decide("One");
    await decide("Two");
    await expect(decide("Three")).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("the most this browser keeps"),
    });
  });
});

describe("recovery and imports", () => {
  it("keeps an imported project's not-signed label when the list is rebuilt", async () => {
    // The sample lives only on its device, so its export is a plain, unsigned file.
    const source = await startTestService();
    const file = await source.service.handle("exportProject", { project: SAMPLE_ID });
    const id = SAMPLE_ID;
    const device = await startTestService({
      registry: memoryRegistry({ ...emptyRegistry(), sampleCreated: true }),
    });
    await device.service.handle("importProject", { bytes: file.bytes });
    const broken = {
      load: async () => {
        throw new RegistryCorruptError("not JSON");
      },
      save: async () => undefined,
    };
    const recovered = await startTestService({ stores: device.stores, registry: broken });
    expect((await recovered.service.handle("header", { project: id })).imported).toBe(true);
  });
});
