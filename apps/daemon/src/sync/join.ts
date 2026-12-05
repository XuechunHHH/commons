// Creating a project with sync, and joining one by invite (LLD-05 "Invites").
//
// Create: `createProject` signs the first manifest, with this device as its
// admin and only device, and derives the project ID from it. A fresh epoch-0
// project key goes to keys.json, the manifest to the sync store, and the
// creator's MemberAdded, with a proof of the device's keys, to the outbox.
//
// Join: the device fetches the invite bundle from the relay, opens it with
// the secret from the link, and verifies the first manifest in it, whose
// hash is the project ID; the relay sends the rest of the chain. The
// creator is the member of the first manifest's signer, never the bundle's
// word for it. It keeps the invite's
// one-time key, connects with it, and publishes its MemberAdded, signed by
// that key and carrying a proof of its own keys. An admin's device then
// publishes the next manifest, which lists this device and drops the
// invite. ProjectSync sees that manifest, drops the invite key, and
// reconnects with the device key to catch up. If no admin is online in
// time, any later Commons process for the project finishes the join.

import { setTimeout as sleep } from "node:timers/promises";
import {
  CryptoFormatError,
  CryptoVerifyError,
  createProject,
  deviceIdOf,
  generateProjectKey,
  inviteBundleId,
  memberIdOf,
  openInviteBundle,
  parseInviteLink,
  proveDeviceKeys,
} from "@commons/core";
import {
  fetchInviteBundle,
  ManifestChain,
  projectPath,
  type SocketFactory,
} from "@commons/core/sync";
import type { CommonsHome } from "../home.js";
import { type DeviceIdentity, KeyFileIdentityStore } from "../identity.js";
import { type OpenProject, openProject } from "../open-project.js";
import { createProjectSettings, listProjects, type ProjectSettings } from "../project.js";
import { type Template, templateFromSettings } from "../template.js";
import { FileSyncStore } from "./file-store.js";
import {
  DEFAULT_RELAY_URL,
  type InviteProject,
  relayFromEnvironment,
  SyncError,
} from "./service.js";
import { wsSocketFactory } from "./socket.js";

/** How long `commons connect <link>` waits for an admin to let the device in, by default. */
export const DEFAULT_JOIN_WAIT_MS = 2 * 60 * 1000;

/** How long a joined device keeps syncing to catch up before `connect` returns. */
const CATCH_UP_QUIET_MS = 2_000;

/** The longest catch-up after joining. */
const MAX_CATCH_UP_MS = 30_000;

/** How long a join waits for the relay to send the manifest that lists its invite. */
const INVITE_MANIFEST_WAIT_MS = 15_000;

/** How long `relayAnswers` waits for the relay's first message. */
const RELAY_PROBE_MS = 5_000;

const POLL_MS = 100;

/**
 * The relay for a new project or a join: the flag, then COMMONS_RELAY, then
 * the hosted relay. The project's settings keep it, so every later process
 * uses the same one.
 */
export function chooseRelay(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return flag ?? relayFromEnvironment(env) ?? DEFAULT_RELAY_URL;
}

/**
 * Creates a project with sync: the first manifest, the project key, the
 * settings, and the creator's MemberAdded in the outbox. Nothing is sent
 * until a Commons process for the project connects.
 */
export async function createSyncedProject(options: {
  home: CommonsHome;
  identity: DeviceIdentity;
  name: string;
  goal: string;
  template: Template;
  /** The relay from --relay; `chooseRelay` picks one otherwise. The settings keep it. */
  relay?: string;
}): Promise<{ settings: ProjectSettings; opened: OpenProject }> {
  const { home, identity } = options;
  const { project, genesis } = await createProject(
    { admins: [identity.deviceId], devices: [identity.deviceId], invites: [] },
    identity.keys.sign,
  );
  const identities = new KeyFileIdentityStore(home);
  const keyId = await identities.saveProjectKey(project, 0, await generateProjectKey());
  const store = await FileSyncStore.open(home.syncDir(project));
  await store.appendManifest(genesis);
  const settings = await createProjectSettings(home, {
    id: project,
    name: options.name,
    goal: options.goal,
    creator: identity.memberId,
    template: options.template,
    sync: { relay: chooseRelay(options.relay), keys: [{ epoch: 0, keyId }] },
  });
  const opened = await openProject({ home, settings, identity });
  await opened.memory.addMember(
    identity.name,
    await proveDeviceKeys(project, identity.memberId, identity.keys),
  );
  opened.checkpoint();
  // The store stays open: Relate opens a file once per process.
  return { settings, opened };
}

