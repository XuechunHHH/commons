// RelayGate.check awaits between its first look at the manifest lists and
// the moment it accepts. These tests hold the check at that await with a
// wrapped `envelopeHash`, land a manifest update, then let the check finish,
// so they prove the check looks at the lists again after the await.

import { describe, expect, it, vi } from "vitest";
import {
  newMember,
  newProject,
  sealTestEvent,
  type TestMember,
  type TestProject,
} from "./crypto.test-support.js";
import { createInvite, openInviteBundle, parseInviteLink } from "./invite.js";
import { createNextManifest, RelayGate, type RelayManifest } from "./manifest.js";

const hold: { release?: (() => void) | undefined; held?: (() => void) | undefined } = {};

vi.mock("./envelope.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./envelope.js")>();
  return {
    ...original,
    envelopeHash: async (value: unknown) => {
      if (hold.held !== undefined) {
        const held = hold.held;
        hold.held = undefined;
        await new Promise<void>((resolve) => {
          hold.release = resolve;
          held();
        });
      }
      return original.envelopeHash(value);
    },
  };
});

const NOW = 1_800_000_000_000;

/** Runs `check`, and once it reaches the hash, runs `during` before letting it go on. */
async function checkWithUpdate(
  gate: RelayGate,
  envelope: unknown,
  now: number,
  during: () => Promise<void>,
) {
  const reached = new Promise<void>((resolve) => {
    hold.held = resolve;
  });
  const checking = gate.check(envelope, now);
  await reached;
  await during();
  hold.release?.();
  return checking;
}

function next(previous: RelayManifest, admin: TestMember, contents: Partial<RelayManifest>) {
  return createNextManifest(
    previous,
    {
      admins: contents.admins ?? previous.admins,
      devices: contents.devices ?? previous.devices,
      invites: contents.invites ?? previous.invites,
    },
    admin.keys.sign,
  );
}

describe("RelayGate.check against a manifest update", () => {
  it("refuses a device the update removed while the check waited", async () => {
    const ana = await newMember();
    const bob = await newMember();
    const p = await newProject(ana, [bob]);
    const gate = await RelayGate.create(p.project, p.genesis);
    const fromBob = await sealTestEvent(p, 0, bob.memberId, bob.keys.sign, { n: 1 });
    const v2 = await next(p.genesis, ana, { devices: [ana.deviceId] });
    const result = await checkWithUpdate(gate, fromBob.envelope, NOW, () => gate.update(v2));
    expect(result).toEqual({ accepted: false, reason: "signer is not in the manifest" });
  });

  it("refuses an invite the update dropped while the check waited, and does not spend it", async () => {
    const p: TestProject = await newProject();
    const invite = await createInvite({
      site: "https://commons.example",
      project: p.project,
      epoch: 0,
      projectKey: p.keys.get(0) as Uint8Array,
      members: [],
      now: NOW,
    });
    const gate = await RelayGate.create(p.project, p.genesis);
    await gate.update(await next(p.genesis, p.admin, { invites: [invite.manifestEntry] }));
    const { project, secret } = await parseInviteLink(invite.link);
    const contents = await openInviteBundle({ bundle: invite.bundle, secret, project, now: NOW });
    const joiner = await newMember();
    const join = await sealTestEvent(p, 0, joiner.memberId, contents.inviteKeys, {
      type: "MemberAdded",
    });
    const v3 = await next(gate.manifest, p.admin, { invites: [] });
    const result = await checkWithUpdate(gate, join.envelope, NOW + 1, () => gate.update(v3));
    expect(result).toEqual({ accepted: false, reason: "signer is not in the manifest" });
    expect(gate.spentInvites).toEqual([]);
  });
});
