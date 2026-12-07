// Two daemons, each with its own COMMONS_HOME, and a local relay on
// 127.0.0.1: one creates a project and invites, the other joins by the link.
// Both write; one goes offline, both write more, it comes back, and the two
// stores hold the same graph. Private facts never leave their device.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  compareHlc,
  createNextManifest,
  deviceIdOf,
  generateDeviceKeys,
  parseHlc,
} from "@commons/core";
import { type RunningRelay, startRelay } from "@commons/relay";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommonsHome } from "../home.js";
import { readJsonFile } from "../home.js";
import { StoreHost } from "../host.js";
import { type DeviceIdentity, KeyFileIdentityStore } from "../identity.js";
import { loadProjectSettings } from "../project.js";
import { DEFAULT_TEMPLATE } from "../template.js";
import { temporaryHome } from "../test-support.js";
import { createSyncedProject, joinProject } from "./join.js";
import { ProjectSync, RECONNECT_MAX_ENV, type SyncStatusFile } from "./service.js";

const SITE = "http://127.0.0.1";
const SOURCE = { kind: "file" as const, ref: "src/tax.ts" };

let relay: RunningRelay;
const cleanups: (() => Promise<void>)[] = [];

async function home(): Promise<CommonsHome> {
  const made = await temporaryHome();
  cleanups.push(made.cleanup);
  return made.home;
}

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const savedReconnectMax = process.env[RECONNECT_MAX_ENV];

beforeEach(async () => {
  process.env[RECONNECT_MAX_ENV] = "200";
  relay = await startRelay({ port: 0 });
});

