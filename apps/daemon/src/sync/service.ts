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
// - An admin's device rotates the project key (`rotate`, `remove`): a new key
//   for the next epoch, sealed to each device that stays, in a KeyRotated
//   event and the manifest it names. A removed member's devices get no key,
//   so they cannot read what is written after.
// - The state, the last sync time, and the outbox size go to status.json for
//   `commons status`.

import { setTimeout as sleep } from "node:timers/promises";
import {
  type ApplyResult,
  createNextManifest,
  deviceIdOf,
  type Event,
  eventId,
  GRAPH_LABELS,
  type GraphStore,
  type Projector,
  parseEvent,
  parseHlc,
  proveDeviceKeys,
  type RelayManifest,
  type RotationRecipient,
  rotateProjectKey,
  type SigningKeyPair,
} from "@commons/core";
import {
  type DeferredRetraction,
  EventIntake,
  failReplay,
  isSyncable,
  MemorySyncStore,
  REMOVED_MESSAGE,
  ReplayError,
  rejectMessage,
  type SocketFactory,
  SyncClient,
  SyncMembership,
  type SyncState,
  sealForSync,
} from "@commons/core/sync";
import { terminalSafe } from "../acp/render.js";
import { EventRejectedError, type EventWriter } from "../event-writer.js";
import type { CommonsHome } from "../home.js";
import { readJsonFile, writePrivateJson } from "../home.js";
import type { DeviceIdentity } from "../identity.js";
import { KeyFileIdentityStore } from "../identity.js";
import type { ProjectSettings } from "../project.js";
import { FileSyncStore, type PersistentInviteLedger } from "./file-store.js";
import { createProjectInvite } from "./invite-payload.js";
import { relayHoldsManifest, wsSocketFactory } from "./socket.js";

/** The hosted relay, used unless `--relay`, the project's settings, or COMMONS_RELAY names another. */
export const DEFAULT_RELAY_URL = "wss://commons-relay.commons-memory.workers.dev";

/** The environment variable that names a relay for every project on this device. */
export const RELAY_ENV = "COMMONS_RELAY";

/** The environment variable that caps the reconnect wait, in ms. Tests set it low. */
export const RECONNECT_MAX_ENV = "COMMONS_SYNC_RECONNECT_MAX_MS";

/** The longest wait to catch up before sealing a torn envelope's event again. */
const CATCH_UP_MAX_MS = 15_000;

/** How long nothing new arrives before a catch-up counts as done. */
const CATCH_UP_QUIET_MS = 1_000;

/** How long after its envelope left the outbox the reseal waits for a reject to be reported. */
const REJECT_SETTLE_MS = 200;

/** How long the reseal waits for the relay to take the envelope before it stops waiting. */
const RESEAL_ACK_WAIT_MS = 15_000;

/** The waits between asks while `#publishConfirmed` checks the relay took a manifest. */
const MANIFEST_CONFIRM_WAITS_MS = [100, 400, 1_000, 2_000, 4_000];

/** Relay refusals that mean it did not take a manifest this device published. */
// A "manifest gap" is not here: the client sends the missing ones on its own.
const MANIFEST_REFUSALS: ReadonlySet<string> = new Set([
  "manifest refused",
  "project storage full",
]);

/** How long a write waits for the key of a rotation whose manifest arrived first. */
const KEY_WAIT_MS = 10_000;

const KEY_POLL_MS = 50;

/** Hellos refused in a row, for a listed device, before it counts as removed. */
const REMOVED_AFTER_REFUSALS = 3;

/** How often the sync state is written to status.json while sync runs. */
const STATUS_INTERVAL_MS = 1_000;

/** Hosts a `ws://` relay may use: this machine only. Any other host needs `wss://`. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * What is wrong with a relay URL, or undefined if nothing: it must be
 * `wss://`, or `ws://` to this machine.
 */
