// Sync for one project in the process that holds its store (LLD-04, "On each
// device"). It ties core's pieces together:
//
// - FileSyncStore keeps envelopes, the outbox, held events, tombstones, the
//   manifest chain, and the invite ledger on disk.
// - SyncMembership is rebuilt at start from the chain and from every stored
//   envelope, replayed through an intake into the Projector (which skips what
//   it already holds), so who may sign is the same after a restart, and an
//   envelope stored before a crash still reaches the graph.
// - EventIntake applies what arrives to the Projector, and SyncClient talks
//   to the relay. A person's write is sealed as an envelope and published.
//   An agent's write waits on this device until the person shares it, and a
//   private fact never leaves the device.
// - An admin's device lets a new member in: for each open invite whose
//   winning MemberAdded it holds, with a device its membership log accepted,
//   it publishes the next manifest, with the device listed and the invite
//   removed. Manifest work runs one piece at a time.
// - The state, the last sync time, and the outbox size go to status.json for
//   `commons status`.

import {
  type ApplyResult,
  createInvite,
  createNextManifest,
  type Event,
  eventId,
  GRAPH_LABELS,
  type GraphStore,
  type JsonValue,
  type Projector,
  parseEvent,
  type RelayManifest,
  type SigningKeyPair,
} from "@commons/core";
import {
  EventIntake,
  isSyncable,
  MemorySyncStore,
  type SocketFactory,
  SyncClient,
  SyncMembership,
  type SyncState,
  sealForSync,
} from "@commons/core/sync";
import { terminalSafe } from "../acp/render.js";
import type { CommonsHome } from "../home.js";
import { writePrivateJson } from "../home.js";
import type { DeviceIdentity } from "../identity.js";
import { KeyFileIdentityStore } from "../identity.js";
import type { ProjectSettings } from "../project.js";
import { FileSyncStore, type PersistentInviteLedger } from "./file-store.js";
import { wsSocketFactory } from "./socket.js";

/** The hosted relay, used unless `--relay`, the project's settings, or COMMONS_RELAY names another. */
export const DEFAULT_RELAY_URL = "wss://commons-relay.commons-memory.workers.dev";

/** The environment variable that names a relay for every project on this device. */
export const RELAY_ENV = "COMMONS_RELAY";

/** The environment variable that caps the reconnect wait, in ms. Tests set it low. */
export const RECONNECT_MAX_ENV = "COMMONS_SYNC_RECONNECT_MAX_MS";

/** How often the sync state is written to status.json while sync runs. */
const STATUS_INTERVAL_MS = 1_000;

/** The relay a project syncs through: an override, then its settings, then the hosted relay. */
export function relayUrlOf(
  settings: ProjectSettings,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env[RELAY_ENV] ?? settings.sync?.relay ?? DEFAULT_RELAY_URL;
}

/** What an invite bundle carries besides the project key: what the new device needs to open the project. */
export type InviteProject = {
  name: string;
  goal: string;
  creator: string;
  template: unknown;
  /** The manifest chain so far, first to last. The new device verifies it from the first manifest. */
  manifests: unknown[];
};

/** Thrown when a write or an invite needs something sync does not have. */
export class SyncError extends Error {
  override readonly name = "SyncError";
}

/** What `commons status` shows for a project. */
export type SyncStatusFile = {
  pid: number;
  relay: string;
  state: SyncState;
  /** Whether this device joined by invite and is waiting for an admin to list it. */
  waitingForAdmin: boolean;
  outbox: number;
  /** ms since the Unix epoch of the last moment this device was live with nothing to send, or null. */
  lastSyncAt: number | null;
  manifestVersion: number;
  devices: number;
  admin: boolean;
  /** Agent writes that wait on this device until the person shares them. */
  unshared: number;
  updatedAt: number;
};

export type ProjectSyncOptions = {
  home: CommonsHome;
  settings: ProjectSettings;
  identity: DeviceIdentity;
  projector: Projector;
  store: GraphStore;
  /** The key that signs hello and writes, instead of the device key or a stored invite key. Tests use it. */
  signer?: SigningKeyPair;
  socket?: SocketFactory;
  now?: () => number;
  /** Called with a short line for the person, such as a member let in. */
  onNotice?: (text: string) => void;
  /** Called after envelopes from the relay were applied, to flush the store. */
  afterReceive?: () => void;
};

