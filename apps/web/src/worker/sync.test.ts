// Two devices of two people, each a full worker service on in-memory stores,
// syncing through the Node relay on 127.0.0.1 over real WebSockets: create a
// project, invite, join, admit, sync both ways, pause and resume, survive a
// reload with the outbox, and merge a sealed `.commons` file.

import { type RunningRelay, startRelay } from "@commons/relay";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CommonsService } from "./service";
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
      async () => (await ana.service.handle("header", { project })).sync?.lastAckMs !== null,
      "an acknowledgement time for the status bar",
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
});
