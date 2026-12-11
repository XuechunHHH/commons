// Two devices of two people, each a full worker service on in-memory stores,
// syncing through the Node relay on 127.0.0.1 over real WebSockets: create a
// project, invite, join, admit, sync both ways, pause and resume, survive a
// reload while a joiner waits, and merge a sealed `.commons` file.

import { InMemorySecretStore, MAX_NAME_LENGTH, MAX_TEXT_LENGTH } from "@commons/core";
import { type RunningRelay, startRelay } from "@commons/relay";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CommonsService } from "./service";
import { chooseAdmissions, readInvitePayload } from "./sync/projectSync";
import { inviteKeySecret, rejoinMismatch } from "./sync/syncHub";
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

async function device(secrets?: InMemorySecretStore): Promise<TestService> {
  const started = await startTestService({
    realTime: true,
    ...(secrets === undefined ? {} : { secrets }),
  });
  await started.service.handle("setRelayUrl", { url: relay.url });
  return started;
}

/** Records which secrets were written, and can make one write or delete fail. */
class Watched extends InMemorySecretStore {
  readonly written = new Set<string>();
  failPut: (name: string) => boolean = () => false;
  failDelete: (name: string) => boolean = () => false;
  override async put(name: string, value: Uint8Array): Promise<void> {
    if (this.failPut(name)) {
      throw new Error("storage full");
    }
    this.written.add(name);
    await super.put(name, value);
  }
  override async delete(name: string): Promise<void> {
    if (this.failDelete(name)) {
      throw new Error("storage locked");
    }
    await super.delete(name);
  }
}