/** Records the projector's result for each event the intake applies locally. */
class RecordingSink {
  readonly #projector: Projector;
  last: ApplyResult | undefined;

  constructor(projector: Projector) {
    this.#projector = projector;
  }

  async apply(input: unknown): Promise<ApplyResult> {
    this.last = await this.#projector.apply(input);
    return this.last;
  }
}

export class ProjectSync {
  readonly membership: SyncMembership;
  readonly store: FileSyncStore;
  readonly relay: string;
  readonly #options: ProjectSyncOptions;
  readonly #intake: EventIntake;
  readonly #sink: RecordingSink;
  readonly #projectKeys: Map<number, Uint8Array>;
  readonly #now: () => number;
  readonly #identities: KeyFileIdentityStore;
  readonly #ledger: PersistentInviteLedger;
  #client: SyncClient;
  /** The key that signs hello and writes: the device key, or the invite key until this device is let in. */
  #signer: SigningKeyPair;
  #joining: boolean;
  #started = false;
  #lastSyncAt: number | null = null;
  #unshared = 0;
  #timer: ReturnType<typeof setInterval> | undefined;
  /**
   * Work that builds the next manifest from the latest one (admitting a
   * member, creating an invite) runs here one piece at a time, so two never
   * build the same version.
   */
  #manifestWork: Promise<unknown> = Promise.resolve();

  private constructor(
    options: ProjectSyncOptions,
    store: FileSyncStore,
    membership: SyncMembership,
    projectKeys: Map<number, Uint8Array>,
    intake: EventIntake,
    sink: RecordingSink,
    signer: { keys: SigningKeyPair; joining: boolean },
    ledger: PersistentInviteLedger,
  ) {
    this.#ledger = ledger;
    this.#options = options;
    this.store = store;
    this.membership = membership;
    this.#projectKeys = projectKeys;
    this.#intake = intake;
    this.#sink = sink;
    this.#now = options.now ?? Date.now;
    this.#identities = new KeyFileIdentityStore(options.home);
    this.relay = relayUrlOf(options.settings);
    this.#signer = signer.keys;
    this.#joining = signer.joining;
    this.#client = this.#makeClient();
  }

  /** The sync client talking to the relay now. It is replaced once, when a joining device is let in. */
  get client(): SyncClient {
    return this.#client;
  }

  /** Whether this device is still joining: listed in no manifest, signing with its invite key. */
  get joining(): boolean {
    return this.#joining;
  }