/** What `joinProject` reports while it works, for the terminal. */
export type JoinProgress =
  | { step: "fetched"; name: string }
  | { step: "waiting" }
  | { step: "admitted" }
  | { step: "caught-up" };

/**
 * The result of a join: the project, whether an admin let this device in
 * yet, and the open project, which stays open because Relate opens a file
 * once per process.
 */
export type JoinResult = { settings: ProjectSettings; admitted: boolean; opened: OpenProject };

/**
 * Joins a project from an invite link. Returns once an admin let this device
 * in and it caught up, or after `waitMs` with `admitted: false`; the join
 * then finishes the next time a Commons process for the project runs.
 */
export async function joinProject(options: {
  home: CommonsHome;
  identity: DeviceIdentity;
  link: string;
  relay?: string;
  waitMs?: number;
  socket?: SocketFactory;
  now?: () => number;
  onProgress?: (progress: JoinProgress) => void;
}): Promise<JoinResult> {
  const { home, identity } = options;
  const now = options.now ?? Date.now;
  let link: { project: string; secret: Uint8Array };
  try {
    link = await parseInviteLink(options.link);
  } catch {
    throw new SyncError(
      "That is not a Commons invite link. It looks like https://<site>/#join=<project>.<secret>.",
    );
  }
  const identities = new KeyFileIdentityStore(home);
  if ((await listProjects(home)).includes(link.project)) {
    const pending = (await identities.loadInviteKey(link.project)) !== undefined;
    throw new SyncError(
      pending
        ? `This device is already joining project ${link.project} and waits for an admin to let it in. Run commons sync --project=${link.project} to finish.`
        : `This device is already in project ${link.project}.`,
    );
  }
  const relay = chooseRelay(options.relay);
  const socket = options.socket ?? wsSocketFactory;
  const bundle = await fetchInviteBundle(
    relay,
    link.project,
    await inviteBundleId(link.secret),
    socket,
  );
  if (bundle === null) {
    throw new SyncError(
      (await relayAnswers(relay, link.project, socket))
        ? `The relay at ${relay} has no open invite for this link. It was used already or has expired; ask for a new one. If the project uses its own relay, pass --relay.`
        : `Could not reach the relay at ${relay}. Check the network, or pass --relay.`,
    );
  }
  let contents: Awaited<ReturnType<typeof openInviteBundle>>;
  let shared: InviteProject;
  let creator: string;
  try {
    contents = await openInviteBundle({
      bundle,
      project: link.project,
      secret: link.secret,
      now: now(),
    });
    shared = readInviteProject(contents.members);
    // The chain must verify from its first manifest, whose hash is the project ID.
    const chain = await ManifestChain.fromChain(link.project, shared.manifests);
    // The creator may retract any event, so it comes from the verified first
    // manifest, never from the bundle's word.
    const genesis = chain.at(1);
    if (genesis === undefined) {
      throw new SyncError("The invite holds no manifest.");
    }
    creator = await memberIdOf(new Uint8Array(Buffer.from(genesis.signer, "base64url")));
    if (shared.creator !== creator) {
      throw new SyncError("The invite names a creator its first manifest does not.");
    }
  } catch (error) {
    if (error instanceof CryptoFormatError || error instanceof CryptoVerifyError) {
      throw new SyncError(
        "The invite does not open or does not verify. It may have expired or been changed; ask for a new one.",
      );
    }
    throw error;
  }
  const template = templateFromSettings(shared.template).template;
  options.onProgress?.({ step: "fetched", name: shared.name });

  const keys = [
    {
      epoch: contents.epoch,
      keyId: await identities.saveProjectKey(link.project, contents.epoch, contents.projectKey),
    },
  ];
  // Earlier epochs' keys, so this device can read the history before the last rotation.
  for (const { epoch, key } of shared.keys ?? []) {
    if (epoch < contents.epoch) {
      const bytes = new Uint8Array(Buffer.from(key, "base64url"));
      keys.push({ epoch, keyId: await identities.saveProjectKey(link.project, epoch, bytes) });
    }
  }
  await identities.saveInviteKey(link.project, {
    publicKey: contents.inviteKeys.publicKey,
    secretKey: contents.inviteKeys.secretKey,
  });
  const store = await FileSyncStore.open(home.syncDir(link.project));
  // A join that stopped before its settings were written left the manifests: keep one copy.
  if ((await store.manifests()).length === 0) {
    for (const manifest of shared.manifests) {
      await store.appendManifest(manifest);
    }
  }
  const settings = await createProjectSettings(home, {
    id: link.project,
    name: shared.name,
    goal: shared.goal,
    creator,
    template,
    sync: { relay, keys },
  });

  const opened = await openProject({ home, settings, identity, socket });
  const sync = opened.sync;
  if (sync === undefined) {
    throw new SyncError("The joined project has no sync settings.");
  }
  await sync.start();
  try {
    // The bundle holds only the first manifest: wait until the relay sent the
    // one that lists this invite, so the MemberAdded is sealed in its epoch.
    const inviteKey = await deviceIdOf(contents.inviteKeys.publicKey);
    await pollUntil(
      () => sync.membership.chain.latest.invites.some((entry) => entry.key === inviteKey),
      INVITE_MANIFEST_WAIT_MS,
    );
    await sync.ensureMemberAdded();
    opened.checkpoint();
    options.onProgress?.({ step: "waiting" });
    const admitted = await pollUntil(
      () => !sync.joining && sync.client.status.state === "live",
      options.waitMs ?? DEFAULT_JOIN_WAIT_MS,
    );
    if (!admitted) {
      return { settings, admitted: false, opened };
    }
    options.onProgress?.({ step: "admitted" });
    await catchUp(opened);
    options.onProgress?.({ step: "caught-up" });
    return { settings, admitted: true, opened };
  } finally {
    await sync.stop();
    opened.checkpoint();
  }
}

