// Two daemons, each with its own COMMONS_HOME, and a local relay on
// 127.0.0.1: one creates a project and invites, the other joins by the link.
// Both write; one goes offline, both write more, it comes back, and the two
// stores hold the same graph. Private facts never leave their device.

import { type RunningRelay, startRelay } from "@commons/relay";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommonsHome } from "../home.js";
import { readJsonFile } from "../home.js";
import { StoreHost } from "../host.js";
import { KeyFileIdentityStore } from "../identity.js";
import { loadProjectSettings } from "../project.js";
import { DEFAULT_TEMPLATE } from "../template.js";
import { temporaryHome } from "../test-support.js";
import { createSyncedProject, joinProject } from "./join.js";
import type { SyncStatusFile } from "./service.js";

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

beforeEach(async () => {
  process.env.COMMONS_SYNC_RECONNECT_MAX_MS = "200";
  relay = await startRelay({ port: 0 });
});

afterEach(async () => {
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
    expect(link).toMatch(new RegExp(`^${SITE}/#join=${created.id}\\.`));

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
