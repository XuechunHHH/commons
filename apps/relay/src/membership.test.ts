// Sync with membership rebuilt from the event log (LLD-05's MembershipLog):
// members announce their devices with proofs, an admin rotates the key to
// remove a member, the others open the new epoch's key from KeyRotated and
// release an event that arrived before it, and an invite bundle goes up and
// comes back through the relay.

import {
  createInvite,
  createNextManifest,
  type Event,
  eventId,
  formatHlc,
  openInviteBundle,
  parseEvent,
  parseInviteLink,
  proveDeviceKeys,
  rotateProjectKey,
} from "@commons/core";
import { fetchInviteBundle, sealForSync } from "@commons/core/sync";
import { MemoryProjectStorage, RelayProject } from "@commons/relay-core";
import {
  factEvent,
  memoryLink,
  newTeam,
  type TestDevice,
  type TestTeam,
  waitFor,
} from "@commons/relay-core/test-support";
import { describe, expect, it } from "vitest";
import { type SyncDevice, syncDevice } from "./test-support.js";

let counter = 0;

function event(team: TestTeam, who: TestDevice, kind: string, body: unknown): Event {
  counter += 1;
  return parseEvent({
    v: 1,
    kind,
    project: team.project,
    author: who.member,
    hlc: formatHlc({ ms: Date.now(), counter, member: who.member }),
    body,
  });
}

async function publish(
  team: TestTeam,
  device: SyncDevice,
  value: Event,
  epoch = 0,
  projectKey = team.projectKey,
): Promise<string> {
  const sealed = await sealForSync(value, {
    project: team.project,
    epoch,
    projectKey,
    signer: device.who.keys.sign,
  });
  await device.client.publish(value, sealed);
  return eventId(value);
}

describe("sync with membership from the event log", () => {
  it("rotates out a member, opens the new key from KeyRotated, and passes an invite through the relay", async () => {
    const team = await newTeam();
    const relay = await RelayProject.open(team.project, new MemoryProjectStorage());
    const link = memoryLink(relay);
    const devices: SyncDevice[] = [];
    for (const who of team.devices) {
      devices.push(
        await syncDevice(team, who, {
          relayUrl: "ws://memory.invalid",
          socket: link.factory,
          fromLog: true,
        }),
      );
    }
    const [ana, bo, cy] = devices as [SyncDevice, SyncDevice, SyncDevice];
    for (const device of devices) {
      await device.client.start();
    }
    await waitFor(() => devices.every((d) => d.client.status.state === "live"), 5_000, "live");

    // Each member announces its own device, with a proof of holding its key.
    for (const device of devices) {
      const keys = await proveDeviceKeys(team.project, device.who.member, device.who.keys);
      await publish(
        team,
        device,
        event(team, device.who, "MemberAdded", {
          member: device.who.member,
          name: device.who.name,
          device: keys,
        }),
      );
    }
    await waitFor(
      () => devices.every((d) => d.client.status.outbox === 0 && d.arrivals.size === 2),
      5_000,
      "member events",
    );
    for (const device of devices) {
      for (const other of team.devices) {
        expect(device.membership?.log.registry.memberOf(other.device)).toBe(other.member);
      }
    }

    // The admin removes cy: a new manifest for epoch 1 and a key sealed to ana and bo.
    const rotated = await rotateProjectKey({
      previous: team.genesis,
      contents: {
        admins: [team.devices[0].device],
        devices: [team.devices[0].device, team.devices[1].device],
        invites: [],
      },
      recipients: [ana, bo].map((d) => ({
        device: d.who.device,
        boxPublicKey: d.who.keys.box.publicKey,
      })),
      signer: team.devices[0].keys.sign,
    });
    await ana.client.publishManifest(rotated.manifest);
    await waitFor(() => relay.manifestVersion === 2, 5_000, "relay manifest");
    await waitFor(() => bo.membership?.chain.version === 2, 5_000, "bo's chain");
    cy.client.stop();

    // An epoch-1 fact reaches bo before the rotation that gives bo the key: it is held.
    const fact = factEvent(team, team.devices[0], "written in epoch 1");
    const factId = await publish(team, ana, fact, 1, rotated.projectKey);
    await waitFor(async () => (await bo.store.held()).includes(factId), 5_000, "held fact");
    expect(bo.arrivals.has(factId)).toBe(false);

    await publish(
      team,
      ana,
      event(team, team.devices[0], "KeyRotated", {
        epoch: 1,
        keyId: rotated.manifest.keyId,
        rotation: { ...rotated.rotation },
        manifest: { ...rotated.manifest },
      }),
    );
    await waitFor(() => bo.arrivals.has(factId), 5_000, "fact released by the new key");
    expect(await bo.store.held()).toEqual([]);
    expect(bo.membership?.projectKeyFor(1, rotated.manifest.keyId as string)).toEqual(
      rotated.projectKey,
    );
    expect(await bo.projector.dump()).toBe(await ana.projector.dump());

    // An invite for epoch 1: the bundle goes up with putInvite and comes back for a joiner.
    const now = Date.now();
    const invite = await createInvite({
      site: "https://commons.example",
      project: team.project,
      epoch: 1,
      projectKey: rotated.projectKey,
      members: [],
      now,
    });
    await ana.client.publishManifest(
      await createNextManifest(
        rotated.manifest,
        {
          admins: [team.devices[0].device],
          devices: [team.devices[0].device, team.devices[1].device],
          invites: [invite.manifestEntry],
        },
        team.devices[0].keys.sign,
      ),
    );
    await waitFor(() => relay.manifestVersion === 3, 5_000, "invite manifest");
    expect(await ana.client.putInvite(invite.bundle)).toBe(true);
    const link2 = await parseInviteLink(invite.link);
    const fetched = await fetchInviteBundle(
      "ws://memory.invalid",
      link2.project,
      invite.bundle.id,
      link.factory,
    );
    expect(fetched).toEqual(invite.bundle);
    const contents = await openInviteBundle({ bundle: fetched, ...link2, now });
    expect(contents.projectKey).toEqual(rotated.projectKey);
    expect(await bo.client.getInvite("A".repeat(43))).toBeNull();

    for (const device of devices) {
      device.client.stop();
    }
  });
});
