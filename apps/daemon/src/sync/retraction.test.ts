// A retraction that names the wrong kind for its target never deletes the
// target's key record, whichever arrives first, even when the device
// restarts in between: the file store keeps the retractions that wait for
// their target (#33). Core's intake decides them; the store only keeps them.

import {
  createProject,
  deviceIdOf,
  type Event,
  formatHlc,
  generateDeviceKeys,
  generateProjectKey,
  memberIdOf,
  Projector,
  parseEvent,
  relateNodeStore,
} from "@commons/core";
import { EventIntake, SyncMembership, sealForSync } from "@commons/core/sync";
import { Database } from "@relate/relate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { temporaryHome } from "../test-support.js";
import { FileSyncStore } from "./file-store.js";

const NOW = Date.UTC(2026, 11, 7, 12);

let dir: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  const made = await temporaryHome();
  cleanup = made.cleanup;
  dir = made.home.syncDir("retractions");
});

afterEach(() => cleanup());

// One admin device, its project, and a way to seal and take in events, with
// a graph that lives across the store's restarts as the .rl file would.
async function setup() {
  const keys = await generateDeviceKeys();
  const member = await memberIdOf(keys.sign.publicKey);
  const device = await deviceIdOf(keys.sign.publicKey);
  const { project, genesis } = await createProject(
    { admins: [device], devices: [device], invites: [] },
    keys.sign,
  );
  const projectKey = await generateProjectKey();
  const projector = await Projector.open(relateNodeStore(Database.open(":memory:").connect()), {
    project,
    creator: member,
  });
  const event = (kind: string, body: unknown, counter: number): Event =>
    parseEvent({
      v: 1,
      kind,
      project,
      author: member,
      hlc: formatHlc({ ms: NOW, counter, member }),
      body,
    });
  const seal = (value: Event) =>
    sealForSync(value, { project, epoch: 0, projectKey, signer: keys.sign });
  // A fresh store and intake over the same folder, as after a restart.
  const restart = async () => {
    const store = await FileSyncStore.open(dir);
    const membership = await SyncMembership.open({
      project,
      chain: [genesis],
      deviceKeys: keys,
      projectKeys: new Map([[0, projectKey]]),
    });
    const intake = new EventIntake({
      project,
      creator: member,
      sink: projector,
      store,
      membership,
    });
    return { store, intake };
  };
  const task = event("TaskCreated", { title: "Parser" }, 0);
  const sealedTask = await seal(task);
  const retraction = (targetKind: string, counter: number) =>
    seal(
      event(
        "Retracted",
        { target: sealedTask.envelope.eventId, targetKind, reason: "wrong" },
        counter,
      ),
    );
  return { restart, sealedTask, retraction, id: sealedTask.envelope.eventId };
}

describe("retractions that arrive before their target", () => {
  it("keep the target when the kind is wrong, across a restart", async () => {
    const { restart, sealedTask, retraction, id } = await setup();
    const first = await restart();
    await first.intake.receive([await retraction("FactAdded", 1)]);
    expect(await first.store.deferredRetractions(id)).toHaveLength(1);
    // Restart before the target arrives: the deferral is still there.
    const second = await restart();
    expect(await second.store.deferredRetractions(id)).toEqual([
      expect.objectContaining({ kind: "FactAdded" }),
    ]);
    await second.intake.receive([sealedTask]);
    expect((await second.store.get(id))?.keyRecord).toBeDefined();
    expect(await second.store.deferredRetractions(id)).toEqual([]);
    // And the settled state survives another restart.
    expect(await (await restart()).store.deferredRetractions(id)).toEqual([]);
  });

  it("delete the target's key record when the kind is right, across a restart", async () => {
    const { restart, sealedTask, retraction, id } = await setup();
    const first = await restart();
    await first.intake.receive([await retraction("TaskCreated", 1)]);
    const second = await restart();
    await second.intake.receive([sealedTask]);
    expect((await second.store.get(id))?.keyRecord).toBeUndefined();
    expect(await (await restart()).store.isRetracted(id)).toBe(true);
  });
});

describe("retractions that arrive after their target", () => {
  it("keep the target for a wrong kind and delete it for the right one, across a restart", async () => {
    const { restart, sealedTask, retraction, id } = await setup();
    const first = await restart();
    await first.intake.receive([sealedTask]);
    const second = await restart();
    await second.intake.receive([await retraction("FactAdded", 1)]);
    expect((await second.store.get(id))?.keyRecord).toBeDefined();
    const third = await restart();
    await third.intake.receive([await retraction("TaskCreated", 2)]);
    expect((await third.store.get(id))?.keyRecord).toBeUndefined();
  });
});
