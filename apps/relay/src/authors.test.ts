// Authors are bound to the devices that sign for them. The attack: one
// member's device puts envelopes under 257 made-up author IDs, 16 buckets
// each. A relay that stores them answers every later device with a `need`
// longer than MAX_BUCKETS, which clients refuse to parse, so no device can
// sync the project again. The relay must refuse made-up authors, and a
// device must refuse an envelope its signer may not write.

import { eventId, eventIdText, generateDeviceKeys, memberIdOf, sealEnvelope } from "@commons/core";
import { BUCKETS_PER_AUTHOR, MAX_BUCKETS } from "@commons/core/sync";
import { MemoryProjectStorage, RelayProject } from "@commons/relay-core";
import {
  factEvent,
  memoryLink,
  newTeam,
  rawClient,
  sealFor,
  waitFor,
} from "@commons/relay-core/test-support";
import { describe, expect, it } from "vitest";
import { syncDevice } from "./test-support.js";

const MADE_UP_AUTHORS = MAX_BUCKETS / BUCKETS_PER_AUTHOR + 1;
const HEX = "0123456789abcdef";
const UTF8 = new TextEncoder();

describe("authors bound to devices", () => {
  it(`refuses ${MADE_UP_AUTHORS} made-up authors, so a fresh device can still sync`, async () => {
    const team = await newTeam();
    const relay = await RelayProject.open(team.project, new MemoryProjectStorage(), {
      limits: { projectBurst: 100_000, connectionBurst: 100_000 },
    });
    const attacker = await rawClient(relay);
    await attacker.send({ type: "manifest", signed: { ...team.genesis } });
    await attacker.hello(team.devices[1]);
    let accepted = 0;
    for (let a = 0; a < MADE_UP_AUTHORS; a += 1) {
      const author = await memberIdOf((await generateDeviceKeys()).sign.publicKey);
      const batch = [];
      for (const prefix of HEX) {
        // The relay cannot see inside, so any bytes and any event ID will do.
        batch.push(
          await sealEnvelope({
            eventBytes: UTF8.encode(`{"junk":${a}}`),
            eventId: `${prefix}${a.toString(16).padStart(63, "0")}`,
            project: team.project,
            epoch: 0,
            author,
            signer: team.devices[1].keys.sign,
            projectKey: team.projectKey,
          }),
        );
      }
      const before = attacker.of("ack").length;
      await attacker.send({
        type: "put",
        envelopes: batch.map((item) => ({ ...item.envelope })),
        keyRecords: batch.map((item) => ({ ...item.keyRecord })),
      });
      accepted += attacker
        .of("ack")
        .slice(before)
        .reduce((sum, ack) => sum + ack.eventIds.length, 0);
    }
    expect(accepted).toBe(0);

    // An honest write still goes through, and a fresh device catches up.
    const honest = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "real"));
    const ana = await rawClient(relay);
    await ana.hello(team.devices[0]);
    await ana.send({
      type: "put",
      envelopes: [{ ...honest.envelope }],
      keyRecords: [{ ...honest.keyRecord }],
    });
    const link = memoryLink(relay);
    const cy = await syncDevice(team, team.devices[2], {
      relayUrl: "ws://memory.invalid",
      socket: link.factory,
    });
    await cy.client.start();
    await waitFor(() => cy.client.status.state === "live", 10_000, "a fresh device goes live");
    await waitFor(() => cy.arrivals.size === 1, 5_000, "the honest write");
    cy.client.stop();
  });

  it("refuses, and does not hold, an envelope a known device signed for another member", async () => {
    const team = await newTeam();
    const relay = await RelayProject.open(team.project, new MemoryProjectStorage());
    const link = memoryLink(relay);
    const cy = await syncDevice(team, team.devices[2], {
      relayUrl: "ws://memory.invalid",
      socket: link.factory,
      fromLog: true,
    });
    await cy.client.start();
    await waitFor(() => cy.client.status.state === "live", 5_000, "live");
    // bo's device seals a valid event that names ana as its author. ana is a
    // member, so the relay forwards it; the device must refuse it.
    const forged = factEvent(team, team.devices[0], "says ana");
    const sealed = await sealEnvelope({
      eventBytes: UTF8.encode(eventIdText(forged)),
      eventId: await eventId(forged),
      project: team.project,
      epoch: 0,
      author: team.devices[0].member,
      signer: team.devices[1].keys.sign,
      projectKey: team.projectKey,
    });
    const bo = await rawClient(relay);
    await bo.hello(team.devices[1]);
    await bo.send({
      type: "put",
      envelopes: [{ ...sealed.envelope }],
      keyRecords: [{ ...sealed.keyRecord }],
    });
    await waitFor(async () => (await cy.store.refusals()).length === 1, 5_000, "refused");
    expect(await cy.store.held()).toEqual([]);
    expect(cy.arrivals.size).toBe(0);
    cy.client.stop();
  });
});