/** The invites this device's MemberAdded events name. */
async function invitesNamedBy(device: TestService): Promise<Set<string>> {
  const invites = new Set<string>();
  for (const store of device.stores.values()) {
    const rows = await store.run("MATCH (e:Event {kind: 'MemberAdded'}) RETURN e.json AS json", {});
    for (const row of rows) {
      const invite = (JSON.parse(String(row.json)) as { body?: { invite?: unknown } }).body?.invite;
      if (typeof invite === "string") {
        invites.add(invite);
      }
    }
  }
  return invites;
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
    expect(link.startsWith(`${SITE}/app/#join=${project}.`)).toBe(true);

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

  it("shares a copy of the sample: the teammate verifies every event and sees the one flag", async () => {
    const ana = await device();
    const { id: project } = await ana.service.handle("copySample", {});
    await waitFor(
      async () => (await ana.service.handle("header", { project })).sync?.state === "live",
      "the copy to be live",
    );
    const { link } = await ana.service.handle("invite", { project, site: SITE });
    const bo = await device();
    await bo.service.handle("join", { link });
    const events = (await ana.service.handle("header", { project })).eventCount;
    // Bo's intake checks each envelope's signature against Ana's device, so
    // every copied event arriving means every one is signed by it.
    await waitFor(
      async () => (await bo.service.handle("header", { project })).eventCount >= events + 1,
      "the copied story to reach Bo",
    );
    const flags = (await bo.service.handle("check", { project })).flags;
    expect(flags.map((flag) => flag.decision.choice)).toEqual([
      "Use Stripe invoices, not our own PDFs",
    ]);
    expect(await decisions(bo.service, project)).toEqual(await decisions(ana.service, project));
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
        return sync?.state === "live" && sync.relayUrl === new URL(other.url).origin;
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
    // Bo's device wrote a second MemberAdded, naming the second invite.
    await waitFor(
      async () => (await invitesNamedBy(bo)).size === 2,
      "a MemberAdded for each invite",
    );
    await waitFor(
      async () => (await bo.service.handle("header", { project })).sync?.state === "live",
      "Bo to be let in",
    );
    again.service.stop();
  }, 60_000);

  it("leaves no key behind when a join fails while storing", async () => {
    const ana = await device();
    const { id: project } = await ana.service.handle("createProject", {
      name: "Full",
      goal: "",
      template: "",
    });
    const { link } = await ana.service.handle("invite", { project, site: SITE });
    const secrets = new Watched();
    const bo = await device(secrets);
    const before = new Set(secrets.written);
    secrets.failPut = (name) => name === inviteKeySecret(project);
    await expect(bo.service.handle("join", { link })).rejects.toThrow();
    const added = [...secrets.written].filter((name) => !before.has(name));
    expect(added.length).toBeGreaterThan(0);
    for (const name of added) {
      expect(await secrets.get(name)).toBeUndefined();
    }
  }, 60_000);

  it("switches to the device key before it clears the invite key", async () => {
    const ana = await device();
    const { id: project } = await ana.service.handle("createProject", {
      name: "Order",
      goal: "",
      template: "",
    });
    const { link } = await ana.service.handle("invite", { project, site: SITE });
    const secrets = new Watched();
    secrets.failDelete = (name) => name === inviteKeySecret(project);
    const bo = await device(secrets);
    await bo.service.handle("join", { link });
    // The switch worked, so Bo gets in; only the used invite key is left, and the status says so.
    await waitFor(async () => {
      const sync = (await bo.service.handle("header", { project })).sync;
      return sync?.state === "live" && sync.lastError?.includes("used invite") === true;
    }, "Bo to be in, with the leftover invite noted");
    expect(await secrets.get(inviteKeySecret(project))).toBeDefined();
  }, 60_000);

  it("doesn't reconnect when the relay is saved unchanged", async () => {
    const ana = await device();
    const { id: project } = await ana.service.handle("createProject", {
      name: "Same",
      goal: "",
      template: "",
    });
    await waitFor(
      async () => (await ana.service.handle("header", { project })).sync?.state === "live",
      "Ana to be live",
    );
    await ana.service.handle("setRelayUrl", { url: relay.url });
    expect((await ana.service.handle("header", { project })).sync?.state).toBe("live");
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

describe("admissions", () => {
  const joined = (device: string, member: string, invite: string, at = 100) => ({
    device,
    member,
    invite,
    at,
  });
  const expiresAt = new Map(["inv-a", "inv-b", "inv-c", "inv-d"].map((key) => [key, 1_000]));
  it("let in only a winner that names its invite and that membership accepted", () => {
    const result = chooseAdmissions({
      winners: new Map([
        ["inv-a", "e1"],
        ["inv-b", "e2"],
        ["inv-c", "e3"],
        ["inv-d", "e4"],
      ]),
      joined: new Map([
        ["e1", joined("dev-1", "m1", "inv-a")],
        ["e2", joined("dev-2", "m2", "inv-other")],
        ["e3", joined("dev-3", "m3", "inv-c")],
        ["e4", joined("dev-4", "m4", "inv-d")],
      ]),
      expiresAt,
      listed: ["dev-4"],
      // The log gave dev-3 to another member.
      memberOf: (device) => ({ "dev-1": "m1", "dev-3": "m9", "dev-4": "m4" })[device],
    });
    expect(result.admitted).toEqual(["dev-1"]);
    expect([...result.spent].sort()).toEqual(["inv-a", "inv-d"]);
  });

  it("admit a spend on an expired invite only if it was written before the expiry", () => {
    const choose = (at: number) =>
      chooseAdmissions({
        winners: new Map([["inv-a", "e1"]]),
        joined: new Map([["e1", joined("dev-1", "m1", "inv-a", at)]]),
        expiresAt,
        listed: [],
        memberOf: () => "m1",
      });
    // Written before the expiry: admitted, even if it arrives after.
    expect(choose(999).admitted).toEqual(["dev-1"]);
    // Written at or after the expiry: refused, and the invite isn't spent.
    expect(choose(1_000)).toEqual({ admitted: [], spent: new Set() });
    expect(choose(5_000).admitted).toEqual([]);
  });
});

describe("a new invite for a project already here", () => {
  const key = new Uint8Array([1, 2, 3]);
  const chain = [
    { v: 1, epoch: 0, keyId: null },
    { v: 1, epoch: 1, keyId: "k1" },
  ];
  it("matches when the chain extends the stored one and the key is the held key", () => {
    expect(
      rejoinMismatch({
        held: key,
        projectKey: key,
        epoch: 0,
        keyId: "k0",
        stored: chain.slice(0, 1),
        offered: chain,
      }),
    ).toBe(false);
    expect(
      rejoinMismatch({
        held: undefined,
        projectKey: key,
        epoch: 1,
        keyId: "k1",
        stored: chain.slice(0, 1),
        offered: chain,
      }),
    ).toBe(false);
  });

  it("refuses another key, a key the chain doesn't name, or another chain", () => {
    const base = {
      held: key,
      projectKey: key,
      epoch: 0,
      keyId: "k0",
      stored: chain.slice(0, 1),
      offered: chain,
    };
    expect(rejoinMismatch({ ...base, projectKey: new Uint8Array([9, 9, 9]) })).toBe(true);
    expect(rejoinMismatch({ ...base, held: undefined, epoch: 1, keyId: "forged" })).toBe(true);
    expect(rejoinMismatch({ ...base, offered: [{ v: 1, epoch: 0, keyId: "x" }] })).toBe(true);
  });
});