export function relayUrlProblem(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "must be a ws:// or wss:// URL";
  }
  if (url.protocol === "wss:") {
    return undefined;
  }
  if (url.protocol === "ws:") {
    return LOOPBACK_HOSTS.has(url.hostname)
      ? undefined
      : "may use ws:// only for this machine (127.0.0.1, localhost, or [::1]); use wss:// for any other host";
  }
  return "must be a ws:// or wss:// URL";
}

/** The relay named by COMMONS_RELAY, checked, or undefined when it is not set. */
export function relayFromEnvironment(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[RELAY_ENV];
  if (value === undefined || value === "") {
    return undefined;
  }
  const problem = relayUrlProblem(value);
  if (problem !== undefined) {
    throw new SyncError(`${RELAY_ENV} ${problem}.`);
  }
  return value.replace(/\/+$/, "");
}

/**
 * The relay a project syncs through: the one its settings name (the relay
 * it was created or joined through), else COMMONS_RELAY, else the hosted
 * relay. One order, used everywhere.
 */
export function relayUrlOf(
  settings: ProjectSettings,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const stored = settings.sync?.relay;
  if (stored !== undefined) {
    const problem = relayUrlProblem(stored);
    if (problem !== undefined) {
      throw new SyncError(`The project's relay ${stored} ${problem}.`);
    }
    return stored;
  }
  return relayFromEnvironment(env) ?? DEFAULT_RELAY_URL;
}

/**
 * Whether an invite's spend counts: its clock (hlc) is before the invite's
 * `expiresAt`. An expired invite still lets in a spend made before it
 * expired, so an admin offline at the moment of expiry does not strand a
 * member who joined in time; a later spend is refused. The web app uses the
 * same rule. The joiner sets that clock, so this sorts honest late joiners
 * from timely ones and is not a security check: the relay takes an
 * invite-signed spend only while the invite is open.
 */
