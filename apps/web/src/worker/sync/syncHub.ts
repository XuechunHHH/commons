// Every synced project's sync on this device: their keys, their persisted
// sync stores, and their relay connections. The service asks the hub to open
// sync when it opens a synced project, to make a new synced project, to make
// or redeem an invite, and to export or import a sealed `.commons` file.

import {
  canonicalJson,
  createProject,
  type DeviceKeys,
  deviceIdOf,
  generateProjectKey,
  inviteBundleId,
  type JsonValue,
  openInviteBundle,
  parseInviteLink,
  projectKeyId,
  projectKeySecretName,
  proveDeviceKeys,
  type SecretStore,
  type SigningKeyPair,
  saveProjectKey,
} from "@commons/core";
import { exportEventLog, importEventLog } from "@commons/core/snapshots";
import type { SnapshotStorage } from "@commons/core/storage";
import { fetchInviteBundle, ManifestChain, type SocketFactory } from "@commons/core/sync";
import type { Notice, ProjectSyncView } from "../../shared/protocol";
import { RELAY_BLOCKED_MESSAGE } from "../../shared/relay";
import { type ProjectStore, WriteError } from "../project";
import type { ProjectRecord } from "../registry";
import { type InviteDetails, InviteError, ProjectSync, readInvitePayload } from "./projectSync";
import { SnapshotSyncStore, type StateFile } from "./syncStore";

export { DEFAULT_RELAY_URL } from "../../shared/relay";
export { InviteError } from "./projectSync";

/** The key epoch every project starts in. Removing a member (key rotation) is not in the web app yet. */
export const FIRST_EPOCH = 0;

/** The secret a joining device keeps its invite key under, until an admin lets it in. */
export const inviteKeySecret = (project: string) => `invite-key/${project}`;

/** Where one project's sync store lives: its snapshot storage and its state file. */
export type SyncPlace = { storage: SnapshotStorage; state: StateFile };

/** What the hub needs from the worker. */
export type SyncHubDeps = {
  secrets: SecretStore;
  /** The sync store's place for a project's store name. */
  syncPlace(storeName: string): Promise<SyncPlace>;
  relayUrl(): string;
  /** Whether this build's policy lets the worker reach `relayUrl()`. */
  relayAllowed(): boolean;
  paused(): boolean;
  notify(notice: Notice): void;
  socket?: SocketFactory;
  now(): number;
  device: DeviceKeys;
  member: string;
  reconnectMaxMs?: number;
};

/** A brand-new synced project: its derived id and the store it needs filled. */
export type NewSyncedProject = { id: string };

/** What a redeemed invite gives the joining device; no details when it is already a member. */
export type Joined = { id: string; details: InviteDetails | null };

/** The hub. */
export class SyncHub {
  readonly #deps: SyncHubDeps;
  readonly #syncs = new Map<string, ProjectSync>();
  readonly #stores = new Map<string, SnapshotSyncStore>();
  // Projects whose sync couldn't open, with the reason.
  readonly #failed = new Map<string, string>();
  // Projects whose sync didn't start because the saved relay isn't allowed.
  readonly #blocked = new Set<string>();
  // Joining projects whose invite-signed MemberAdded is written, waiting to reach the relay.
  readonly #joinWritten = new Set<string>();

  constructor(deps: SyncHubDeps) {
    this.#deps = deps;
  }

