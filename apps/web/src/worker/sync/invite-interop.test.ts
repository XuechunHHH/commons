// An invite made by either app opens in the other. The daemon's own invite
// code makes a link and bundle, and the web app's payload reader reads what
// the bundle holds; and the web app's payload, sealed the same way, reads in
// the daemon. If either side changes the payload alone, this fails.

import {
  createInvite,
  createProject,
  deviceIdOf,
  generateDeviceKeys,
  generateProjectKey,
  type JsonValue,
  memberIdOf,
  openInviteBundle,
  parseInviteLink,
} from "@commons/core";
import { FEATURE_WORK_TEMPLATE } from "@commons/core/work";
import { createProjectInvite, readInviteProject } from "@commons-memory/cli/invite";
import { describe, expect, it } from "vitest";
import { DEFAULT_SITE_URL } from "../../shared/relay";
import { invitePayload, readInvitePayload } from "./projectSync";

const NOW = Date.UTC(2026, 11, 7, 12);

async function newProject() {
  const device = await generateDeviceKeys();
  const creator = await memberIdOf(device.sign.publicKey);
  const id = await deviceIdOf(device.sign.publicKey);
  const { project, genesis } = await createProject(
    { admins: [id], devices: [id], invites: [] },
    device.sign,
  );
  return { creator, project, genesis, projectKey: await generateProjectKey() };
}

// What the receiving app does with a link and the relay's bundle.
async function open(created: Awaited<ReturnType<typeof createInvite>>) {
  const link = await parseInviteLink(created.link);
  return openInviteBundle({ bundle: created.bundle, ...link, now: NOW });
}

describe("an invite from the daemon", () => {
  it("opens in the web app, with the project's name, goal, creator, template, and first manifest", async () => {
    const { creator, project, genesis, projectKey } = await newProject();
    // What `commons invite` does, with the daemon's settings shape: a whole template.
    const created = await createProjectInvite({
      site: DEFAULT_SITE_URL,
      project: {
        id: project,
        name: "Billing rewrite",
        goal: "",
        creator,
        template: FEATURE_WORK_TEMPLATE,
      },
      manifests: [genesis],
      epoch: 0,
      projectKey,
      now: NOW,
    });
    expect(created.link.startsWith(`${DEFAULT_SITE_URL}/app/#join=`)).toBe(true);
    const contents = await open(created);
    expect(readInvitePayload(contents.members)).toEqual({
      details: { creator, name: "Billing rewrite", goal: null, template: FEATURE_WORK_TEMPLATE.id },
      manifests: [JSON.parse(JSON.stringify(genesis))],
    });
  });
});

describe("an invite from the web app", () => {
  it("opens in the daemon, with the project's name, goal, creator, template, and chain", async () => {
    const { creator, project, genesis, projectKey } = await newProject();
    // What the web app's ProjectSync.invite seals: its payload, with a template by ID.
    const payload = invitePayload(
      { creator, name: "Billing rewrite", goal: null, template: FEATURE_WORK_TEMPLATE.id },
      [genesis],
    );
    const created = await createInvite({
      site: DEFAULT_SITE_URL,
      project,
      epoch: 0,
      projectKey,
      members: JSON.parse(JSON.stringify(payload)) as JsonValue,
      now: NOW,
    });
    const read = readInviteProject((await open(created)).members);
    expect(read).toMatchObject({ name: "Billing rewrite", goal: "", creator });
    expect((read.template as { id?: string }).id).toBe(FEATURE_WORK_TEMPLATE.id);
    expect(read.manifests).toEqual([JSON.parse(JSON.stringify(genesis))]);
  });
});
