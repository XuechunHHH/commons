// Sync for one project in the process that holds its store (LLD-04, "On each
// device"). It ties core's pieces together:
//
// - FileSyncStore keeps envelopes, the outbox, held events, tombstones, the
//   manifest chain, and the invite ledger on disk.
// - SyncMembership is rebuilt at start from the chain and from every stored
//   envelope, replayed through an intake whose sink applies nothing, so who
//   may sign is the same after a restart.
// - EventIntake applies what arrives to the Projector, and SyncClient talks
//   to the relay. Every local write is sealed as an envelope and published;
//   a private fact is applied here and never leaves the device.
// - An admin's device lets a new member in: when an invite-signed MemberAdded
//   arrives with a valid device proof, it publishes the next manifest, with
//   the new device listed and the spent invite removed.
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
  type SigningKeyPair,
} from "@commons/core";
import {
  EventIntake,
  type IntakeOutcome,
  isSyncable,
  MemorySyncStore,
  type SocketFactory,
  SyncClient,
  SyncMembership,
  type SyncState,
  sealForSync,
} from "@commons/core/sync";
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
  /** ms since the Unix epoch of the last acknowledgement or received envelope, or null. */
  lastSyncAt: number | null;
  manifestVersion: number;
  devices: number;
  admin: boolean;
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

// An event sink that applies nothing and reports every event as already
// held, so replaying stored envelopes feeds only membership.
const REPLAY_SINK = {
  async apply(input: unknown): Promise<ApplyResult> {
    return { outcomes: [{ status: "duplicate", id: await eventId(parseEvent(input)) }] };
  },
};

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
  #timer: ReturnType<typeof setInterval> | undefined;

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
    const { options } = { options: this.#options };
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
        }
        void this.#admitNewMembers(outcomes);
      },
      onManifest: () => {
        if (this.#joining && this.isListed) {
          void this.#letIn();
        }
        void this.#writeStatus();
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
          void this.#useDeviceKey();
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
    // Rebuild membership from what this device already holds.
    const replay = new EventIntake({
      project: settings.id,
      creator: settings.creator,
      sink: REPLAY_SINK,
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
    this.#timer = setInterval(() => void this.#writeStatus(), STATUS_INTERVAL_MS);
    this.#timer.unref();
    await this.#writeStatus();
  }

  /** Disconnects, and records the stopped state. */
  async stop(): Promise<void> {
    this.#started = false;
    clearInterval(this.#timer);
    this.#client.stop();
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
   * Applies and publishes a local event. A private fact is applied here only.
   * Returns the projector's result for the event.
   */
  async write(event: Event): Promise<ApplyResult> {
    if (!isSyncable(event)) {
      return this.#options.projector.apply(event);
    }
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
  async invite(site: string): Promise<{ link: string; expiresAt: number }> {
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
          invites: [...latest.invites, invite.manifestEntry],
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
      updatedAt: this.#now(),
    };
  }

  // An admin lets in a member whose invite-signed MemberAdded arrived: the
  // next manifest lists the new device and drops the spent invite.
  async #admitNewMembers(outcomes: readonly IntakeOutcome[]): Promise<void> {
    if (!this.isAdmin) {
      return;
    }
    for (const outcome of outcomes) {
      if (outcome.status !== "applied" || outcome.eventId === null) {
        continue;
      }
      const stored = await this.store.get(outcome.eventId);
      const latest = this.membership.chain.latest;
      const invite = latest.invites.find((entry) => entry.key === stored?.envelope.device);
      if (stored === undefined || invite === undefined) {
        continue;
      }
      const event = await this.#storedEvent(outcome.eventId);
      if (event?.kind !== "MemberAdded" || event.body.device === undefined) {
        continue;
      }
      const device = event.body.device.sign;
      if (latest.devices.includes(device)) {
        continue;
      }
      // The intake applied it as the invite's winning MemberAdded, with a valid proof.
      await this.client.publishManifest(
        await createNextManifest(
          latest,
          {
            admins: latest.admins,
            devices: [...latest.devices, device],
            invites: latest.invites.filter((entry) => entry.key !== invite.key),
          },
          this.#options.identity.keys.sign,
        ),
      );
      this.#options.onNotice?.(`Let ${event.body.name} into the project.`);
    }
  }

  async #storedEvent(id: string): Promise<Event | undefined> {
    const rows = await this.#options.store.run(
      `MATCH (e:${GRAPH_LABELS.event} {id: $id}) RETURN e.json AS json`,
      { id },
    );
    const json = rows[0]?.json;
    return typeof json === "string" ? parseEvent(JSON.parse(json)) : undefined;
  }

  // "In sync as of": the last time the client was live with nothing waiting.
  async #writeStatus(): Promise<void> {
    const { state, outbox } = this.client.status;
    if (state === "live" && outbox === 0) {
      this.#lastSyncAt = this.#now();
    }
    await writePrivateJson(
      this.#options.home.syncStatusFile(this.#options.settings.id),
      this.status(),
    );
  }
}
