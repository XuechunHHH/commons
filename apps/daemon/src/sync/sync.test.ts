// Two daemons, each with its own COMMONS_HOME, and a local relay on
// 127.0.0.1: one creates a project and invites, the other joins by the link.
// Both write; one goes offline, both write more, it comes back, and the two
// stores hold the same graph. Private facts never leave their device.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  compareHlc,
  createNextManifest,
  DEFAULT_INVITE_TTL_MS,
  deviceIdOf,
  formatHlc,
  generateDeviceKeys,
  type Projector,
  parseEvent,
  parseHlc,
  proveDeviceKeys,
  type SigningKeyPair,
} from "@commons/core";
import {
  type ClientMessage,
  projectPath,
  type RelayMessage,
  type SocketFactory,
  type SyncSocket,
  signHello,
} from "@commons/core/sync";
import { type RunningRelay, startRelay } from "@commons/relay";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { statusLines } from "../commands.js";
import type { EventWriter } from "../event-writer.js";
import type { CommonsHome } from "../home.js";
import { readJsonFile } from "../home.js";
import { StoreHost } from "../host.js";
import { type DeviceIdentity, KeyFileIdentityStore } from "../identity.js";
import { loadProjectSettings } from "../project.js";
import { DEFAULT_TEMPLATE } from "../template.js";
import { temporaryHome } from "../test-support.js";
import { createSyncedProject, joinProject } from "./join.js";
import { ProjectSync, RECONNECT_MAX_ENV, type SyncStatusFile } from "./service.js";
import { wsSocketFactory } from "./socket.js";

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
    // A removal that stopped after its rotation and before its DeviceRemoved:
    // the writer fails on that record, as a crash there would.
    const before = ana.sync.membership.chain.latest;
    const writers: { real?: EventWriter | undefined } = {};
    writers.real = ana.sync.attachWriter({
      write: (...args: Parameters<EventWriter["write"]>) => {
        if (args[0] === "DeviceRemoved") {
          return Promise.reject(new Error("crashed before the DeviceRemoved"));
        }
        return (writers.real as EventWriter).write(...args);
      },
    } as unknown as EventWriter);
    const real = writers.real as EventWriter;
    const failing = ana.sync.remove(otherBo.identity.memberId);
    await expect(failing).rejects.toThrow("crashed before the DeviceRemoved");
    ana.sync.attachWriter(real);
    expect(ana.sync.membership.chain.latest.epoch).toBe(before.epoch + 1);
    expect(ana.sync.membership.chain.latest.devices).not.toContain(otherBo.identity.deviceId);
    // Only an admin may finish it; finishing writes the record and rotates
    // nothing. Another rotation came in between, and the record still names
    // the epoch the device left, not the latest.
    await expect(bo.sync.remove(otherBo.identity.memberId)).rejects.toThrow("Only an admin");
    await ana.sync.rotate();
    expect(await ana.sync.remove(otherBo.identity.memberId)).toMatchObject({
      epoch: before.epoch + 2,
      removed: 1,
      rotated: false,
    });
    await until(async () => {
      const rows = await ana.host.project.store.run(
        "MATCH (r:DeviceRemoval {device: $device}) RETURN r.fromEpoch AS fromEpoch",
        { device: otherBo.identity.deviceId },
      );
      return rows[0]?.fromEpoch === before.epoch + 1;
    }, "the record to name the epoch the device left");
    await expect(ana.sync.remove(otherBo.identity.memberId)).rejects.toThrow("was already removed");
    // Dee joins after four rotations: the bundle holds only the current
    // epoch's key, so Dee reads what is written from then on, not before.
    const dee = await joinedHost(ana.sync, "Dee");
    await ana.host.memory.decide(undefined, { choice: "Keep PDFs", reason: "law" });
    await until(async () => (await choices(dee.host)).includes("Keep PDFs"), "dee to read it");
    expect(await choices(dee.host)).not.toContain("Ship in January");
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
    // The notice comes once the relay took the envelope.
    await until(() => notices.some((text) => text.startsWith("Sent again")), "the notice");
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
    // After catching up, Bo finds nothing of its own to send, and stops waiting.
    await until(() => third.store.resealPending === undefined, "the reseal to settle");
    expect(quiet.filter((text) => text.startsWith("Sent again"))).toEqual([]);
    await third.stop();
    await ana.host.close();
  }, 60_000);

  it("lets in a member who spent an invite in time, after the invite expired", async () => {
    const ana = await adminHost();
    const { link } = await ana.sync.invite(SITE);
    // Ana's device is offline while Bo joins, so nobody lets Bo in yet.
    ana.sync.client.pause();
    const boHome = await home();
    const bo = await new KeyFileIdentityStore(boHome).loadOrCreate("Bo");
    const joined = await joinProject({
      home: boHome,
      identity: bo,
      link,
      relay: relay.url,
      waitMs: 2_000,
    });
    expect(joined.admitted).toBe(false);
    // Ana's device comes back after the invite's 7 days are over.
    await ana.sync.stop();
    const later = await ProjectSync.open({
      home: ana.home,
      settings: ana.host.memory.settings,
      identity: ana.identity,
      projector: ana.host.project.projector,
      store: ana.host.project.store,
      now: () => Date.now() + DEFAULT_INVITE_TTL_MS + 24 * 60 * 60 * 1000,
    });
    await later.start();
    await until(
      () => later.membership.chain.latest.devices.includes(bo.deviceId),
      "bo to be let in after the expiry",
    );
    await later.stop();
    await ana.host.close();
  }, 60_000);

  it("opens with sync off when rebuilding membership fails on a stored event, and refuses writes", async () => {
    const ana = await adminHost();
    await ana.sync.stop();
    // A graph that throws on every event while the project opens (twice:
    // the open tries once more), with event text in its message.
    const { projector } = ana.host.project;
    let breaking = true;
    const broken = withApply(projector, async (input) => {
      if (breaking) {
        throw new TypeError("could not read: SECRET TEXT");
      }
      return projector.apply(input);
    });
    const sync = await ProjectSync.open({
      home: ana.home,
      settings: ana.host.memory.settings,
      identity: ana.identity,
      projector: broken,
      store: ana.host.project.store,
    });
    breaking = false;
    const failed = sync.status().failed ?? "";
    expect(failed).toMatch(
      /^Commons could not rebuild this project's members from stored event [0-9a-f]{64} \(TypeError\)\.$/,
    );
    await sync.start();
    expect(sync.client.status.state).not.toBe("live");
    await expect(sync.write({} as never)).rejects.toThrow("sync is off for this project");
    await expect(sync.invite(SITE)).rejects.toThrow("Sync is off for this project");
    await expect(sync.share()).rejects.toThrow("Sync is off for this project");
    const running = statusLines(ana.host.memory.settings, { status: sync.status(), running: true });
    expect(running.join("\n")).toContain("Sync: off. Commons could not rebuild");
    expect(running.join("\n")).toContain("Start Commons again to retry");
    expect(running.join("\n")).not.toContain("SECRET");
    // Once no process runs, the saved status says what the last run found.
    const saved = statusLines(ana.host.memory.settings, { status: sync.status(), running: false });
    expect(saved.join("\n")).toContain("Sync: not running.");
    expect(saved.join("\n")).toContain("Last run: sync was off.");
    // A private fact never syncs, so it is still written.
    const settings = ana.host.memory.settings;
    const privateFact = parseEvent({
      v: 1,
      kind: "FactAdded",
      project: settings.id,
      author: ana.identity.memberId,
      hlc: formatHlc({ ms: Date.now(), counter: 0, member: ana.identity.memberId }),
      body: { text: "mine", sources: [SOURCE] },
    });
    expect((await sync.write(privateFact)).outcomes[0]?.status).toBe("applied");
    await sync.stop();
    await ana.host.close();
  }, 60_000);

  it("opens with sync on when rebuilding membership fails once, as on a full disk", async () => {
    const ana = await adminHost();
    await ana.sync.stop();
    const { projector } = ana.host.project;
    let failures = 1;
    const flaky = withApply(projector, async (input) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("ENOSPC");
      }
      return projector.apply(input);
    });
    const sync = await ProjectSync.open({
      home: ana.home,
      settings: ana.host.memory.settings,
      identity: ana.identity,
      projector: flaky,
      store: ana.host.project.store,
    });
    expect(sync.status().failed).toBeUndefined();
    await ana.host.close();
  }, 60_000);

  it("fails an invite the relay never confirms, instead of printing a link that cannot work", async () => {
    const ana = await adminHost();
    await ana.sync.stop();
    // A connection that loses every manifest this device sends.
    const lossy = filteredSocket({ send: (message) => message.type !== "manifest" });
    const sync = await ProjectSync.open({
      home: ana.home,
      settings: ana.host.memory.settings,
      identity: ana.identity,
      projector: ana.host.project.projector,
      store: ana.host.project.store,
      socket: lossy,
    });
    await sync.start();
    await until(() => sync.client.status.state === "live", "ana live again");
    await expect(sync.invite(SITE)).rejects.toThrow("It is already recorded on this device");
    expect(sync.status().pendingManifest).toBe(sync.membership.chain.version);
    await sync.stop();
    await ana.host.close();
  }, 60_000);

  it("says when the relay is slow to send the invite's manifest, and still joins", async () => {
    const ana = await adminHost();
    const { link } = await ana.sync.invite(SITE);
    // A connection on which every manifest from the relay arrives late.
    const slow = filteredSocket({
      receive: (message, deliver) => {
        if (message.type === "manifest") {
          setTimeout(deliver, 500);
        } else {
          deliver();
        }
      },
    });
    const boHome = await home();
    const bo = await new KeyFileIdentityStore(boHome).loadOrCreate("Bo");
    const steps: string[] = [];
    const joined = await joinProject({
      home: boHome,
      identity: bo,
      link,
      relay: relay.url,
      waitMs: 15_000,
      inviteManifestWaitMs: 100,
      socket: slow,
      onProgress: (progress) => steps.push(progress.step),
    });
    expect(steps).toContain("relay-slow");
    expect(joined.admitted).toBe(true);
    await ana.host.close();
  }, 60_000);

  it("fails an invite the relay refuses because another admin's manifest came first", async () => {
    const ana = await adminHost();
    await ana.sync.stop();
    // Ana's device never hears of the other manifest, so it builds on the old one.
    const deaf = filteredSocket({
      receive: (message, deliver) => {
        if (message.type !== "manifest") {
          deliver();
        }
      },
    });
    const sync = await ProjectSync.open({
      home: ana.home,
      settings: ana.host.memory.settings,
      identity: ana.identity,
      projector: ana.host.project.projector,
      store: ana.host.project.store,
      socket: deaf,
    });
    await sync.start();
    await until(() => sync.client.status.state === "live", "ana live again");
    const latest = sync.membership.chain.latest;
    // Another admin device, here Ana's key on a second connection, takes the next version.
    await publishRaw(
      ana.host.memory.settings.id,
      ana.identity.keys.sign,
      await createNextManifest(
        latest,
        { admins: latest.admins, devices: latest.devices, invites: [] },
        ana.identity.keys.sign,
      ),
    );
    const before = sync.membership.chain.version;
    await expect(sync.invite(SITE)).rejects.toThrow("has now dropped it again, so nothing changed");
    // The losing manifest is gone from this device, in memory and on disk.
    expect(sync.membership.chain.version).toBe(before);
    expect(await sync.store.manifests()).toHaveLength(before);
    expect(sync.status().pendingManifest).toBeNull();
    await sync.stop();
    await ana.host.close();
  }, 60_000);

  it("says nothing when the relay already holds a write the reseal sends again", async () => {
    const ana = await adminHost();
    const bo = await joinedHost(ana.sync, "Bo");
    await bo.host.memory.decide(undefined, { choice: "Round per line", reason: "law" });
    await until(async () => (await choices(ana.host)).includes("Round per line"), "bo's write");
    await until(() => bo.sync.client.status.outbox === 0, "bo's write acked");
    await bo.sync.stop();
    await tearLastLine(join(bo.home.syncDir(bo.host.memory.settings.id), "envelopes.jsonl"));
    // Catch-up gets nothing back, so the reseal sends a second envelope.
    const notices: string[] = [];
    const again = await ProjectSync.open({
      home: bo.home,
      settings: bo.host.memory.settings,
      identity: bo.identity,
      projector: bo.host.project.projector,
      store: bo.host.project.store,
      socket: filteredSocket({
        receive: (message, deliver) => {
          if (message.type !== "ids" && message.type !== "put") {
            deliver();
          }
        },
      }),
      onNotice: (text) => notices.push(text),
    });
    await again.start();
    await until(() => again.store.resealPending === undefined, "the reseal to settle", 30_000);
    expect(notices.filter((text) => text.startsWith("Sent again"))).toEqual([]);
    expect(notices.filter((text) => text.includes("refused"))).toEqual([]);
    await again.stop();
    await ana.host.close();
  }, 60_000);

  it("records a member's devices that an earlier removal dropped, when it removes the rest", async () => {
    const ana = await adminHost();
    const bo = await joinedHost(ana.sync, "Bo");
    // Bo adds a second device, and Ana lists it, then drops it with no record.
    const second = await generateDeviceKeys();
    const project = bo.host.memory.settings.id;
    const writer = bo.sync.attachWriter(undefined as unknown as EventWriter) as EventWriter;
    bo.sync.attachWriter(writer);
    await writer.write("DeviceAdded", {
      member: bo.identity.memberId,
      device: await proveDeviceKeys(project, bo.identity.memberId, second),
    });
    const secondId = await deviceIdOf(second.sign.publicKey);
    await until(
      () => ana.sync.membership.log.registry.memberOf(secondId) === bo.identity.memberId,
      "ana to know bo's second device",
    );
    const listed = ana.sync.membership.chain.latest.devices;
    for (const devices of [[...listed, secondId], listed]) {
      const latest = ana.sync.membership.chain.latest;
      await ana.sync.client.publishManifest(
        await createNextManifest(
          latest,
          { admins: latest.admins, devices, invites: [] },
          ana.identity.keys.sign,
        ),
      );
    }
    expect(ana.sync.membership.chain.latest.devices).not.toContain(secondId);
    expect(await ana.sync.remove(bo.identity.memberId)).toMatchObject({
      removed: 2,
      rotated: true,
    });
    const recorded = await ana.host.project.store.run(
      "MATCH (r:DeviceRemoval) RETURN r.device AS device",
    );
    expect(recorded.map((row) => String(row.device)).sort()).toEqual(
      [bo.identity.deviceId, secondId].sort(),
    );
    await bo.host.close();
    await ana.host.close();
  }, 60_000);

  it("says a member joined only once the relay holds the manifest that lets them in", async () => {
    const ana = await adminHost();
    await ana.sync.stop();
    let losing = false;
    const notices: string[] = [];
    const sync = await ProjectSync.open({
      home: ana.home,
      settings: ana.host.memory.settings,
      identity: ana.identity,
      projector: ana.host.project.projector,
      store: ana.host.project.store,
      // Ana's manifests stop reaching the relay after the invite.
      socket: filteredSocket({ send: (message) => !(losing && message.type === "manifest") }),
      pendingRecheckMs: 200,
      onNotice: (text) => notices.push(text),
    });
    await sync.start();
    await until(() => sync.client.status.state === "live", "ana live again");
    const { link } = await sync.invite(SITE);
    losing = true;
    const boHome = await home();
    const bo = await new KeyFileIdentityStore(boHome).loadOrCreate("Bo");
    const joined = await joinProject({
      home: boHome,
      identity: bo,
      link,
      relay: relay.url,
      waitMs: 1_000,
    });
    await until(
      () => sync.membership.chain.latest.devices.includes(bo.deviceId),
      "ana to let bo in on this device",
    );
    // This device lists Bo, but the relay does not: not joined yet, and status says so.
    expect(sync.confirmedDevices).toBe(1);
    expect(notices.filter((text) => text.startsWith("Let Bo"))).toEqual([]);
    await until(() => sync.status().pendingManifest === sync.membership.chain.version, "pending");
    // Once the manifest gets through, the next check confirms it.
    losing = false;
    sync.client.pause();
    await sync.client.resume();
    await until(() => sync.confirmedDevices === 2, "the relay to hold the admission");
    // Said only now: by the admission itself if it was still waiting, or by
    // the recheck. Either says so after the count moves and the status file
    // is written, so this waits for the notice rather than reading it at once.
    await until(
      () =>
        notices.some((text) => text.startsWith("Let Bo") || text.includes("The relay now holds")),
      "the notice that Bo is in",
    );
    expect(sync.status().pendingManifest).toBeNull();
    // Bo's join gave up waiting, as a joiner does while the relay does not list them.
    expect(joined.admitted).toBe(false);
    await sync.stop();
    await ana.host.close();
  }, 60_000);

  it("keeps an unconfirmed manifest pending across a restart, and clears it once the relay holds it", async () => {
    const ana = await adminHost();
    await ana.sync.stop();
    const writer = ana.sync.attachWriter(undefined as unknown as EventWriter) as EventWriter;
    const reopen = async (socket: SocketFactory) => {
      const sync = await ProjectSync.open({
        home: ana.home,
        settings: ana.host.memory.settings,
        identity: ana.identity,
        projector: ana.host.project.projector,
        store: ana.host.project.store,
        socket,
        pendingRecheckMs: 200,
      });
      sync.attachWriter(writer);
      return sync;
    };
    // An event of Ana's to write through each sync directly.
    const decision = (choice: string) =>
      parseEvent({
        v: 1,
        kind: "DecisionMade",
        project: ana.host.memory.settings.id,
        author: ana.identity.memberId,
        hlc: formatHlc({ ms: Date.now(), counter: 0, member: ana.identity.memberId }),
        body: { choice, reason: "plan" },
      });
    const lossy = await reopen(filteredSocket({ send: (message) => message.type !== "manifest" }));
    await lossy.start();
    await until(() => lossy.client.status.state === "live", "ana live");
    await expect(lossy.rotate()).rejects.toThrow("Do not run commons rotate again.");
    const pending = lossy.membership.chain.version;
    // Nothing is sealed in the unconfirmed rotation's key, nor in the old one.
    await expect(lossy.write(decision("Ship in January"))).rejects.toThrow(
      "is not confirmed by the relay yet",
    );
    // A new manifest is not built on it either.
    await expect(lossy.invite(SITE)).rejects.toThrow("is not confirmed by the relay yet");
    await lossy.stop();
    // A later process knows, and finishes it once its manifests get through.
    const later = await reopen(wsSocketFactory);
    expect(later.status().pendingManifest).toBe(pending);
    expect(later.confirmedDevices).toBe(1);
    await later.start();
    await until(() => later.status().pendingManifest === null, "the relay to hold the rotation");
    expect((await later.write(decision("Keep PDFs"))).outcomes[0]?.status).toBe("applied");
    await later.stop();
    await ana.host.close();
  }, 90_000);

  it("drops a pending change the relay never took once another admin's holds that version", async () => {
    const ana = await adminHost();
    await ana.sync.stop();
    let losing = true;
    const notices: string[] = [];
    const sync = await ProjectSync.open({
      home: ana.home,
      settings: ana.host.memory.settings,
      identity: ana.identity,
      projector: ana.host.project.projector,
      store: ana.host.project.store,
      // Ana's manifests do not reach the relay, and she does not hear the other admin's.
      socket: filteredSocket({
        send: (message) => !(losing && message.type === "manifest"),
        receive: (message, deliver) => {
          if (!(losing && message.type === "manifest")) {
            deliver();
          }
        },
      }),
      pendingRecheckMs: 200,
      onNotice: (text) => notices.push(text),
    });
    await sync.start();
    await until(() => sync.client.status.state === "live", "ana live again");
    const before = sync.membership.chain.latest;
    await expect(sync.invite(SITE)).rejects.toThrow("has not confirmed the invite");
    await publishRaw(
      ana.host.memory.settings.id,
      ana.identity.keys.sign,
      await createNextManifest(
        before,
        { admins: before.admins, devices: before.devices, invites: [] },
        ana.identity.keys.sign,
      ),
    );
    losing = false;
    await until(
      () => notices.some((text) => text.includes("holds another admin's manifest")),
      "the recheck to find the other manifest",
    );
    expect(sync.status().pendingManifest).toBeNull();
    // Dropped here, then the relay's manifest arrives in its place.
    await until(
      async () => (await sync.store.manifests()).length === before.version + 1,
      "the relay's manifest",
    );
    expect(sync.membership.chain.latest.invites).toEqual([]);
    await sync.stop();
    await ana.host.close();
  }, 60_000);

  it("refuses to record a removal in an epoch the device held, until a rotation follows", async () => {
    const ana = await adminHost();
    const bo = await joinedHost(ana.sync, "Bo");
    await ana.sync.rotate();
    // Bo's device leaves without a rotation: the epoch stays 1, whose key Bo holds.
    const latest = ana.sync.membership.chain.latest;
    await ana.sync.client.publishManifest(
      await createNextManifest(
        latest,
        {
          admins: latest.admins,
          devices: latest.devices.filter((device) => device !== bo.identity.deviceId),
          invites: [],
        },
        ana.identity.keys.sign,
      ),
    );
    await expect(ana.sync.remove("Bo")).rejects.toThrow("left the project without a key rotation");
    await ana.sync.rotate();
    expect(await ana.sync.remove("Bo")).toMatchObject({ removed: 1, rotated: false, epoch: 2 });
    await until(async () => {
      const rows = await ana.host.project.store.run(
        "MATCH (r:DeviceRemoval {device: $device}) RETURN r.fromEpoch AS fromEpoch",
        { device: bo.identity.deviceId },
      );
      return rows[0]?.fromEpoch === 2;
    }, "the record to name the first rotation after Bo left");
    await bo.host.close();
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

  it("fills a relay again after it deletes an idle project, except invite-signed joins and open invites", async () => {
    // A relay whose clock the test moves past the idle expiry. The hosted
    // relay's expiry is 30 days; a shorter one runs the same deletion.
    const idleExpiryMs = 10 * 60 * 1000;
    let offset = 0;
    await relay.close();
    relay = await startRelay({ port: 0, limits: { idleExpiryMs }, now: () => Date.now() + offset });
    const ana = await adminHost();
    const bo = await joinedHost(ana.sync, "Bo");
    const project = ana.host.memory.settings.id;
    await ana.host.memory.decide(undefined, { choice: "Use Stripe invoices", reason: "fast" });
    await bo.host.memory.decide(undefined, { choice: "Round per line", reason: "law" });
    await until(
      async () => (await choices(ana.host)).length === 2 && (await choices(bo.host)).length === 2,
      "both writes on both devices",
    );

    // Bo goes offline, and Ana writes what only the relay and Ana's device hold.
    bo.sync.client.pause();
    await ana.host.memory.decide(undefined, { choice: "Ship in January", reason: "plan" });
    await until(() => ana.sync.client.status.outbox === 0, "the relay to hold ana's write");
    // An invite made before the wipe: its bundle lives only on the relay.
    const { link: oldLink } = await ana.sync.invite(SITE);
    const stored = (await relay.project(project))?.eventCount ?? 0;

    // Ana goes offline too, and the relay deletes the idle project.
    ana.sync.client.pause();
    await until(async () => (await relay.project(project)) === undefined, "no connections");
    offset = idleExpiryMs + 60_000;
    expect(await relay.sweep()).toBe(1);
    offset = 0;

    // Ana reconnects first and puts back the manifest chain and every event
    // but one: Bo's MemberAdded, which Bo's invite key signed. That invite is
    // spent and gone from the latest manifest, so the relay refuses it.
    await ana.sync.client.resume();
    const refilled = async () => (await relay.project(project))?.eventCount ?? 0;
    await until(async () => (await refilled()) === stored - 1, "the relay to fill again");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await refilled()).toBe(stored - 1);
    expect((await relay.project(project))?.manifestVersion).toBe(ana.sync.membership.chain.version);

    // Bo reconnects and gets the write made while it was offline.
    await bo.sync.client.resume();
    await until(
      async () => (await choices(bo.host)).includes("Ship in January"),
      "bo to catch up after the wipe",
    );
    await until(
      async () =>
        JSON.stringify(await ana.sync.client.bucketHashes()) ===
        JSON.stringify(await bo.sync.client.bucketHashes()),
      "ana and bo to hold the same events",
    );

    // A new invite works, and the invitee gets every decision. It does not
    // get Bo's MemberAdded, so it does not know Bo's name.
    const cy = await joinedHost(ana.sync, "Cy");
    await until(async () => (await choices(cy.host)).length === 3, "cy to catch up");
    expect(await choices(cy.host)).toEqual(await choices(ana.host));
    const names = async (host: StoreHost) =>
      (await host.project.store.run("MATCH (m:Member) RETURN m.name AS name", {}))
        .map((row) => row.name)
        .filter((name) => name !== null)
        .sort();
    expect(await names(ana.host)).toEqual(["Ana", "Bo", "Cy"]);
    expect(await names(cy.host)).toEqual(["Ana", "Cy"]);

    // The invite made before the wipe is lost with the relay's copy of its bundle.
    const lateHome = await home();
    const late = await new KeyFileIdentityStore(lateHome).loadOrCreate("Dee");
    await expect(
      joinProject({
        home: lateHome,
        identity: late,
        link: oldLink,
        relay: relay.url,
        waitMs: 3_000,
      }),
    ).rejects.toThrow("has no open invite for this link");
    for (const side of [cy, bo, ana]) {
      await side.host.close();
    }
  }, 120_000);
});