function readInviteProject(value: unknown): InviteProject {
  const record = value as Partial<InviteProject> | null;
  if (
    typeof record?.name !== "string" ||
    typeof record.goal !== "string" ||
    typeof record.creator !== "string" ||
    !Array.isArray(record.manifests)
  ) {
    throw new SyncError("The invite does not hold a Commons project.");
  }
  const keys = record.keys;
  if (
    keys !== undefined &&
    (!Array.isArray(keys) ||
      !keys.every(
        (entry) =>
          Number.isSafeInteger(entry?.epoch) && entry.epoch >= 0 && typeof entry.key === "string",
      ))
  ) {
    throw new SyncError("The invite does not hold a Commons project.");
  }
  return {
    name: record.name,
    goal: record.goal,
    creator: record.creator,
    template: record.template,
    manifests: record.manifests,
    ...(keys === undefined ? {} : { keys }),
  };
}

// Whether a relay answers for the project at all: its first message is a challenge.
function relayAnswers(relay: string, project: string, socket: SocketFactory): Promise<boolean> {
  return new Promise((resolve) => {
    const connection = socket(`${relay}${projectPath(project)}`);
    const finish = (answered: boolean) => {
      clearTimeout(timer);
      connection.onmessage = null;
      connection.onclose = null;
      connection.onerror = null;
      try {
        connection.close(CLOSE_NORMAL, "done");
      } catch {
        // Already closed.
      }
      resolve(answered);
    };
    const timer = setTimeout(() => finish(false), RELAY_PROBE_MS);
    connection.onmessage = () => finish(true);
    connection.onclose = () => finish(false);
    connection.onerror = () => finish(false);
  });
}

/** The WebSocket close code for a normal close. */
const CLOSE_NORMAL = 1000;

// Syncs until nothing new has arrived for a moment, so the new device starts
// with the project's history.
async function catchUp(opened: OpenProject): Promise<void> {
  const sync = opened.sync;
  if (sync === undefined) {
    return;
  }
  const deadline = Date.now() + MAX_CATCH_UP_MS;
  let count = (await sync.store.list()).length;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const next = (await sync.store.list()).length;
    if (next !== count || sync.client.status.outbox > 0) {
      count = next;
      quietSince = Date.now();
    } else if (Date.now() - quietSince >= CATCH_UP_QUIET_MS) {
      return;
    }
  }
}

/** Polls `check` until it holds, `timeoutMs` passes, or `signal` aborts. Resolves whether it held. */
export async function pollUntil(
  check: () => boolean,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline || signal?.aborted === true) {
      return false;
    }
    await sleep(POLL_MS);
  }
  return true;
}