  #makeClient(): SyncClient {
    const options = this.#options;
    const reconnectMax = Number(process.env[RECONNECT_MAX_ENV]);
    return new SyncClient({
      relayUrl: this.relay,
      project: options.settings.id,
      signer: this.#signer,
      store: this.store,
      intake: this.#intake,
      chain: this.membership.chain,
      socket: options.socket ?? wsSocketFactory,
      ...(Number.isFinite(reconnectMax) && reconnectMax > 0
        ? { reconnectMaxMs: reconnectMax, reconnectInitialMs: Math.min(100, reconnectMax) }
        : {}),
      onReceive: (outcomes) => {
        if (outcomes.some((outcome) => outcome.status === "applied")) {
          options.afterReceive?.();
          this.#admitPending();
        }
      },
      onManifest: () => {
        if (this.#joining && this.isListed) {
          this.#background(this.#letIn());
        }
        this.#admitPending();
        this.#background(this.#writeStatus());
      },
      onReject: (id, reason) => {
        // The relay closes an invite's connections once the invite leaves the
        // manifest, which is how an admin lets this device in. The device then
        // asks with its own key: if it is listed now, the relay sends it the
        // manifests that say so.
        if (
          id === null &&
          reason === "hello refused" &&
          this.#signer !== options.identity.keys.sign
        ) {
          this.#background(this.#useDeviceKey());
          return;
        }
        options.onNotice?.(
          `The relay refused ${id === null ? "the connection" : "a write"}: ${reason}.`,
        );
      },
    });
  }

  // An admin listed this device: drop the invite key, and use the device key.
  async #letIn(): Promise<void> {
    this.#joining = false;
    await this.#identities.deleteInviteKey(this.#options.settings.id);
    await this.#useDeviceKey();
    this.#options.onNotice?.("An admin let this device in.");
    await this.#writeStatus();
  }

  // Reconnects with the device key, if the client signs with another one.
  async #useDeviceKey(): Promise<void> {
    if (this.#signer === this.#options.identity.keys.sign) {
      return;
    }
    this.#signer = this.#options.identity.keys.sign;
    const previous = this.#client;
    this.#client = this.#makeClient();
    previous.stop();
    if (this.#started) {
      await this.#client.start();
    }
  }

  /** Opens sync for a project whose store is open. Call `start` to connect. */
  static async open(options: ProjectSyncOptions): Promise<ProjectSync> {
    const { home, settings, identity } = options;
    if (settings.sync === undefined) {
      throw new SyncError(`Project "${settings.name}" was made without sync.`);
    }
    const store = await FileSyncStore.open(home.syncDir(settings.id));
    const manifests = await store.manifests();
    if (manifests.length === 0) {
      throw new SyncError(`Project "${settings.name}" has no manifest chain on this device.`);
    }
    const identities = new KeyFileIdentityStore(home);
    const projectKeys = new Map<number, Uint8Array>();
    for (const { epoch, keyId } of settings.sync.keys) {
      const key = await identities.loadProjectKey(settings.id, epoch, keyId);
      if (key !== undefined) {
        projectKeys.set(epoch, key);
      }
    }
    const membership = await SyncMembership.open({
      project: settings.id,
      chain: manifests,
      deviceKeys: identity.keys,
      projectKeys,
    });
    const ledger = await store.ledger();
    // Rebuild membership from what this device already holds, through the
    // real projector: it answers "duplicate" for every event the graph has,
    // and applies any the graph is missing, such as one stored just before
    // a crash that came before the store's checkpoint. An event from a newer
    // version of Commons is kept and applied the same way, never refused.
    const replay = new EventIntake({
      project: settings.id,
      creator: settings.creator,
      sink: options.projector,
      store: new MemorySyncStore(),
      membership,
      ledger,
    });
    await replay.receive(await store.list());
    const sink = new RecordingSink(options.projector);
    // A device not yet in the manifest signs with the invite key it joined with.
    const listed = membership.chain.latest.devices.includes(identity.deviceId);
    const inviteKeys = listed ? undefined : await identities.loadInviteKey(settings.id);
    const signer =
      options.signer !== undefined
        ? { keys: options.signer, joining: !listed }
        : inviteKeys !== undefined
          ? { keys: inviteKeys, joining: true }
          : { keys: identity.keys.sign, joining: false };
    const intake = new EventIntake({
      project: settings.id,
      creator: settings.creator,
      sink,
      store,
      membership,
      ledger,
    });
    return new ProjectSync(options, store, membership, projectKeys, intake, sink, signer, ledger);
  }

  /** Connects to the relay, and keeps the status file current. */
  async start(): Promise<void> {
    this.#started = true;
    // A stopped client never connects again, so starting after a stop needs a new one.
    if (this.#client.status.state === "stopped") {
      this.#client = this.#makeClient();
    }
    await this.#client.start();
    this.#timer = setInterval(() => this.#background(this.#writeStatus()), STATUS_INTERVAL_MS);
    this.#timer.unref();
    // A member whose MemberAdded arrived before a restart is let in now.
    this.#admitPending();
    await this.#writeStatus();
  }

  /** Disconnects, and records the stopped state. */
  async stop(): Promise<void> {
    this.#started = false;
    clearInterval(this.#timer);
    this.#client.stop();
    await this.#manifestWork;
    await this.#ledger.flushed();
    await this.#writeStatus();
  }

  /** Whether this device is an admin in the latest manifest. */
  get isAdmin(): boolean {
    return this.membership.chain.latest.admins.includes(this.#options.identity.deviceId);
  }

  /** Whether this device is listed in the latest manifest. */
  get isListed(): boolean {
    return this.membership.chain.latest.devices.includes(this.#options.identity.deviceId);
  }

  /**
   * Applies a local event, and publishes it unless it must wait. A private
   * fact is applied here only, and never leaves the device. A write an agent
   * made (one with `agent`) is applied here and waits, unshared, until the
   * person shares it (`share`): nothing leaves the device unless the person
   * shares it (tenet 2, HLD section 7). Returns the projector's result.
   */
  async write(event: Event): Promise<ApplyResult> {
    if (!isSyncable(event)) {
      return this.#options.projector.apply(event);
    }
    if (event.agent !== undefined) {
      const result = await this.#options.projector.apply(event);
      if (result.outcomes[0]?.status === "applied") {
        await this.store.addUnshared(await eventId(event), event);
      }
      return result;
    }
    return this.#publish(event);
  }

  /** How many agent writes wait for the person to share them. */
  async unsharedCount(): Promise<number> {
    return (await this.store.unshared()).length;
  }

  /**
   * Shares agent writes that wait on this device: all of them, or those with
   * these event IDs. Each is sealed and published. Returns how many.
   */
  async share(ids?: readonly string[]): Promise<number> {
    const wanted = ids === undefined ? undefined : new Set(ids);
    let shared = 0;
    for (const event of await this.store.unshared()) {
      const id = await eventId(event);
      if (wanted !== undefined && !wanted.has(id)) {
        continue;
      }
      await this.#publish(event);
      await this.store.removeUnshared(id);
      shared += 1;
    }
    return shared;
  }

  async #publish(event: Event): Promise<ApplyResult> {
    // An invite key signs one MemberAdded and nothing else.
    if (this.#joining && event.kind !== "MemberAdded") {
      throw new SyncError(
        "This device is still waiting for an admin to let it in, so it cannot write to the project yet.",
      );
    }
    const latest = this.membership.chain.latest;
    const projectKey = this.#projectKeys.get(latest.epoch);
    if (projectKey === undefined) {
      throw new SyncError(`This device holds no project key for epoch ${latest.epoch}.`);
    }
    const sealed = await sealForSync(event, {
      project: this.#options.settings.id,
      epoch: latest.epoch,
      projectKey,
      signer: this.#signer,
    });
    this.#sink.last = undefined;
    await this.client.publish(event, sealed);
    return this.#sink.last ?? { outcomes: [] };
  }

  /**
   * Creates an invite: a manifest listing its one-time key, and its bundle
   * on the relay. Needs an admin device and a live connection. Returns the
   * link to give the new member, once.
   */
  invite(site: string): Promise<{ link: string; expiresAt: number }> {
    return this.#serialManifest(() => this.#invite(site));
  }

  async #invite(site: string): Promise<{ link: string; expiresAt: number }> {
    if (!this.isAdmin) {
      throw new SyncError("Only an admin of the project can invite. This device is not one.");
    }
    if (this.client.status.state !== "live") {
      throw new SyncError(
        `Not connected to the relay at ${this.relay}, so no invite can be stored.`,
      );
    }
    const latest = this.membership.chain.latest;
    const projectKey = this.#projectKeys.get(latest.epoch);
    if (projectKey === undefined) {
      throw new SyncError(`This device holds no project key for epoch ${latest.epoch}.`);
    }
    const { settings } = this.#options;
    const invite = await createInvite({
      site,
      project: settings.id,
      epoch: latest.epoch,
      projectKey,
      // What the new device needs to open the project: its settings and the
      // manifest chain so far, which it verifies from the first manifest.
      members: JSON.parse(
        JSON.stringify({
          name: settings.name,
          goal: settings.goal,
          creator: settings.creator,
          template: settings.template,
          manifests: await this.store.manifests(),
        } satisfies InviteProject),
      ) as JsonValue,
      now: this.#now(),
    });
    await this.client.publishManifest(
      await createNextManifest(
        latest,
        {
          admins: latest.admins,
          devices: latest.devices,
          invites: [...this.#openInvites(latest), invite.manifestEntry],
        },
        this.#options.identity.keys.sign,
      ),
    );
    if (!(await this.client.putInvite(invite.bundle))) {
      throw new SyncError("The relay did not store the invite. Try again.");
    }
    return { link: invite.link, expiresAt: invite.manifestEntry.expiresAt };
  }

  /** The sync state for `commons status`. */
  status(): SyncStatusFile {
    // Read at the last status write; `#writeStatus` keeps it current.
    const status = this.client.status;
    const latest = this.membership.chain.latest;
    return {
      pid: process.pid,
      relay: this.relay,
      state: status.state,
      waitingForAdmin: this.#joining,
      outbox: status.outbox,
      lastSyncAt: this.#lastSyncAt,
      manifestVersion: this.membership.chain.version,
      devices: latest.devices.length,
      admin: this.isAdmin,
      unshared: this.#unshared,
      updatedAt: this.#now(),
    };
  }

  // Runs manifest-building work after any already queued.
  #serialManifest<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#manifestWork.then(work);
    this.#manifestWork = result.catch(() => undefined);
    return result;
  }

  // Runs background work, and reports a failure instead of letting it end the process.
  #background(work: Promise<unknown>): void {
    work.catch((error: unknown) => {
      this.#options.onNotice?.(
        `Sync had a problem: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  // The invites of a manifest that have not expired, for the next manifest.
  #openInvites(manifest: RelayManifest): RelayManifest["invites"] {
    const now = this.#now();
    return manifest.invites.filter((entry) => now < entry.expiresAt);
  }

  // Queues a check for members to let in.
  #admitPending(): void {
    if (this.isAdmin) {
      this.#background(this.#serialManifest(() => this.#admitAll()));
    }
  }

  /**
   * An admin's device lets in every member it can, from what it holds, not
   * from what just arrived: so a member whose MemberAdded came before a
   * restart, or before a failed publish, is still let in. For each open
   * invite in the latest manifest, the winning MemberAdded it signed must be
   * in the graph and accepted by this device's membership log for that
   * device. Then the next manifest lists the device and drops the invite.
   */
  async #admitAll(): Promise<void> {
    for (;;) {
      const latest = this.membership.chain.latest;
      if (!latest.admins.includes(this.#options.identity.deviceId)) {
        return;
      }
      const admission = await this.#nextAdmission(latest);
      if (admission === undefined) {
        return;
      }
      await this.#client.publishManifest(
        await createNextManifest(
          latest,
          {
            admins: latest.admins,
            devices: [...latest.devices, admission.device],
            invites: this.#openInvites(latest).filter((entry) => entry.key !== admission.invite),
          },
          this.#options.identity.keys.sign,
        ),
      );
      this.#options.onNotice?.(`Let ${terminalSafe(admission.name)} into the project.`);
    }
  }

  async #nextAdmission(
    latest: RelayManifest,
  ): Promise<{ device: string; invite: string; name: string } | undefined> {
    for (const invite of this.#openInvites(latest)) {
      const winner = this.#ledger.spend(invite.key)?.winner;
      if (winner === undefined) {
        continue;
      }
      const event = await this.#storedEvent(winner);
      if (event?.kind !== "MemberAdded" || event.body.device === undefined) {
        continue;
      }
      const device = event.body.device.sign;
      if (
        event.body.invite !== invite.key ||
        latest.devices.includes(device) ||
        // This device's own membership log must have accepted the member.
        this.membership.log.registry.memberOf(device) !== event.body.member
      ) {
        continue;
      }
      return { device, invite: invite.key, name: event.body.name };
    }
    return undefined;
  }

  async #storedEvent(id: string): Promise<Event | undefined> {
    const rows = await this.#options.store.run(
      `MATCH (e:${GRAPH_LABELS.event} {id: $id}) RETURN e.json AS json`,
      { id },
    );
    const json = rows[0]?.json;
    return typeof json === "string" ? parseEvent(JSON.parse(json)) : undefined;
  }

  // "In sync as of": the last time the client was live with nothing waiting,
  // while this device was listed.
  async #writeStatus(): Promise<void> {
    const { state, outbox } = this.client.status;
    if (state === "live" && outbox === 0 && !this.#joining) {
      this.#lastSyncAt = this.#now();
    }
    this.#unshared = await this.unsharedCount();
    await writePrivateJson(
      this.#options.home.syncStatusFile(this.#options.settings.id),
      this.status(),
    );
  }
}