  async #store(storeName: string): Promise<SnapshotSyncStore> {
    let store = this.#stores.get(storeName);
    if (store === undefined) {
      const place = await this.#deps.syncPlace(storeName);
      store = await SnapshotSyncStore.open(place.storage, place.state);
      this.#stores.set(storeName, store);
    }
    return store;
  }

  /** Every project key this device holds for `project`, by epoch, for the epochs its chain names. */
  async #projectKeys(project: string, chain: readonly unknown[]): Promise<Map<number, Uint8Array>> {
    const keys = new Map<number, Uint8Array>();
    const epochs = new Set([FIRST_EPOCH]);
    for (const manifest of chain) {
      const epoch = (manifest as { epoch?: unknown }).epoch;
      if (typeof epoch === "number") {
        epochs.add(epoch);
      }
    }
    for (const epoch of epochs) {
      const key = await this.#deps.secrets.get(epochKeySecret(project, epoch));
      if (key !== undefined) {
        keys.set(epoch, key);
      }
    }
    return keys;
  }

  async #saveKey(project: string, epoch: number, key: Uint8Array): Promise<void> {
    // Core's key store, plus a lookup by epoch, so opening a project needs no key id.
    await saveProjectKey(
      this.#deps.secrets,
      project,
      epoch,
      await projectKeyId(project, epoch, key),
      key,
    );
    await this.#deps.secrets.put(epochKeySecret(project, epoch), key);
  }

  /**
   * Makes a new synced project: a first manifest that lists this device as
   * its admin, and a fresh project key. Returns the project's derived id.
   */
  async create(storeNameOf: (project: string) => Promise<string>): Promise<NewSyncedProject> {
    const device = this.#deps.device;
    const id = await deviceIdOf(device.sign.publicKey);
    const { project, genesis } = await createProject(
      { admins: [id], devices: [id], invites: [] },
      device.sign,
    );
    await this.#saveKey(project, FIRST_EPOCH, await generateProjectKey());
    const store = await this.#store(await storeNameOf(project));
    await store.appendManifest(genesis);
    return { id: project };
  }

  /**
   * Redeems an invite link: fetches its bundle from the relay, opens it with
   * the secret from the link, and keeps the project key, the manifest chain,
   * and the one-time invite key. The service then opens the project, and its
   * first write, this device's MemberAdded, is signed by the invite key.
   */
  async redeem(
    link: string,
    storeNameOf: (project: string) => Promise<string>,
    /** `member`: on this device and let in; `waiting`: here but not let in yet; `new`: not here. */
    standing: (project: string) => Promise<"member" | "waiting" | "new">,
  ): Promise<Joined> {
    if (!this.#deps.relayAllowed()) {
      throw new InviteError(RELAY_BLOCKED_MESSAGE);
    }
    let parsed: { project: string; secret: Uint8Array };
    try {
      parsed = await parseInviteLink(link);
    } catch {
      throw new InviteError("That isn't a Commons invite link.");
    }
    const before = await standing(parsed.project);
    if (before === "member") {
      // Already a member here: nothing is fetched or stored, and the invite stays unspent.
      return { id: parsed.project, details: null };
    }
    const bundle = await fetchInviteBundle(
      this.#deps.relayUrl(),
      parsed.project,
      await inviteBundleId(parsed.secret),
      ...(this.#deps.socket === undefined ? [] : [this.#deps.socket]),
    );
    if (bundle === null) {
      throw new InviteError(
        "This invite has been used, has expired, or the relay can't be reached right now.",
      );
    }
    let contents: Awaited<ReturnType<typeof openInviteBundle>>;
    try {
      contents = await openInviteBundle({ bundle, ...parsed, now: this.#deps.now() });
    } catch {
      throw new InviteError("This invite can't be opened. Ask for a new link.");
    }
    const payload = readInvitePayload(contents.members);
    if (payload === null) {
      throw new InviteError("This invite is from another version of Commons.");
    }
    try {
      await ManifestChain.fromChain(parsed.project, payload.manifests);
    } catch {
      throw new InviteError("This invite can't be opened. Ask for a new link.");
    }
    const storeName = await storeNameOf(parsed.project);
    if (before === "waiting") {
      // A device already here keeps its keys and chain unless the invite
      // matches them, so a forged bundle can't swap in another project key.
      const mismatch = rejoinMismatch({
        held: await this.#deps.secrets.get(epochKeySecret(parsed.project, contents.epoch)),
        projectKey: contents.projectKey,
        epoch: contents.epoch,
        keyId: contents.keyId,
        stored: await (await this.#store(storeName)).manifests(),
        offered: payload.manifests,
      });
      if (mismatch) {
        throw new InviteError("This invite doesn't match the project in this browser.");
      }
    }
    // Everything is checked; only now does anything get stored. A storage
    // failure partway leaves nothing behind for a project new to this device.
    try {
      await this.#saveKey(parsed.project, contents.epoch, contents.projectKey);
      await this.#deps.secrets.put(
        inviteKeySecret(parsed.project),
        new Uint8Array([...contents.inviteKeys.publicKey, ...contents.inviteKeys.secretKey]),
      );
      const store = await this.#store(storeName);
      if ((await store.manifests()).length === 0) {
        // One write, so a failure can't leave part of the chain behind.
        await store.appendManifests(payload.manifests);
      }
    } catch (error) {
      if (before === "new") {
        // Exactly what this redeem wrote, whatever epoch the invite is for.
        await Promise.all([
          projectKeyId(parsed.project, contents.epoch, contents.projectKey).then(async (keyId) =>
            this.#deps.secrets.delete(
              await projectKeySecretName(parsed.project, contents.epoch, keyId),
            ),
          ),
          this.#deps.secrets.delete(epochKeySecret(parsed.project, contents.epoch)),
          this.#deps.secrets.delete(inviteKeySecret(parsed.project)),
        ]).catch(() => undefined);
        this.#stores.delete(storeName);
      }
      throw error;
    }
    return { id: parsed.project, details: payload.details };
  }

  /**
   * Forgets a project that failed to be added: its keys and its cached sync
   * store. The service deletes the store's files.
   */
  async forget(project: string, storeName: string): Promise<void> {
    this.close(project);
    const chain = (await this.#stores.get(storeName)?.manifests()) ?? [];
    this.#stores.delete(storeName);
    for (const [epoch, key] of await this.#projectKeys(project, chain)) {
      await this.#deps.secrets.delete(
        await projectKeySecretName(project, epoch, await projectKeyId(project, epoch, key)),
      );
      await this.#deps.secrets.delete(epochKeySecret(project, epoch));
    }
    await this.#deps.secrets.delete(inviteKeySecret(project));
  }

  async #inviteKeys(project: string): Promise<SigningKeyPair | undefined> {
    const bytes = await this.#deps.secrets.get(inviteKeySecret(project));
    if (bytes === undefined) {
      return undefined;
    }
    return {
      publicKey: bytes.slice(0, PUBLIC_KEY_BYTES),
      secretKey: bytes.slice(PUBLIC_KEY_BYTES),
    };
  }

  /**
   * Opens sync for a synced project that the service just opened, and
   * starts it unless sync is paused. While joining, writes this device's
   * MemberAdded with the invite key first.
   */
  async open(record: ProjectRecord, store: ProjectStore, storeName: string, myName: string) {
    // A sync this replaces stops first, so no second client stays connected.
    this.close(record.id);
    if (!this.#deps.relayAllowed()) {
      // Fail closed: never switch to another relay on the person's behalf.
      this.#blocked.add(record.id);
      store.publisher = async () => {
        throw new WriteError(RELAY_BLOCKED_MESSAGE);
      };
      this.#deps.notify({
        kind: "sync",
        project: record.id,
        status: this.view(record.id) as ProjectSyncView,
      });
      return undefined;
    }
    this.#blocked.delete(record.id);
    const syncStore = await this.#store(storeName);
    const inviteKeys = await this.#inviteKeys(record.id);
    const sync = await ProjectSync.open({
      project: record.id,
      creator: record.creator,
      device: this.#deps.device,
      member: this.#deps.member,
      store: syncStore,
      sink: store.projector,
      graph: store.store,
      projectKeys: await this.#projectKeys(record.id, await syncStore.manifests()),
      relayUrl: this.#deps.relayUrl(),
      ...(this.#deps.socket === undefined ? {} : { socket: this.#deps.socket }),
      ...(inviteKeys === undefined ? {} : { inviteKeys }),
      ...(this.#deps.reconnectMaxMs === undefined
        ? {}
        : { reconnectMaxMs: this.#deps.reconnectMaxMs }),
      now: this.#deps.now,
      onReceive: () => {
        store.invalidate();
        this.#deps.notify({ kind: "changed", project: record.id, at: this.#deps.now() });
      },
      onStatus: () => {
        this.#deps.notify({ kind: "sync", project: record.id, status: sync.view() });
        if (
          this.#joinWritten.has(record.id) &&
          sync.flushed &&
          this.#syncs.get(record.id) === sync
        ) {
          this.#joinWritten.delete(record.id);
          void this.#finishJoin(record.id, sync);
        }
      },
    });
    this.#syncs.set(record.id, sync);
    // Opening replayed the stored envelopes, which may have filled the graph.
    store.invalidate();
    store.publisher = (event) => sync.publish(event);
    if (!this.#deps.paused()) {
      await sync.start();
    } else {
      sync.pause();
    }
    if (inviteKeys !== undefined) {
      // A joining device's first write is its own MemberAdded, signed by the
      // invite. After a reload it may already be written, and only waiting.
      // It is written once per invite: a device that waited and got a new
      // link writes a new one, naming the new invite.
      const invite = await deviceIdOf(inviteKeys.publicKey);
      if (!(await this.#wroteMemberAdded(store, invite))) {
        // Core counts an invite spend only when the event names the invite key that signed it.
        await store.write("MemberAdded", {
          ...(await this.ownMemberAdded(record.id, myName)),
          invite,
        });
      }
      this.#joinWritten.add(record.id);
    }
    return sync;
  }

  // Whether this device's MemberAdded naming `invite` is in the graph.
  async #wroteMemberAdded(store: ProjectStore, invite: string): Promise<boolean> {
    const rows = await store.store.run(
      "MATCH (e:Event {kind: 'MemberAdded'}) RETURN e.json AS json",
      {},
    );
    return rows.some((row) => {
      const body = (
        JSON.parse(String(row.json)) as { body?: { member?: unknown; invite?: unknown } }
      ).body;
      return body?.member === this.#deps.member && body.invite === invite;
    });
  }

  /**
   * Whether this device is listed in the project's latest manifest: a full
   * member, not one still joining or waiting to be let in.
   */
  async listed(project: string, storeName: string): Promise<boolean> {
    const sync = this.#syncs.get(project);
    if (sync !== undefined) {
      return !sync.joiningOrWaiting;
    }
    const chain = await (await this.#store(storeName)).manifests();
    const latest = chain[chain.length - 1] as { devices?: unknown } | undefined;
    const devices = Array.isArray(latest?.devices) ? latest.devices : [];
    return devices.includes(await deviceIdOf(this.#deps.device.sign.publicKey));
  }

  // Once the invite-signed MemberAdded reached the relay: forget the invite
  // key, and connect with this device's own key.
  async #finishJoin(project: string, sync: ProjectSync): Promise<void> {
    try {
      await sync.finishJoin();
    } catch {
      // The invite key is kept, so the next open tries the switch again.
      sync.noteError(
        "This browser couldn't finish joining the project. Reload the page to try again.",
      );
      return;
    }
    try {
      await this.#deps.secrets.delete(inviteKeySecret(project));
    } catch {
      // The switch worked; only the spent invite key is left. The next open
      // sees this device listed and forgets it then.
      sync.noteError(
        "This browser joined, but couldn't clear its used invite. Reload the page to finish.",
      );
    }
  }

  /** The announcement a new synced project's creator writes first. */
  async ownMemberAdded(project: string, name: string) {
    return {
      member: this.#deps.member,
      name,
      device: await proveDeviceKeys(project, this.#deps.member, this.#deps.device),
    };
  }

  /** Records that a project's sync couldn't open, so its status says so. */
  failed(project: string, error: unknown): void {
    this.#failed.set(project, error instanceof Error ? error.message : String(error));
    this.#deps.notify({ kind: "sync", project, status: this.view(project) as ProjectSyncView });
  }

  /** Stops a project's sync, when its store closes. */
  close(project: string): void {
    this.#failed.delete(project);
    this.#blocked.delete(project);
    this.#syncs.get(project)?.stop();
    this.#syncs.delete(project);
  }

  /** The projects whose sync is open. */
  openProjects(): string[] {
    return [...this.#syncs.keys()];
  }

  /** Stops every project's sync, when the service stops. */
  closeAll(): string[] {
    const projects = [...this.#syncs.keys()];
    for (const project of projects) {
      this.close(project);
    }
    return projects;
  }

  view(project: string): ProjectSyncView | null {
    if (this.#blocked.has(project)) {
      return {
        state: "relay-blocked",
        outbox: 0,
        syncedAt: null,
        relayUrl: this.#deps.relayUrl(),
        lastError: null,
      };
    }
    const failure = this.#failed.get(project);
    if (failure !== undefined) {
      return {
        state: "stopped",
        outbox: 0,
        syncedAt: null,
        relayUrl: this.#deps.relayUrl(),
        lastError: failure,
      };
    }
    return this.#syncs.get(project)?.view() ?? null;
  }

  canInvite(project: string): boolean {
    return this.#syncs.get(project)?.isAdmin === true;
  }

  async invite(project: string, site: string, details: InviteDetails) {
    if (this.#blocked.has(project)) {
      throw new InviteError(RELAY_BLOCKED_MESSAGE);
    }
    const sync = this.#syncs.get(project);
    if (sync === undefined) {
      throw new InviteError("Only synced projects can be shared. This one lives on this device.");
    }
    if (!sync.isAdmin) {
      throw new InviteError("Only the project's admins can invite people.");
    }
    return sync.invite(site, details);
  }

  async setPaused(paused: boolean): Promise<void> {
    await Promise.all(
      [...this.#syncs.values()].map(async (sync) => {
        if (paused) {
          sync.pause();
        } else {
          await sync.resume();
        }
      }),
    );
  }

  /** The sealed `.commons` event log of a synced project (LLD-06). */
  async export(project: string, storeName: string): Promise<Uint8Array> {
    const store = await this.#store(storeName);
    return exportEventLog(store.storage, project);
  }

  /**
   * Merges a sealed `.commons` file into a synced project this device is a
   * member of. Every record's signature, author, and key are checked first.
   */
  async import(
    bytes: Uint8Array,
    record: ProjectRecord,
    store: ProjectStore,
    storeName: string,
  ): Promise<number> {
    const sync = this.#syncs.get(record.id);
    if (sync === undefined) {
      throw new InviteError("Open the project with its invite link first, then import its file.");
    }
    const syncStore = await this.#store(storeName);
    const result = await importEventLog({
      bytes,
      project: record.id,
      creator: record.creator,
      projectKeyFor: (epoch, keyId) => sync.membership.projectKeyFor(epoch, keyId),
      isAuthorDevice: (author, device, epoch) => sync.membership.authorize(author, device, epoch),
      target: store.projector,
      storage: syncStore.storage,
    });
    store.invalidate();
    return result.outcomes.filter((outcome) => outcome.status === "applied").length;
  }
}

/**
 * Whether a new invite for a project this device already holds disagrees
 * with what it holds: the offered chain must start with the stored one, and
 * the invite's project key must equal the key held for its epoch, or, for an
 * epoch with no key here yet, carry the key ID that epoch's manifest names.
 */
export function rejoinMismatch(input: {
  held: Uint8Array | undefined;
  projectKey: Uint8Array;
  epoch: number;
  keyId: string;
  stored: readonly unknown[];
  offered: readonly unknown[];
}): boolean {
  const same = (a: unknown, b: unknown) =>
    canonicalJson(a as JsonValue) === canonicalJson(b as JsonValue);
  if (
    input.offered.length < input.stored.length ||
    !input.stored.every((manifest, index) => same(manifest, input.offered[index]))
  ) {
    return true;
  }
  if (input.held !== undefined) {
    return (
      input.held.length !== input.projectKey.length ||
      !input.held.every((byte, index) => byte === input.projectKey[index])
    );
  }
  return !input.offered.some((manifest) => {
    const m = manifest as { epoch?: unknown; keyId?: unknown };
    return m.epoch === input.epoch && m.keyId === input.keyId;
  });
}

/** The length of an Ed25519 public key, which the stored invite key starts with. */
const PUBLIC_KEY_BYTES = 32;

/** The secret a project's key for one epoch is also kept under, so opening needs no key id. */
export const epochKeySecret = (project: string, epoch: number) => `epoch-key/${project}/${epoch}`;