export function spendInTime(spend: Event, invite: { expiresAt: number }): boolean {
  return parseHlc(spend.hlc).ms < invite.expiresAt;
}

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
  /** The key epoch of the latest manifest. */
  epoch: number;
  devices: number;
  admin: boolean;
  /** Agent writes that wait on this device until the person shares them. */
  unshared: number;
  updatedAt: number;
  /** Why sync is off on this device, when it could not start. */
  failed?: string;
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

  retractionsOf(target: string): Promise<DeferredRetraction[]> {
    return this.#projector.retractionsOf(target);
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
  /** Writes this device's own events, for the ones sync makes: KeyRotated, DeviceRemoved, MemberAdded. */
  #writer: EventWriter | undefined;
  /** The client state at the last status write, to say when it changes. */
  #lastState: SyncState | undefined;
  #saidWaiting = false;
  /** A refusal of a manifest this device published, for `#publishConfirmed`. */
  #manifestRefusal: string | undefined;
  /** The event the reseal is sending again, and whether the relay held it already. */
  #resealing: string | undefined;
  #resealAlreadyStored = false;
  #helloRefusals = 0;
  /** Whether an admin removed this device: sync stops, and status says so even when no process runs. */
  #removed = false;
  /** Why sync is off on this device, when rebuilding membership failed at open. */
  #failure: string | undefined;
  /** The status file writes, one after another. */
  #statusWrites: Promise<void> = Promise.resolve();
  /** Where short lines for the person go: `onNotice`, or a later `listen`. */
  #notice: ((text: string) => void) | undefined;
  #ensuring: Promise<unknown> = Promise.resolve();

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
    this.#notice = options.onNotice;
    this.#client = this.#makeClient();
  }

  /** Sends the notices to `listener` from now on. */
  listen(listener: (text: string) => void): void {
    this.#notice = listener;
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
        } else if (this.#joining) {
          this.#background(this.ensureMemberAdded());
        }
        this.#admitPending();
        this.#background(this.#writeStatus());
      },
      onRemoved: () => this.#markRemoved(),
      onReject: (id, reason, retryAfterMs) => {
        if (id === null && MANIFEST_REFUSALS.has(reason)) {
          this.#manifestRefusal = reason;
        }
        // A resealed envelope the relay holds already (the first one, with
        // another nonce): nothing was lost. Anywhere else this reject means a
        // different change took the ID, which the person should hear about.
        if (id !== null && id === this.#resealing && reason === "event already stored") {
          this.#resealAlreadyStored = true;
          return;
        }
        // The relay closes an invite's connections once the invite leaves the
        // manifest, which is how an admin lets this device in. The device then
        // asks with its own key: if it is listed now, the relay sends it the
        // manifests that say so.
        if (id === null && reason === "hello refused") {
          if (this.#signer !== options.identity.keys.sign) {
            this.#background(this.#useDeviceKey());
            return;
          }
          // Expected while an admin has not let this device in yet: say it once.
          if (this.#joining) {
            if (!this.#saidWaiting) {
              this.#saidWaiting = true;
              this.#notice?.("Waiting for an admin's device to let this device in.");
            }
            return;
          }
          // A device this device's chain lists, refused again and again: the
          // relay holds a newer manifest without it. A device removed while
          // offline never gets that manifest, so this is how it learns.
          this.#helloRefusals += 1;
          if (this.#helloRefusals >= REMOVED_AFTER_REFUSALS) {
            this.#markRemoved();
          }
          return;
        }
        this.#notice?.(
          terminalSafe(
            rejectMessage(reason, {
              eventId: id,
              ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
            }),
          ),
        );
      },
    });
  }

  // An admin listed this device: drop the invite key, and use the device key.
  async #letIn(): Promise<void> {
    this.#joining = false;
    await this.#identities.deleteInviteKey(this.#options.settings.id);
    await this.#useDeviceKey();
    this.#notice?.("An admin let this device in.");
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
    const ledger = await store.ledger();
    // Rebuild membership from what this device already holds, through the
    // real projector: it answers "duplicate" for every event the graph has,
    // and applies any the graph is missing, such as one stored just before
    // a crash that came before the store's checkpoint. An event from a newer
    // version of Commons is kept and applied the same way, never refused.
    const rebuild = async () => {
      const rebuilt = await SyncMembership.open({
        project: settings.id,
        chain: manifests,
        deviceKeys: identity.keys,
        projectKeys,
      });
      await new EventIntake({
        project: settings.id,
        creator: settings.creator,
        sink: options.projector,
        store: new MemorySyncStore(),
        membership: rebuilt,
        ledger,
        // A failure here would leave membership missing an event: stop with
        // an error that names only the event, and open with sync off.
        onError: failReplay,
      }).receive(await store.list());
      return rebuilt;
    };
    let membership: SyncMembership;
    let failure: string | undefined;
    try {
      membership = await rebuild();
    } catch (first) {
      if (!(first instanceof ReplayError)) {
        throw first;
      }
      // Once more, for a failure that passes, such as a full disk; a second
      // failure on stored data turns sync off until Commons opens it again.
      try {
        membership = await rebuild();
      } catch (second) {
        if (!(second instanceof ReplayError)) {
          throw second;
        }
        failure = second.message;
        membership = await SyncMembership.open({
          project: settings.id,
          chain: manifests,
          deviceKeys: identity.keys,
          projectKeys,
        });
      }
    }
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
    const sync = new ProjectSync(
      options,
      store,
      membership,
      projectKeys,
      intake,
      sink,
      signer,
      ledger,
    );
    // Removal lasts: a device once removed is never listed again.
    const saved = (await readJsonFile(home.syncStatusFile(settings.id))) as
      | Partial<SyncStatusFile>
      | undefined;
    sync.#removed = saved?.state === "removed";
    sync.#failure = failure;
    return sync;
  }

  /** Connects to the relay, and keeps the status file current. */
  async start(): Promise<void> {
    if (this.#removed) {
      return;
    }
    if (this.#failure !== undefined) {
      // The project opens to read; nothing connects, and writes are refused.
      this.#notice?.(`Sync is off for this project. ${this.#failure}`);
      await this.#writeStatus();
      return;
    }
    this.#started = true;
    // A stopped client never connects again, so starting after a stop needs a new one.
    if (this.#client.status.state === "stopped") {
      this.#client = this.#makeClient();
    }
    await this.#client.start();
    await this.ensureMemberAdded();
    this.#background(this.#resealLost());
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
    try {
      await this.#ledger.flushed();
    } catch (error) {
      this.#notice?.(
        `Commons could not save the invite ledger: ${error instanceof Error ? error.message : String(error)}. Sync rebuilds it from the stored envelopes next time.`,
      );
    }
    await this.#writeStatus();
  }

  /** Whether an admin removed this device from the project. Sync is stopped then. */
  get removed(): boolean {
    return this.#removed;
  }

  #markRemoved(): void {
    if (this.#removed) {
      return;
    }
    this.#removed = true;
    this.#client.stop();
    this.#notice?.(REMOVED_MESSAGE);
    this.#background(this.#writeStatus());
  }

  /**
   * After a crash tore the last line of the envelope log, seals that one
   * event again if this device wrote it, so teammates still get it. Only
   * that event: it was the envelope being written, so it had been shared;
   * nothing else in the graph is assumed to be. A private fact never has an
   * envelope, so it is never the torn one. While joining, that can be the
   * invite-signed MemberAdded, which `#publish` still allows.
   */
  async #resealLost(): Promise<void> {
    const id = this.store.resealPending;
    if (id === undefined) {
      return;
    }
    // Catch up first: the relay may hold the envelope already, and send it
    // back, which needs no new one.
    await this.#caughtUp();
    if ((await this.store.get(id)) === undefined) {
      // A kind from a newer version of Commons: this device did not write it.
      const event = await this.#storedEvent(id).catch(() => undefined);
      if (event?.author === this.#options.identity.memberId && isSyncable(event)) {
        this.#resealing = id;
        this.#resealAlreadyStored = false;
        await this.#publish(event);
        // Say so once the relay took it, not when it was only queued; a relay
        // that already held it ("event already stored") needed nothing. The
        // client leaves the outbox before it reports a reject, so this waits a
        // moment more for that report.
        const sent = await this.#waitFor(
          async () => !(await this.store.outbox()).includes(id),
          RESEAL_ACK_WAIT_MS,
        );
        await sleep(REJECT_SETTLE_MS);
        this.#resealing = undefined;
        if (sent && !this.#resealAlreadyStored) {
          this.#notice?.("Sent again 1 change a crash had cut from the sync log.");
        }
      }
    }
    await this.store.resealed();
  }

  // Waits until the client is live and nothing new has arrived for a moment.
  async #caughtUp(): Promise<void> {
    if (!(await this.#waitFor(() => this.client.status.state === "live", CATCH_UP_MAX_MS))) {
      return;
    }
    const deadline = this.#now() + CATCH_UP_MAX_MS;
    let count = (await this.store.list()).length;
    let quietSince = this.#now();
    while (this.#now() < deadline && this.#now() - quietSince < CATCH_UP_QUIET_MS) {
      await sleep(KEY_POLL_MS);
      const next = (await this.store.list()).length;
      if (next !== count) {
        count = next;
        quietSince = this.#now();
      }
    }
  }

  async #waitFor(check: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
    const deadline = this.#now() + timeoutMs;
    while (!(await check())) {
      if (this.#now() > deadline || !this.#started) {
        return false;
      }
      await sleep(KEY_POLL_MS);
    }
    return true;
  }

  /** Gives sync the writer for this device's events, and returns the one it had. `openProject` calls it once. */
  attachWriter(writer: EventWriter): EventWriter | undefined {
    const previous = this.#writer;
    this.#writer = writer;
    return previous;
  }

  #requireWriter(): EventWriter {
    if (this.#writer === undefined) {
      throw new SyncError("Sync has no event writer for this project.");
    }
    return this.#writer;
  }

  /**
   * A device still joining writes its invite-signed MemberAdded, unless it
   * did already, once the chain lists its invite key. `joinProject` calls it,
   * and `start` too, so a join that stopped halfway still finishes.
   */
  ensureMemberAdded(): Promise<void> {
    // One at a time, so two callers never both write it.
    const next = this.#ensuring.then(() => this.#ensureMemberAdded());
    this.#ensuring = next.catch(() => undefined);
    return next;
  }

  async #ensureMemberAdded(): Promise<void> {
    if (!this.#joining || this.#writer === undefined) {
      return;
    }
    const invite = await deviceIdOf(this.#signer.publicKey);
    if (!this.membership.chain.latest.invites.some((entry) => entry.key === invite)) {
      return;
    }
    const { identity, settings } = this.#options;
    const rows = await this.#options.store.run(
      `MATCH (e:${GRAPH_LABELS.event} {kind: 'MemberAdded'}) RETURN e.json AS json`,
    );
    if (rows.some((row) => (JSON.parse(String(row.json)) as Event).author === identity.memberId)) {
      return;
    }
    await this.#writer.write("MemberAdded", {
      member: identity.memberId,
      name: identity.name,
      device: await proveDeviceKeys(settings.id, identity.memberId, identity.keys),
      invite,
    });
  }

  /** The project key of `epoch`, if this device holds it: from keys.json, or opened from a KeyRotated. */
  #keyFor(epoch: number): Uint8Array | undefined {
    const held = this.#projectKeys.get(epoch);
    if (held !== undefined) {
      return held;
    }
    const chain = this.membership.chain;
    for (let version = 1; version <= chain.version; version += 1) {
      const manifest = chain.at(version);
      if (manifest?.epoch === epoch && manifest.keyId !== null) {
        return this.membership.projectKeyFor(epoch, manifest.keyId);
      }
    }
    return undefined;
  }

  /**
   * The epoch this device writes in, and its key: always the latest
   * manifest's. Never an older one, which a removed member still holds. A
   * device that has the manifest of a rotation before its KeyRotated waits
   * for the key a moment, then refuses the write.
   */
  async #writeKey(): Promise<{ epoch: number; key: Uint8Array }> {
    const deadline = this.#now() + KEY_WAIT_MS;
    for (;;) {
      const epoch = this.membership.chain.latest.epoch;
      const key = this.#keyFor(epoch);
      if (key !== undefined) {
        return { epoch, key };
      }
      if (this.#now() > deadline) {
        throw new SyncError(
          `The project key moved to epoch ${epoch}, and this device has not received the new key yet. Try again once it syncs.`,
        );
      }
      await sleep(KEY_POLL_MS);
    }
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
    // A private fact, or its retraction, never leaves this device: it works with sync off.
    if (!isSyncable(event) || (await this.#retractsPrivateFact(event))) {
      return this.#options.projector.apply(event);
    }
    if (this.#failure !== undefined) {
      // Never applied here unsealed: teammates would never get it.
      throw new EventRejectedError(
        `sync is off for this project. ${this.#failure.replace(/\.$/, "")}`,
      );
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

  // A retraction of a private fact stays here too: teammates never had the
  // fact, and its ID must not leave the device.
  async #retractsPrivateFact(event: Event): Promise<boolean> {
    // The target decides, not the event's own word for its kind.
    if (event.kind !== "Retracted") {
      return false;
    }
    const target = await this.#storedEvent(event.body.target);
    return target !== undefined && !isSyncable(target);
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
    this.#requireOn();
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
    const { epoch, key } = await this.#writeKey();
    const sealed = await sealForSync(event, {
      project: this.#options.settings.id,
      epoch,
      projectKey: key,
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
    const projectKey = this.#keyFor(latest.epoch);
    if (projectKey === undefined) {
      throw new SyncError(
        `This device does not hold the key of epoch ${latest.epoch} yet. Wait for the rotation to arrive, then try again.`,
      );
    }
    const { settings } = this.#options;
    const invite = await createProjectInvite({
      site,
      project: settings,
      manifests: await this.store.manifests(),
      epoch: latest.epoch,
      projectKey,
      now: this.#now(),
    });
    await this.#publishConfirmed(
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

  /**
   * Rotates the project key: a new key for the next epoch, sealed to every
   * device in the latest manifest. Open invites are dropped, because their
   * bundles hold the old key. Needs an admin device and a live connection.
   */
  rotate(): Promise<{ epoch: number; devices: number; droppedInvites: number }> {
    return this.#serialManifest(() => this.#rotate([]));
  }

  /**
   * Removes a member, named by member ID or by name: the next manifest drops
   * every device of theirs, and the key rotates without them, so they cannot
   * read what is written after. A DeviceRemoved for each device records it.
   */
  remove(member: string): Promise<{
    member: string;
    name: string;
    epoch: number;
    /** Devices that stay. */
    devices: number;
    /** Devices removed. */
    removed: number;
    droppedInvites: number;
    /** False when this only recorded a removal an earlier run did not finish. */
    rotated: boolean;
  }> {
    return this.#serialManifest(async () => {
      // Both paths below write for the project, so both are for admins.
      if (!this.isAdmin) {
        throw new SyncError(
          "Only an admin of the project can remove a member. This device is not one.",
        );
      }
      const { id, name } = await this.#findMember(member);
      if (id === this.#options.identity.memberId) {
        throw new SyncError(
          `You cannot remove yourself (${terminalSafe(name)}). Another admin can remove you.`,
        );
      }
      const registry = this.membership.log.registry;
      const chain = this.membership.chain;
      const everListed = new Set<string>();
      for (let version = 1; version <= chain.version; version += 1) {
        for (const device of chain.at(version)?.devices ?? []) {
          everListed.add(device);
        }
      }
      const theirs = [...everListed].filter((device) => registry.memberOf(device) === id);
      const devices = theirs.filter((device) => chain.latest.devices.includes(device));
      if (devices.length === 0) {
        // Already out of the manifest. A removal that stopped before its
        // DeviceRemoved records were written gets them now, so the history
        // says what happened (tenet 5); nothing rotates again.
        const recorded = await this.#removedDevices();
        const missing = theirs.filter((device) => !recorded.has(device));
        if (missing.length === 0) {
          throw new SyncError(
            theirs.length === 0
              ? `${terminalSafe(name)} has no device in the project.`
              : `${terminalSafe(name)} was already removed.`,
          );
        }
        const writer = this.#requireWriter();
        const epoch = chain.latest.epoch;
        for (const device of missing) {
          await writer.write("DeviceRemoved", { member: id, device, fromEpoch: epoch });
        }
        return {
          member: id,
          name,
          epoch,
          devices: chain.latest.devices.length,
          removed: missing.length,
          droppedInvites: 0,
          rotated: false,
        };
      }
      // Devices of theirs an earlier, unfinished removal already dropped get
      // their record now too, so a member with one device left still ends
      // with every removal recorded.
      const recorded = await this.#removedDevices();
      const dropped = theirs.filter(
        (device) => !chain.latest.devices.includes(device) && !recorded.has(device),
      );
      const rotated = await this.#rotate(devices);
      const writer = this.#requireWriter();
      for (const device of [...devices, ...dropped]) {
        await writer.write("DeviceRemoved", { member: id, device, fromEpoch: rotated.epoch });
      }
      return {
        member: id,
        name,
        removed: devices.length + dropped.length,
        rotated: true,
        ...rotated,
      };
    });
  }

  // The devices a DeviceRemoved in the graph names.
  // Only removals the Projector counts (by the member or an admin of that
  // epoch), not every DeviceRemoved claim: a refused claim records nothing.
  async #removedDevices(): Promise<Set<string>> {
    const rows = await this.#options.store.run(
      `MATCH (r:${GRAPH_LABELS.deviceRemoval}) RETURN r.device AS device`,
    );
    return new Set(rows.map((row) => String(row.device)));
  }

  // A member by ID, or by name when exactly one member has it.
  async #findMember(ref: string): Promise<{ id: string; name: string }> {
    const rows = await this.#options.store.run(
      `MATCH (m:${GRAPH_LABELS.member}) RETURN m.key AS id, m.name AS name`,
    );
    const members = rows.map((row) => ({ id: String(row.id), name: String(row.name ?? row.id) }));
    const byId = members.find((member) => member.id === ref);
    if (byId !== undefined) {
      return byId;
    }
    const named = members.filter((member) => member.name === ref);
    if (named.length === 1) {
      return named[0] as { id: string; name: string };
    }
    throw new SyncError(
      named.length === 0
        ? `No member is named "${terminalSafe(ref)}". Members: ${members.map((member) => `${terminalSafe(member.name)} (${terminalSafe(member.id)})`).join(", ")}.`
        : `More than one member is named "${terminalSafe(ref)}". Name one by member ID: ${named.map((member) => terminalSafe(member.id)).join(", ")}.`,
    );
  }

  async #rotate(
    drop: readonly string[],
  ): Promise<{ epoch: number; devices: number; droppedInvites: number }> {
    if (!this.isAdmin) {
      throw new SyncError(
        "Only an admin of the project can rotate its key. This device is not one.",
      );
    }
    if (this.client.status.state !== "live") {
      throw new SyncError(`Not connected to the relay at ${this.relay}, so the key cannot rotate.`);
    }
    const writer = this.#requireWriter();
    const latest = this.membership.chain.latest;
    const devices = latest.devices.filter((device) => !drop.includes(device));
    // This device is an admin and never drops itself (remove refuses this
    // device's own member), so an admin always stays.
    const admins = latest.admins.filter((device) => !drop.includes(device));
    const recipients: RotationRecipient[] = [];
    for (const device of devices) {
      const box = this.membership.log.boxKeyOf(device);
      if (box === undefined) {
        throw new SyncError(
          `This device does not have the keys of every device yet (the MemberAdded of device ${device.slice(0, 8)} has not arrived). Wait for sync, then try again.`,
        );
      }
      recipients.push({ device, boxPublicKey: new Uint8Array(Buffer.from(box, "base64url")) });
    }
    const rotated = await rotateProjectKey({
      previous: latest,
      contents: { admins, devices, invites: [] },
      recipients,
      signer: this.#options.identity.keys.sign,
    });
    const epoch = rotated.manifest.epoch;
    // The KeyRotated goes out first, sealed in the old epoch so every device
    // can read it, and waits on each device until its manifest arrives. If
    // this process stops before the manifest is published, the rotation
    // never counts, and nothing is written in an epoch others cannot open.
    await writer.write("KeyRotated", {
      epoch,
      keyId: rotated.manifest.keyId as string,
      rotation: JSON.parse(JSON.stringify(rotated.rotation)) as Record<string, unknown>,
      manifest: JSON.parse(JSON.stringify(rotated.manifest)) as Record<string, unknown>,
    });
    // The rotation counts once the relay holds its manifest, so this waits
    // for that: with two admins rotating at once, one manifest loses.
    await this.#publishConfirmed(rotated.manifest);
    if (this.#keyFor(epoch) === undefined) {
      throw new SyncError("The key rotated, but this device could not open the new key.");
    }
    return { epoch, devices: devices.length, droppedInvites: this.#openInvites(latest).length };
  }

  /**
   * Publishes a manifest and waits until the relay holds this very manifest.
   * The relay sends nothing back to its publisher when it takes one, so this
   * joins on a short second connection and compares the relay's manifest at
   * that version by hash, a few times with a growing wait. It stops at a
   * refusal the client reports, or at another admin's manifest there.
   * Worst case: the waits (7.5 s) plus up to 5 s per unanswered ask.
   */
  async #publishConfirmed(manifest: RelayManifest): Promise<void> {
    this.#manifestRefusal = undefined;
    await this.#client.publishManifest(manifest);
    const refused = (reason: string) =>
      new SyncError(
        `The relay refused the new manifest (${reason}). Another admin's change may have come first; run commons status before trying again.`,
      );
    for (const wait of MANIFEST_CONFIRM_WAITS_MS) {
      await sleep(wait);
      if (this.#manifestRefusal !== undefined) {
        throw refused(this.#manifestRefusal);
      }
      const held = await relayHoldsManifest(
        this.relay,
        this.#options.settings.id,
        this.#options.socket ?? wsSocketFactory,
        this.#signer,
        manifest,
      );
      if (held === "same") {
        return;
      }
      if (held === "other") {
        throw refused("another manifest holds that version");
      }
    }
    throw new SyncError(
      `The relay at ${this.relay} has not confirmed the new manifest yet. It is sent again when this device reconnects; check commons status before trying again.`,
    );
  }

  /** The sync state for `commons status`. */
  status(): SyncStatusFile {
    // Read at the last status write; `#writeStatus` keeps it current.
    const status = this.client.status;
    const latest = this.membership.chain.latest;
    return {
      pid: process.pid,
      relay: this.relay,
      state: this.#removed ? "removed" : status.state,
      waitingForAdmin: this.#joining,
      outbox: status.outbox,
      lastSyncAt: this.#lastSyncAt,
      manifestVersion: this.membership.chain.version,
      epoch: latest.epoch,
      devices: latest.devices.length,
      admin: this.isAdmin,
      unshared: this.#unshared,
      updatedAt: this.#now(),
      ...(this.#failure === undefined ? {} : { failed: this.#failure }),
    };
  }

  #requireOn(): void {
    if (this.#failure !== undefined) {
      throw new SyncError(`Sync is off for this project. ${this.#failure}`);
    }
  }

  // Runs manifest-building work after any already queued.
  #serialManifest<T>(work: () => Promise<T>): Promise<T> {
    if (this.#failure !== undefined) {
      return Promise.reject(new SyncError(`Sync is off for this project. ${this.#failure}`));
    }
    const result = this.#manifestWork.then(work);
    this.#manifestWork = result.catch(() => undefined);
    return result;
  }

  // Runs background work, and reports a failure instead of letting it end the process.
  #background(work: Promise<unknown>): void {
    work.catch((error: unknown) => {
      this.#notice?.(
        `Sync had a problem: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  // The invites of a manifest that have not expired. New manifests keep the
  // expired ones too, until they are spent or a rotation drops them: dropping
  // one could strand a member whose spend, made in time, reaches this device
  // late. The web app does the same.
  // ponytail: expired, never-spent invites pile up toward the manifest's
  // 1,024-entry cap until a rotation; prune ones expired long ago if that bites.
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
            invites: latest.invites.filter((entry) => entry.key !== admission.invite),
          },
          this.#options.identity.keys.sign,
        ),
      );
      this.#notice?.(`Let ${terminalSafe(admission.name)} into the project.`);
    }
  }

  async #nextAdmission(
    latest: RelayManifest,
  ): Promise<{ device: string; invite: string; name: string } | undefined> {
    for (const invite of latest.invites) {
      const winner = this.#ledger.spend(invite.key)?.winner;
      if (winner === undefined) {
        continue;
      }

      const event = await this.#storedEvent(winner);
      if (event?.kind !== "MemberAdded" || event.body.device === undefined) {
        continue;
      }
      if (!spendInTime(event, invite)) {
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

  /**
   * Writes the status file. Writes run one at a time, and each builds the
   * status when its turn comes, so the newest state is always the one left
   * on disk. Two writes running at once could finish out of order: the older
   * one's rename last, leaving a stale state such as "joining" after
   * "removed".
   */
  #writeStatus(): Promise<void> {
    const run = this.#statusWrites.then(() => this.#writeStatusNow());
    this.#statusWrites = run.catch(() => undefined);
    return run;
  }

  // "In sync as of": the last time the client was live with nothing waiting,
  // while this device was listed.
  async #writeStatusNow(): Promise<void> {
    const { state, outbox } = this.client.status;
    if (state === "live") {
      this.#helloRefusals = 0;
    }
    if (state !== this.#lastState && !this.#removed) {
      if (state === "live") {
        this.#notice?.(`Connected to the relay at ${this.relay}.`);
      } else if (this.#lastState === "live" && state !== "stopped" && state !== "removed") {
        this.#notice?.(`Lost the relay at ${this.relay}. Retrying.`);
      }
      this.#lastState = state;
    }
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
