// Two devices of two people, each a full worker service on in-memory stores,
// syncing through the Node relay on 127.0.0.1 over real WebSockets: create a
// project, invite, join, admit, sync both ways, pause and resume, survive a
// reload while a joiner waits, and merge a sealed `.commons` file.

import { type InMemorySecretStore, MAX_NAME_LENGTH, MAX_TEXT_LENGTH } from "@commons/core";
import { type RunningRelay, startRelay } from "@commons/relay";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CommonsService } from "./service";
import { readInvitePayload } from "./sync/projectSync";
import { inviteKeySecret } from "./sync/syncHub";
import { startTestService, type TestService } from "./test-support";

let relay: RunningRelay;

beforeAll(async () => {
  relay = await startRelay({ port: 0 });
});

afterAll(async () => {
  await relay?.close();
});

const SITE = "http://127.0.0.1:4180";

async function waitFor(check: () => Promise<boolean> | boolean, what: string, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function device(): Promise<TestService> {
  const started = await startTestService({ realTime: true });
  await started.service.handle("setRelayUrl", { url: relay.url });
  return started;
}

async function decisions(service: CommonsService, project: string): Promise<string[]> {
  return (await service.handle("decisions", { project })).map((d) => d.choice).sort();
}

async function decide(service: CommonsService, project: string, choice: string) {
  return service.handle("recordDecision", {
    project,
    choice,
    reason: "Because it is a test.",
    supersedes: [],
    basedOn: [],
    workItem: null,
  });
}

describe("sync between two people's browsers", () => {
  it("invites, joins, admits, and syncs both ways, live", async () => {
    const ana = await device();
    const { id: project } = await ana.service.handle("createProject", {
      name: "Shared",
      goal: "Work together",
      template: "",
    });
    await waitFor(
      async () => (await ana.service.handle("header", { project })).sync?.state === "live",
      "the creator to be live",
    );
    const header = await ana.service.handle("header", { project });
    expect(header.canInvite).toBe(true);
    await decide(ana.service, project, "Ship on Fridays");

    const { link } = await ana.service.handle("invite", { project, site: SITE });
    expect(link.startsWith(`${SITE}/#join=${project}.`)).toBe(true);

    const bo = await device();
    const joined = await bo.service.handle("join", { link });
    expect(joined.id).toBe(project);
    // Ana's device admits Bo's, then everything flows to Bo.
    await waitFor(
      async () => (await decisions(bo.service, project)).includes("Ship on Fridays"),
      "Ana's decision to reach Bo",
    );
    const boHeader = await bo.service.handle("header", { project });
    expect(boHeader.name).toBe("Shared");
    expect(boHeader.canInvite).toBe(false);
    await waitFor(
      async () => (await bo.service.handle("header", { project })).sync?.state === "live",
      "Bo to be live",
    );

    await decide(bo.service, project, "Review on Thursdays");
    await waitFor(
      async () => (await decisions(ana.service, project)).includes("Review on Thursdays"),
      "Bo's decision to reach Ana",
    );
    const members = (await ana.service.handle("header", { project })).members.length;
    expect(members).toBe(2);

    // The link works once.
    const eve = await device();
    await expect(eve.service.handle("join", { link })).rejects.toThrow(/used|expired/);
  }, 60_000);

  it("keeps writing while paused, and sends it all on resume", async () => {
    const ana = await device();
    const { id: project } = await ana.service.handle("createProject", {
      name: "Paused",
      goal: "",
      template: "",
    });
    const { link } = await ana.service.handle("invite", { project, site: SITE });
    const bo = await device();
    await bo.service.handle("join", { link });
    await waitFor(
      async () => (await bo.service.handle("header", { project })).sync?.state === "live",
      "Bo to be live",
    );

    const settings = await ana.service.handle("setSyncPaused", { paused: true });
    expect(settings.paused).toBe(true);
    await decide(ana.service, project, "Written offline");
    const paused = await ana.service.handle("header", { project });
    expect(paused.sync).toMatchObject({ state: "paused", outbox: 1 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await decisions(bo.service, project)).not.toContain("Written offline");

    await ana.service.handle("setSyncPaused", { paused: false });
    await waitFor(
      async () => (await decisions(bo.service, project)).includes("Written offline"),
      "the offline write to arrive",
    );
    await waitFor(
      async () => (await ana.service.handle("header", { project })).sync?.syncedAt !== null,
      "a sync time for the status bar",
    );
  }, 60_000);

  it("exports a sealed .commons file that a member's device merges", async () => {
    const ana = await device();
    const { id: project } = await ana.service.handle("createProject", {
      name: "Sealed",
      goal: "",
      template: "",
    });
    await decide(ana.service, project, "Sealed decision");
    const file = await ana.service.handle("exportProject", { project });
    expect(file.fileName).toBe("sealed.commons");
    expect(new TextDecoder().decode(file.bytes)).not.toContain("Sealed decision");

    // A device that isn't a member can't open it.
    const stranger = await device();
    await expect(stranger.service.handle("importProject", { bytes: file.bytes })).rejects.toThrow(
      "invite link first",
    );

    // Ana's own project merges its file without duplicating anything.
    const merged = await ana.service.handle("importProject", { bytes: file.bytes });
    expect(merged).toEqual({ id: project, events: 0 });
  }, 60_000);

  it("refuses other writes while joining, and finishes the join on resume", async () => {
    const ana = await device();
    const { id: project } = await ana.service.handle("createProject", {
      name: "Careful",
      goal: "",
      template: "",
    });
    const { link } = await ana.service.handle("invite", { project, site: SITE });
    const bo = await device();
    await bo.service.handle("setSyncPaused", { paused: true });
    await bo.service.handle("join", { link });
    // Only Bo's own MemberAdded may carry the invite's signature.
    await expect(decide(bo.service, project, "Too early")).rejects.toThrow("still joining");
    await bo.service.handle("setSyncPaused", { paused: false });
    await waitFor(
      async () => (await bo.service.handle("header", { project })).sync?.state === "live",
      "Bo to be let in after resuming",
    );
    await decide(bo.service, project, "In time");
    await waitFor(
      async () => (await decisions(ana.service, project)).includes("In time"),
      "Bo's decision to reach Ana",
    );
  }, 60_000);

  it("rebuilds the project from its stored envelopes when it opens", async () => {
    const ana = await device();
    const { id: project } = await ana.service.handle("createProject", {
      name: "Kept",
      goal: "",
      template: "",
    });
    await decide(ana.service, project, "Stored in the sync store");
    await ana.service.handle("setSyncPaused", { paused: true });
    ana.service.stop();
    // The graph is gone, as after a crash before its checkpoint, and sync is
    // paused, so only the stored envelopes can bring the decision back.
    const again = await startTestService({
      realTime: true,
      stores: new Map(),
      registry: ana.registry,
      secrets: ana.deps.secrets as InMemorySecretStore,
      syncPlaces: ana.syncPlaces,
    });
    expect(await decisions(again.service, project)).toContain("Stored in the sync store");
    expect((await again.service.handle("header", { project })).canInvite).toBe(true);
    again.service.stop();
  }, 60_000);

  it("stores nothing when a member opens an invite to a project it already has", async () => {
    const ana = await device();
    const { id: project } = await ana.service.handle("createProject", {
      name: "Mine",
      goal: "",
      template: "",
    });
    const { link } = await ana.service.handle("invite", { project, site: SITE });
    expect(await ana.service.handle("join", { link })).toEqual({ id: project });
    expect(await ana.deps.secrets.get(inviteKeySecret(project))).toBeUndefined();
    // The invite wasn't spent, so a teammate can still use it.
    const bo = await device();
    expect(await bo.service.handle("join", { link })).toEqual({ id: project });
  }, 60_000);

  it("lets in a joiner who arrived while the admin's device was closed", async () => {
    const ana = await device();
    const { id: project } = await ana.service.handle("createProject", {
      name: "Later",
      goal: "",
      template: "",
    });
    const { link } = await ana.service.handle("invite", { project, site: SITE });
    ana.service.stop();
    const bo = await device();
    await bo.service.handle("join", { link });
    await waitFor(
      async () => (await bo.service.handle("header", { project })).sync?.state === "waiting",
      "Bo's MemberAdded to reach the relay",
    );
    // Ana's device opens again on the same storage, and admits Bo from what it stored.
    const again = await startTestService({
      realTime: true,
      stores: ana.stores,
      registry: ana.registry,
      secrets: ana.deps.secrets as InMemorySecretStore,
      syncPlaces: ana.syncPlaces,
    });
    await again.service.handle("header", { project });
    await waitFor(
      async () => (await bo.service.handle("header", { project })).sync?.state === "live",
      "Bo to be let in by the reopened admin",
    );
    again.service.stop();
  }, 60_000);

  it("moves an open project to a new relay at once", async () => {
    const other = await startRelay({ port: 0 });
    try {
      const ana = await device();
      const { id: project } = await ana.service.handle("createProject", {
        name: "Moving",
        goal: "",
        template: "",
      });
      await ana.service.handle("setRelayUrl", { url: other.url });
      await waitFor(async () => {
        const sync = (await ana.service.handle("header", { project })).sync;
        return sync?.state === "live" && sync.relayUrl === new URL(other.url).href;
      }, "the project to be live on the new relay");
      await decide(ana.service, project, "Written after the move");
      expect(await decisions(ana.service, project)).toContain("Written after the move");
    } finally {
      await other.close();
    }
  }, 60_000);

  it("lets a device that was never let in join with a fresh link", async () => {
    const ana = await device();
    const { id: project } = await ana.service.handle("createProject", {
      name: "Second try",
      goal: "",
      template: "",
    });
    const first = await ana.service.handle("invite", { project, site: SITE });
    // Ana's device closes before it lets Bo in, and stays closed.
    ana.service.stop();
    const bo = await device();
    await bo.service.handle("join", { link: first.link });
    await waitFor(
      async () => (await bo.service.handle("header", { project })).sync?.state === "waiting",
      "Bo to wait",
    );
    // Ana opens again and sends a new link; Bo's device uses it.
    const again = await startTestService({
      realTime: true,
      stores: ana.stores,
      registry: ana.registry,
      secrets: ana.deps.secrets as InMemorySecretStore,
      syncPlaces: ana.syncPlaces,
    });
    const second = await again.service.handle("invite", { project, site: SITE });
    expect(await bo.service.handle("join", { link: second.link })).toEqual({ id: project });
    await waitFor(
      async () => (await bo.service.handle("header", { project })).sync?.state === "live",
      "Bo to be let in",
    );
    again.service.stop();
  }, 60_000);
});

describe("invite payloads", () => {
  it("read the daemon's shape, with a whole template and an empty goal", () => {
    const read = readInvitePayload({
      name: "From the CLI",
      goal: "",
      creator: "m-ana",
      template: { id: "research", name: "Research" },
      manifests: [{ v: 1 }],
    });
    expect(read).toEqual({
      details: { creator: "m-ana", name: "From the CLI", goal: null, template: "research" },
      manifests: [{ v: 1 }],
    });
  });

  it("refuse what no event could hold: a long name, a bad creator, no manifests", () => {
    const good = { name: "n", goal: "", creator: "m-ana", template: null, manifests: [{}] };
    expect(readInvitePayload(good)).not.toBeNull();
    for (const bad of [
      { ...good, name: "x".repeat(MAX_NAME_LENGTH + 1) },
      { ...good, name: " " },
      { ...good, goal: "x".repeat(MAX_TEXT_LENGTH + 1) },
      { ...good, creator: "not a member id" },
      { ...good, manifests: [] },
    ]) {
      expect(readInvitePayload(bad)).toBeNull();
    }
  });

  it("refuse the web app's older shape", () => {
    expect(
      readInvitePayload({ creator: "m", name: "n", goal: null, template: null, chain: [] }),
    ).toBeNull();
  });
});