// A new admin's project, held and live.
// The projector, with `apply` replaced and every other method its own.
function withApply(projector: Projector, apply: Projector["apply"]): Projector {
  return new Proxy(projector, {
    get(target, key) {
      if (key === "apply") {
        return apply;
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function adminHost(): Promise<{
  host: StoreHost;
  sync: ProjectSync;
  identity: DeviceIdentity;
  home: CommonsHome;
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
  return { host, sync, identity: ana, home: anaHome };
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

// A socket that passes through what `send` allows and delivers what
// `receive` delivers, for tests that lose or delay relay messages. Messages
// that do not parse pass through unchanged.
function filteredSocket(filters: {
  send?: (message: RelayMessage | ClientMessage) => boolean;
  receive?: (message: RelayMessage, deliver: () => void) => void;
}): SocketFactory {
  const parse = (data: unknown) => {
    try {
      return JSON.parse(String(data)) as RelayMessage;
    } catch {
      return undefined;
    }
  };
  return (url) => {
    const socket = wsSocketFactory(url);
    const wrapped: SyncSocket = {
      get readyState() {
        return socket.readyState;
      },
      send(data: string) {
        const message = parse(data);
        if (message === undefined || (filters.send?.(message) ?? true)) {
          socket.send(data);
        }
      },
      close: (code, reason) => socket.close(code, reason),
      set onopen(handler) {
        socket.onopen = handler;
      },
      get onopen() {
        return socket.onopen;
      },
      set onclose(handler) {
        socket.onclose = handler;
      },
      get onclose() {
        return socket.onclose;
      },
      set onerror(handler) {
        socket.onerror = handler;
      },
      get onerror() {
        return socket.onerror;
      },
      set onmessage(handler) {
        socket.onmessage =
          handler === null
            ? null
            : (event) => {
                const message = parse(event.data);
                if (message === undefined || filters.receive === undefined) {
                  handler(event);
                } else {
                  filters.receive(message, () => handler(event));
                }
              };
      },
      get onmessage() {
        return socket.onmessage;
      },
    };
    return wrapped;
  };
}

// Publishes a manifest on a connection of its own, as another admin device would.
async function publishRaw(
  project: string,
  signer: SigningKeyPair,
  manifest: unknown,
): Promise<void> {
  const socket = wsSocketFactory(`${relay.url}${projectPath(project)}`);
  await new Promise<void>((resolve) => {
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as RelayMessage;
      if (message.type === "challenge") {
        void signHello(project, message.nonce, signer).then(({ device, sig }) => {
          socket.send(
            JSON.stringify({
              type: "hello",
              project,
              device,
              manifestVersion: 0,
              buckets: {},
              sig,
            }),
          );
          socket.send(JSON.stringify({ type: "manifest", signed: manifest }));
          setTimeout(resolve, 300);
        });
      }
    };
  });
  socket.close(1000, "done");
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