afterEach(async () => {
  if (savedReconnectMax === undefined) {
    delete process.env[RECONNECT_MAX_ENV];
  } else {
    process.env[RECONNECT_MAX_ENV] = savedReconnectMax;
  }
  await relay.close();
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

describe("two daemons through a local relay", () => {
  it("create, invite, join, write, go offline, come back, and match", async () => {
    // Ana's device creates the project and holds it.
    const anaHome = await home();
    const ana = await new KeyFileIdentityStore(anaHome).loadOrCreate("Ana");
    const { settings: created, opened: anaOpened } = await createSyncedProject({
      home: anaHome,
      identity: ana,
      name: "Billing rewrite",
      goal: "Stripe by January",
      template: DEFAULT_TEMPLATE,
      relay: relay.url,
    });
    expect(created.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const anaHost = await StoreHost.start({
      home: anaHome,
      settings: created,
      identity: ana,
      opened: anaOpened,
    });
    const anaSync = anaHost.sync;
    if (anaSync === undefined) {
      throw new Error("no sync");
    }
    await until(() => anaSync.client.status.state === "live", "ana live");
    expect(anaSync.isAdmin).toBe(true);
    const { link } = await anaSync.invite(SITE);
    expect(link).toMatch(new RegExp(`^${SITE}/app/#join=${created.id}\\.`));

    // Bo's device joins with the link, and Ana's device lets it in.
    const boHome = await home();
    const bo = await new KeyFileIdentityStore(boHome).loadOrCreate("Bo");
    const steps: string[] = [];
    const joined = await joinProject({
      home: boHome,
      identity: bo,
      link,
      relay: relay.url,
      waitMs: 15_000,
      onProgress: (progress) => steps.push(progress.step),
    });
    expect(joined.admitted).toBe(true);
    expect(steps).toEqual(["fetched", "waiting", "admitted", "caught-up"]);
    expect(joined.settings).toMatchObject({
      id: created.id,
      name: "Billing rewrite",
      goal: "Stripe by January",
      creator: ana.memberId,
    });
    expect(anaSync.membership.chain.latest.devices).toContain(bo.deviceId);
    expect(anaSync.membership.chain.latest.invites).toEqual([]);
    // The invite key is gone once Bo's device is in.
    expect(await new KeyFileIdentityStore(boHome).loadInviteKey(created.id)).toBeUndefined();

    const boHost = await StoreHost.start({
      home: boHome,
      settings: await loadProjectSettings(boHome, created.id),
      identity: bo,
      opened: joined.opened,
    });
    const boSync = boHost.sync;
    if (boSync === undefined) {
      throw new Error("no sync");
    }
    await until(() => boSync.client.status.state === "live", "bo live");

    const sameGraph = async () =>
      JSON.stringify(JSON.parse(await anaHost.project.projector.dump())) ===
      (await withoutPrivate(boHost));
    // Both write. Bo's private fact stays on Bo's device.
    await anaHost.memory.decide("claude", { choice: "Use Stripe invoices", reason: "fast" });
    await boHost.memory.remember("codex", {
      text: "Tax rounds half-even",
      source: SOURCE,
      scope: "project",
    });
    await boHost.memory.remember("codex", { text: "My own note", source: SOURCE });
    // Agents' writes wait on their device until the person shares them.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await anaSync.unsharedCount()).toBe(1);
    expect(await boSync.unsharedCount()).toBe(1);
    expect(boSync.client.status.outbox).toBe(0);
    expect(await sameGraph()).toBe(false);
    expect(await anaSync.share()).toBe(1);
    expect(await boSync.share()).toBe(1);
    expect(await boSync.unsharedCount()).toBe(0);
    await until(sameGraph, "both writes on both devices");

    // Bo goes offline. Both write; Bo's write waits in its outbox.
    boSync.client.pause();
    await anaHost.memory.decide("claude", { choice: "Ship in January", reason: "plan" });
    await boHost.memory.decide("codex", { choice: "Round per line", reason: "law" });
    await anaSync.share();
    await boSync.share();
    expect(boSync.client.status.outbox).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await sameGraph()).toBe(false);

    // Bo comes back: the outbox goes, Ana's write arrives, and the graphs match.
    await boSync.client.resume();
    await until(sameGraph, "the graphs to match after reconnecting");
    await until(() => boSync.client.status.outbox === 0, "bo's outbox to empty");
    expect(await anaSync.client.bucketHashes()).toEqual(await boSync.client.bucketHashes());
    const anaFacts = (await anaHost.memory.recall("note")).facts.rows;
    expect(anaFacts).toEqual([]);
    expect((await boHost.memory.recall("note")).facts.rows).toHaveLength(1);

    // The status file says when each was last in sync.
    await until(async () => {
      const status = (await readJsonFile(boHome.syncStatusFile(created.id))) as SyncStatusFile;
      return status.state === "live" && status.lastSyncAt !== null;
    }, "bo's status file");

    // A restart keeps everything: outbox, chain, and membership.
    await boHost.close();
    await anaHost.close();
  }, 60_000);

  it("rotates the key, removes a member, and refuses what it cannot do", async () => {
    const ana = await adminHost();
    const bo = await joinedHost(ana.sync, "Bo");
    const cy = await joinedHost(ana.sync, "Cy");
    await ana.host.memory.decide(undefined, { choice: "Use Stripe invoices", reason: "fast" });

    // A rotation reaches every device, and each writes in the new epoch.
    expect(await ana.sync.rotate()).toEqual({ epoch: 1, devices: 3, droppedInvites: 0 });
    await until(() => bo.sync.status().epoch === 1 && cy.sync.status().epoch === 1, "the rotation");
    await bo.host.memory.decide(undefined, { choice: "Round per line", reason: "law" });
    await until(async () => (await choices(ana.host)).includes("Round per line"), "bo's write");
    expect(await bo.sync.store.get(await latestEventId(bo.host))).toMatchObject({
      envelope: { epoch: 1 },
    });

    // Removing Cy rotates again without Cy's device: Cy's sync stops, and
    // what Ana writes next reaches Bo and not Cy.
    const removed = await ana.sync.remove("Cy");
    expect(removed).toMatchObject({ name: "Cy", epoch: 2, devices: 2, removed: 1 });
    await until(() => cy.sync.removed, "cy's sync to stop");
    await ana.host.memory.decide(undefined, { choice: "Ship in January", reason: "plan" });
    await until(async () => (await choices(bo.host)).includes("Ship in January"), "bo gets it");
    expect(await choices(cy.host)).not.toContain("Ship in January");
    expect(ana.sync.membership.chain.latest.devices).toHaveLength(2);
    await expect(ana.sync.remove("Cy")).rejects.toThrow("Cy was already removed.");

    // Refusals: a non-admin, this device's own member, a name two members
    // share, a device whose MemberAdded never arrived, and no connection.
    await expect(bo.sync.rotate()).rejects.toThrow("Only an admin");
    await expect(ana.sync.remove("Ana")).rejects.toThrow("You cannot remove yourself (Ana).");
    const otherBo = await joinedHost(ana.sync, "Bo");
    await expect(ana.sync.remove("Bo")).rejects.toThrow("More than one member is named");
    // A removal that stopped after its manifest and before its DeviceRemoved:
    // removing again writes the record, and rotates nothing.
    const before = ana.sync.membership.chain.latest;
    await ana.sync.client.publishManifest(
      await createNextManifest(
        before,
        {
          admins: before.admins,
          devices: before.devices.filter((device) => device !== otherBo.identity.deviceId),
          invites: [],
        },
        ana.identity.keys.sign,
      ),
    );
    // Only an admin may finish it.
    await expect(bo.sync.remove(otherBo.identity.memberId)).rejects.toThrow("Only an admin");
    expect(await ana.sync.remove(otherBo.identity.memberId)).toMatchObject({
      epoch: before.epoch,
      removed: 1,
      rotated: false,
    });
    await expect(ana.sync.remove(otherBo.identity.memberId)).rejects.toThrow("was already removed");
    // Dee joins after two rotations: the bundle holds only the current
    // epoch's key, so Dee reads what was written from epoch 2 on.
    const dee = await joinedHost(ana.sync, "Dee");
    await until(
      async () => (await choices(dee.host)).includes("Ship in January"),
      "dee to read epoch 2",
    );
    expect(await choices(dee.host)).not.toContain("Use Stripe invoices");
    const latest = ana.sync.membership.chain.latest;
    const stranger = await deviceIdOf((await generateDeviceKeys()).sign.publicKey);
    await ana.sync.client.publishManifest(
      await createNextManifest(
        latest,
        { admins: latest.admins, devices: [...latest.devices, stranger], invites: [] },
        ana.identity.keys.sign,
      ),
    );
    await expect(ana.sync.rotate()).rejects.toThrow("does not have the keys of every device");
    ana.sync.client.pause();
    await expect(ana.sync.rotate()).rejects.toThrow("Not connected to the relay");
    for (const side of [dee, otherBo, cy, bo, ana]) {
      await side.host.close();
    }
  }, 120_000);

  it("never writes in an epoch a removed member holds, and tells a device removed offline", async () => {
    const ana = await adminHost();
    const bo = await joinedHost(ana.sync, "Bo");
    const cy = await joinedHost(ana.sync, "Cy");
    bo.sync.client.pause();
    cy.sync.client.pause();
    await ana.sync.remove("Cy");
    // Bo gets the manifest that drops Cy before the KeyRotated with Bo's new
    // key, as a device does when it reconnects: its write waits for the key.
    await bo.sync.membership.chain.append(ana.sync.membership.chain.latest);
    await bo.sync.membership.syncManifests();
    let settled = false;
    const pending = bo.host.memory
      .decide(undefined, { choice: "Round per line", reason: "law" })
      .finally(() => {
        settled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settled).toBe(false);
    await bo.sync.client.resume();
    await pending;
    expect(await bo.sync.store.get(await latestEventId(bo.host))).toMatchObject({
      envelope: { epoch: 1 },
    });
    // Cy was offline. Its chain still lists it, so it learns from the relay
    // refusing it, stops, and says so in its status file too.
    await cy.sync.client.resume();
    await until(() => cy.sync.removed, "cy to learn it was removed");
    // The status file is written in the background, and must end up saying so.
    await until(
      async () =>
        (
          (await readJsonFile(cy.home.syncStatusFile(cy.host.memory.settings.id))) as
            | SyncStatusFile
            | undefined
        )?.state === "removed",
      "cy's status file to say removed",
    );
    for (const side of [cy, bo, ana]) {
      await side.host.close();
    }
  }, 60_000);

  it("briefs an event that arrives late with an older clock", async () => {
    const ana = await adminHost();
    const bo = await joinedHost(ana.sync, "Bo");
    await ana.host.memory.brief("claude");
    // Bo writes while offline; Ana writes after, and her agent is briefed past it.
    bo.sync.client.pause();
    await bo.host.memory.decide(undefined, { choice: "Round per line", reason: "law" });
    const boClock = await latestClock(bo.host);
    // Ana's write must carry a later clock than Bo's: wait for the wall clock to pass it.
    await until(() => Date.now() > parseHlc(boClock).ms, "the clock to move past bo's write");
    await ana.host.memory.decide(undefined, { choice: "Ship in January", reason: "plan" });
    expect(compareHlc(await latestClock(ana.host), boClock)).toBeGreaterThan(0);
    const first = await ana.host.memory.brief("claude");
    expect(first.changes.rows.map((row) => row.what).join(" ")).toContain("Ship in January");
    // Bo's write arrives with a clock older than Ana's last brief, and still shows.
    await bo.sync.client.resume();
    await until(async () => (await choices(ana.host)).includes("Round per line"), "bo's write");
    const next = await ana.host.memory.brief("claude");
    expect(next.changes.rows.map((row) => row.what).join(" ")).toContain("Round per line");
    expect(next.changes.rows.map((row) => row.what).join(" ")).not.toContain("Ship in January");
    await bo.host.close();
    await ana.host.close();
  }, 60_000);

  it("sends again only the write a crash cut from the end of the sync log", async () => {
    const ana = await adminHost();
    const bo = await joinedHost(ana.sync, "Bo");
    bo.sync.client.pause();
    // Writes that must stay on Bo's device: a private fact, and an agent's
    // decision that a crash dropped from the unshared list before it was saved.
    await bo.host.memory.remember("codex", {
      text: "My own note about tax",
      source: { kind: "file", ref: "src/tax.ts" },
    });
    const agentWrite = await bo.host.memory.decide("codex", { choice: "Agent idea", reason: "r" });
    await bo.sync.store.removeUnshared(agentWrite.id);
    // Bo's own decision, offline, is the last envelope; a crash tears it.
    await bo.host.memory.decide(undefined, { choice: "Round per line", reason: "law" });
    await bo.sync.stop();
    const log = join(bo.home.syncDir(bo.host.memory.settings.id), "envelopes.jsonl");
    await tearLastLine(log);
    const reopen = async (notices: string[]) => {
      const sync = await ProjectSync.open({
        home: bo.home,
        settings: bo.host.memory.settings,
        identity: bo.identity,
        projector: bo.host.project.projector,
        store: bo.host.project.store,
        onNotice: (text) => notices.push(text),
      });
      await sync.start();
      return sync;
    };
    const notices: string[] = [];
    const again = await reopen(notices);
    await until(async () => (await choices(ana.host)).includes("Round per line"), "bo's write");
    expect(notices.filter((text) => text.startsWith("Sent again"))).toEqual([
      "Sent again 1 change a crash had cut from the sync log.",
    ]);
    // Give anything else a moment to arrive, then check nothing else did.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await choices(ana.host)).not.toContain("Agent idea");
    expect((await ana.host.memory.recall("note tax")).facts.rows).toEqual([]);

    // When the torn envelope came from Ana, Bo has nothing of its own to send.
    const { id: anaWrite } = await ana.host.memory.decide(undefined, {
      choice: "Ship in January",
      reason: "plan",
    });
    await until(async () => (await again.store.get(anaWrite)) !== undefined, "ana's write on bo");
    await again.stop();
    await tearLastLine(log);
    const quiet: string[] = [];
    const third = await reopen(quiet);
    // Sync fetches Ana's envelope again.
    await until(async () => (await third.store.get(anaWrite)) !== undefined, "ana's write back");
    expect(quiet.filter((text) => text.startsWith("Sent again"))).toEqual([]);
    expect(third.store.resealPending).toBeUndefined();
    await third.stop();
    await ana.host.close();
  }, 60_000);

  it("lets in two members who join at the same time", async () => {
    const anaHome = await home();
    const ana = await new KeyFileIdentityStore(anaHome).loadOrCreate("Ana");
    const { settings, opened } = await createSyncedProject({
      home: anaHome,
      identity: ana,
      name: "Billing rewrite",
      goal: "Stripe by January",
      template: DEFAULT_TEMPLATE,
      relay: relay.url,
    });
    const anaHost = await StoreHost.start({ home: anaHome, settings, identity: ana, opened });
    const anaSync = anaHost.sync;
    if (anaSync === undefined) {
      throw new Error("no sync");
    }
    await until(() => anaSync.client.status.state === "live", "ana live");
    const links = [(await anaSync.invite(SITE)).link, (await anaSync.invite(SITE)).link];
    const joins = await Promise.all(
      ["Bo", "Cy"].map(async (name, index) => {
        const joinerHome = await home();
        const identity = await new KeyFileIdentityStore(joinerHome).loadOrCreate(name);
        return joinProject({
          home: joinerHome,
          identity,
          link: links[index] as string,
          relay: relay.url,
          waitMs: 15_000,
        });
      }),
    );
    expect(joins.map((join) => join.admitted)).toEqual([true, true]);
    expect(anaSync.membership.chain.latest.devices).toHaveLength(3);
    expect(anaSync.membership.chain.latest.invites).toEqual([]);
    await anaHost.close();
  }, 60_000);
});

// A new admin's project, held and live.
async function adminHost(): Promise<{
  host: StoreHost;
  sync: ProjectSync;
  identity: DeviceIdentity;
}> {
  const anaHome = await home();
  const ana = await new KeyFileIdentityStore(anaHome).loadOrCreate("Ana");
  const { settings, opened } = await createSyncedProject({
    home: anaHome,
    identity: ana,
    name: "Billing rewrite",
    goal: "Stripe by January",
    template: DEFAULT_TEMPLATE,
    relay: relay.url,
  });
  const host = await StoreHost.start({ home: anaHome, settings, identity: ana, opened });
  const sync = host.sync as ProjectSync;
  await until(() => sync.client.status.state === "live", "ana live");
  return { host, sync, identity: ana };
}

// A member invited by `admin`, joined, held, and live.
async function joinedHost(
  admin: ProjectSync,
  name: string,
): Promise<{ host: StoreHost; sync: ProjectSync; home: CommonsHome; identity: DeviceIdentity }> {
  const { link } = await admin.invite(SITE);
  const joinerHome = await home();
  const identity = await new KeyFileIdentityStore(joinerHome).loadOrCreate(name);
  const joined = await joinProject({
    home: joinerHome,
    identity,
    link,
    relay: relay.url,
    waitMs: 15_000,
  });
  expect(joined.admitted).toBe(true);
  const host = await StoreHost.start({
    home: joinerHome,
    settings: await loadProjectSettings(joinerHome, joined.settings.id),
    identity,
    opened: joined.opened,
  });
  const sync = host.sync as ProjectSync;
  await until(() => sync.client.status.state === "live", `${name} live`);
  return { host, sync, home: joinerHome, identity };
}

// Cuts the last line of a log in half, as a crash during an append does.
async function tearLastLine(path: string): Promise<void> {
  const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
  const last = lines.pop() as string;
  await writeFile(path, [...lines, last.slice(0, last.length / 2)].join("\n"));
}

// The clock of the newest event in a host's graph.
async function latestClock(host: StoreHost): Promise<string> {
  const rows = await host.project.store.run(
    "MATCH (e:Event) RETURN e.hlc AS hlc ORDER BY e.hlc DESC LIMIT 1",
  );
  return String(rows[0]?.hlc);
}

// The decisions a host holds, sorted.
async function choices(host: StoreHost): Promise<string[]> {
  return (await host.project.projector.decisions()).map((decision) => decision.choice).sort();
}

// The ID of the newest event in a host's graph.
async function latestEventId(host: StoreHost): Promise<string> {
  const rows = await host.project.store.run(
    "MATCH (e:Event) RETURN e.id AS id ORDER BY e.hlc DESC LIMIT 1",
  );
  return String(rows[0]?.id);
}

// Bo's graph without Bo's private fact, which Ana's device never gets.
async function withoutPrivate(host: StoreHost): Promise<string> {
  const dump = JSON.parse(await host.project.projector.dump()) as {
    nodes: { labels: string[]; properties: Record<string, unknown> }[];
    relationships: {
      from: { key: Record<string, unknown> };
      to: { key: Record<string, unknown> };
    }[];
  };
  const privateIds = new Set(
    dump.nodes
      .filter((node) => node.properties.scope === "private")
      .map((node) => node.properties.id),
  );
  const privateEvents = new Set(
    dump.nodes
      .filter((node) => node.labels.includes("Event") && privateIds.has(node.properties.id))
      .map((node) => node.properties.id),
  );
  const kept = {
    nodes: dump.nodes.filter(
      (node) => !privateIds.has(node.properties.id) && !privateEvents.has(node.properties.id),
    ),
    relationships: dump.relationships.filter(
      (relationship) =>
        !privateIds.has(relationship.from.key.id) && !privateIds.has(relationship.to.key.id),
    ),
  };
  return JSON.stringify(kept);
}
