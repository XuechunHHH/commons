// Helpers shared by the daemon tests. Excluded from the build.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommonsHome } from "./home.js";
import type { DeviceIdentity } from "./identity.js";
import { type OpenProject, openProject } from "./open-project.js";
import type { ProjectSettings } from "./project.js";
import { DEFAULT_TEMPLATE } from "./template.js";

/** The project the tests use. */
export const TEST_PROJECT_ID = "billing-rewrite";

/** 2026-12-04T12:00:00Z, the tests' "now". */
export const TEST_NOW = Date.UTC(2026, 11, 4, 12);

/**
 * The identity of tests that use projects without sync. Its keys are zeros:
 * nothing signs or seals with them. Sync tests use `newTestIdentity`.
 */
export const TEST_IDENTITY: DeviceIdentity = {
  memberId: "ana-device",
  deviceId: "ana-device",
  name: "Ana",
  keys: {
    sign: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(64) },
    box: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) },
  },
};

export const TEST_SETTINGS: ProjectSettings = {
  id: TEST_PROJECT_ID,
  name: "Billing rewrite",
  goal: "Move invoicing to Stripe by January",
  creator: TEST_IDENTITY.memberId,
  template: DEFAULT_TEMPLATE,
};

/** A temporary Commons folder, removed by the returned cleanup function. */
export async function temporaryHome(): Promise<{
  home: CommonsHome;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "commons-"));
  const home = new CommonsHome(join(root, "home"));
  await home.ensure();
  return { home, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** A project on a fresh in-memory store, with a clock that advances 1 ms per read. */
export async function openTestProject(
  options: { now?: () => number; home?: CommonsHome; settings?: ProjectSettings } = {},
): Promise<OpenProject> {
  let tick = TEST_NOW;
  const now = options.now ?? (() => tick++);
  const project = await openProject({
    home: options.home ?? new CommonsHome("/nonexistent"),
    settings: options.settings ?? TEST_SETTINGS,
    identity: TEST_IDENTITY,
    file: ":memory:",
    now,
  });
  await project.memory.addMember(TEST_IDENTITY.name);
  return project;
}
