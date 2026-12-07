// An invite made by `commons invite` opens in the browser: the daemon's own
// invite code makes the link and bundle, and the web app's payload reader
// reads what the bundle holds. If either side changes the payload alone,
// this fails.

import {
  createProject,
  deviceIdOf,
  generateDeviceKeys,
  generateProjectKey,
  memberIdOf,
  openInviteBundle,
  parseInviteLink,
} from "@commons/core";
import { FEATURE_WORK_TEMPLATE } from "@commons/core/work";
import { createProjectInvite } from "@commons-memory/cli/invite";
import { describe, expect, it } from "vitest";
import { readInvitePayload } from "./projectSync";

describe("an invite from the daemon", () => {
  it("opens in the web app, with the project's name, goal, creator, template, and first manifest", async () => {
    const device = await generateDeviceKeys();
    const creator = await memberIdOf(device.sign.publicKey);
    const id = await deviceIdOf(device.sign.publicKey);
    const { project, genesis } = await createProject(
      { admins: [id], devices: [id], invites: [] },
      device.sign,
    );
    const now = Date.UTC(2026, 11, 7, 12);
    // What `commons invite` does, with the daemon's settings shape: a whole template.
    const invite = await createProjectInvite({
      site: "https://commons-memory.pages.dev",
      project: {
        id: project,
        name: "Billing rewrite",
        goal: "",
        creator,
        template: FEATURE_WORK_TEMPLATE,
      },
      manifests: [genesis],
      epoch: 0,
      projectKey: await generateProjectKey(),
      now,
    });
    expect(invite.link.startsWith("https://commons-memory.pages.dev/app/#join=")).toBe(true);

    // What the web app does with the link and the relay's bundle.
    const link = await parseInviteLink(invite.link);
    const contents = await openInviteBundle({ bundle: invite.bundle, ...link, now });
    expect(readInvitePayload(contents.members)).toEqual({
      details: {
        creator,
        name: "Billing rewrite",
        goal: null,
        template: FEATURE_WORK_TEMPLATE.id,
      },
      manifests: [JSON.parse(JSON.stringify(genesis))],
    });
  });
});
