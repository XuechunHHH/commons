// Sync for one project (LLD-04 on LLD-05's keys): the relay connection, the
// intake that checks and applies what arrives, membership rebuilt from the
// event log, and the two jobs only the web app does:
//
// - An admin admits joiners. A joiner's MemberAdded arrives signed by its
//   one-time invite key; the admin's device then signs the next manifest,
//   which lists the new device and drops the spent invite. Only then can the
//   joiner's own device key connect.
// - A joiner connects first with the invite key, publishes its MemberAdded,
//   and once the relay accepts it, switches to its own device key, which the
//   relay lets in as soon as an admin has admitted it.

import {
  createInvite,
  createNextManifest,
  type DeviceKeys,
  deviceIdOf,
  type Event,
  type GraphStore,
  type JsonValue,
  type RelayManifest,
  type SigningKeyPair,
} from "@commons/core";
import {
  EventIntake,
  type EventSink,
  type IntakeOutcome,
  type SocketFactory,
  SyncClient,
  SyncMembership,
  sealForSync,
} from "@commons/core/sync";
import type { ProjectSyncView } from "../../shared/protocol";
import type { SnapshotSyncStore } from "./syncStore";

/** What an invite carries besides the project key: enough to open the project on a new device. */
export type InviteDetails = {
  /** The project's creator, whose retractions always count. */
  creator: string;
  name: string;
  goal: string | null;
  template: string | null;
  /** The verified manifest chain, first to last, so the joiner can check the relay. */
  chain: unknown[];
};

/** What `ProjectSync.open` needs. */
export type ProjectSyncOptions = {
  project: string;
  creator: string;
  /** This device's keys, and its member id. */
  device: DeviceKeys;
  member: string;
  store: SnapshotSyncStore;
  /** The Projector, which the intake applies verified events to. */
  sink: EventSink;
  /** The project's graph store, to read an applied event back. */
  graph: GraphStore;
  /** Project keys this device holds, by epoch. */
  projectKeys: ReadonlyMap<number, Uint8Array>;
  relayUrl: string;
  socket?: SocketFactory;
  /** While joining: the invite's one-time signing key, which signs this device's MemberAdded. */
  inviteKeys?: SigningKeyPair;
  /** Called after events from the relay were applied. */
  onReceive: () => void;
  /** Called when the connection's state or the outbox changes. */
  onStatus: () => void;
  now?: () => number;
  reconnectMaxMs?: number;
};

const SOCKET_RECONNECT_MAX_MS = 30_000;

/** One project's sync. */
export class ProjectSync {
  readonly #options: ProjectSyncOptions;
  readonly membership: SyncMembership;
  readonly #intake: EventIntake;
  readonly #deviceId: string;
  #client: SyncClient;
  #joining: boolean;
  #paused = false;
  #lastError: string | null = null;
  #statusTimer: ReturnType<typeof setInterval> | undefined;

  private constructor(
    options: ProjectSyncOptions,
    membership: SyncMembership,
    intake: EventIntake,
    deviceId: string,
  ) {
    this.#options = options;
    this.membership = membership;
    this.#intake = intake;
    this.#deviceId = deviceId;
    this.#joining = options.inviteKeys !== undefined;
    this.#client = this.#newClient(options.inviteKeys ?? options.device.sign);
  }

  /** Opens sync for a project whose manifest chain is already in `store`. */
  static async open(options: ProjectSyncOptions): Promise<ProjectSync> {
    const membership = await SyncMembership.open({
      project: options.project,
      chain: await options.store.manifests(),
      deviceKeys: options.device,
      projectKeys: options.projectKeys,
    });
    const intake = new EventIntake({
      project: options.project,
      creator: options.creator,
      sink: options.sink,
      store: options.store,
      membership,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    const deviceId = await deviceIdOf(options.device.sign.publicKey);
    return new ProjectSync(options, membership, intake, deviceId);
  }

  #newClient(signer: SigningKeyPair): SyncClient {
    const options = this.#options;
    return new SyncClient({
      relayUrl: options.relayUrl,
      project: options.project,
      signer,
      store: options.store,
      intake: this.#intake,
      chain: this.membership.chain,
      ...(options.socket === undefined ? {} : { socket: options.socket }),
      ...(options.now === undefined ? {} : { now: options.now }),
      reconnectMaxMs: options.reconnectMaxMs ?? SOCKET_RECONNECT_MAX_MS,
      onReceive: (outcomes) => {
        if (outcomes.some((outcome) => outcome.status === "applied")) {
          options.onReceive();
          void this.#admit(outcomes);
        }
        options.onStatus();
      },
      onManifest: () => {
        options.onStatus();
      },
      onReject: (_eventId, reason) => {
        this.#lastError = reason;
        options.onStatus();
      },
      onError: (message) => {
        this.#lastError = message;
      },
    });
  }

  /** Whether this device is an admin of the latest manifest, so it can invite and admit. */
  get isAdmin(): boolean {
    return this.membership.chain.latest.admins.includes(this.#deviceId);
  }

  /** Whether this device is waiting for an admin to let it in. */
  get waiting(): boolean {
    return !this.#joining && !this.membership.chain.latest.devices.includes(this.#deviceId);
  }

  /** The connection as the screens show it. */
  view(): ProjectSyncView {
    const status = this.#client.status;
    const state = this.#paused
      ? "paused"
      : this.#joining
        ? "joining"
        : this.waiting
          ? "waiting"
          : status.state === "live"
            ? "live"
            : status.state === "connecting" || status.state === "joining"
              ? "connecting"
              : "offline";
    return {
      state,
      outbox: status.outbox,
      lastAckMs: status.lastAckMs ?? null,
      relayUrl: this.#options.relayUrl,
      lastError: this.#lastError,
    };
  }

  async start(): Promise<void> {
    if (!this.#paused) {
      await this.#client.start();
    }
    // The client reports acknowledgements through its status only, so the
    // status bar polls it while the project is open.
    this.#statusTimer ??= setInterval(() => this.#options.onStatus(), STATUS_POLL_MS);
  }

  pause(): void {
    this.#paused = true;
    this.#client.pause();
    this.#options.onStatus();
  }

  async resume(): Promise<void> {
    this.#paused = false;
    await this.#client.resume();
    this.#options.onStatus();
  }

  stop(): void {
    clearInterval(this.#statusTimer);
    this.#statusTimer = undefined;
    this.#client.stop();
  }

  /** The current epoch and its key. */
  #epochKey(): { epoch: number; key: Uint8Array } {
    const epoch = this.membership.chain.latest.epoch;
    const key = this.#options.projectKeys.get(epoch);
    if (key === undefined) {
      throw new Error("this device has no key for the project's current epoch");
    }
    return { epoch, key };
  }

  /** Seals a local event with this device's key and sends it, or keeps it in the outbox. */
  async publish(event: Event): Promise<void> {
    const { epoch, key } = this.#epochKey();
    const signer = this.#joining
      ? (this.#options.inviteKeys as SigningKeyPair)
      : this.#options.device.sign;
    const sealed = await sealForSync(event, {
      project: this.#options.project,
      epoch,
      projectKey: key,
      signer,
    });
    await this.#client.publish(event, sealed);
    this.#options.onStatus();
  }

  /**
   * Finishes joining: once the relay has accepted the invite-signed
   * MemberAdded, connects with this device's own key. The relay lets it in
   * as soon as an admin's next manifest lists it.
   */
  async finishJoin(): Promise<void> {
    if (!this.#joining) {
      return;
    }
    this.#client.stop();
    this.#joining = false;
    this.#client = this.#newClient(this.#options.device.sign);
    await this.start();
  }

  // Waits until the connection is live, or throws after INVITE_WAIT_MS.
  async #waitLive(): Promise<void> {
    const deadline = Date.now() + INVITE_WAIT_MS;
    while (this.#client.status.state !== "live") {
      if (this.#paused) {
        throw new Error("sync is paused, so the invite can't reach the relay");
      }
      if (Date.now() > deadline) {
        throw new Error("the relay can't be reached right now");
      }
      await new Promise((resolve) => setTimeout(resolve, LIVE_POLL_MS));
    }
  }

  /** Whether everything this device wrote has reached the relay. */
  get flushed(): boolean {
    return this.#client.status.outbox === 0;
  }

  /**
   * Creates an invite: a one-time key in the next manifest, and its bundle
   * on the relay. Returns the link to share. Only an admin can.
   */
  async invite(site: string, details: Omit<InviteDetails, "chain">): Promise<string> {
    if (!this.isAdmin) {
      throw new Error("only an admin of the project can invite");
    }
    // The manifest and the bundle go to the relay at once, so the connection must be up.
    await this.#waitLive();
    const { epoch, key } = this.#epochKey();
    const latest = this.membership.chain.latest;
    // The joiner gets the chain up to now. The manifest that lists this
    // invite isn't signed yet (it needs the invite's key), so the relay sends
    // it, and any later ones, when the joiner connects.
    const members: InviteDetails = {
      ...details,
      chain: await this.#options.store.manifests(),
    };
    const created = await createInvite({
      site,
      project: this.#options.project,
      epoch,
      projectKey: key,
      members: members as unknown as JsonValue,
      now: (this.#options.now ?? Date.now)(),
    });
    const next = await createNextManifest(
      latest,
      {
        admins: latest.admins,
        devices: latest.devices,
        invites: [...latest.invites, created.manifestEntry],
      },
      this.#options.device.sign,
    );
    await this.#client.publishManifest(next);
    if (!(await this.#client.putInvite(created.bundle))) {
      throw new Error("the relay didn't take the invite");
    }
    return created.link;
  }

  /**
   * As an admin: lists the devices of new members who joined by invite, and
   * drops their spent invites, in one new manifest.
   */
  async #admit(outcomes: readonly IntakeOutcome[]): Promise<void> {
    if (!this.isAdmin) {
      return;
    }
    const latest = this.membership.chain.latest;
    const openInvites = new Set(latest.invites.map((entry) => entry.key));
    const admitted: string[] = [];
    const spent = new Set<string>();
    for (const outcome of outcomes) {
      if (outcome.status !== "applied" || outcome.eventId === null) {
        continue;
      }
      const stored = await this.#options.store.get(outcome.eventId);
      if (stored === undefined || !openInvites.has(stored.envelope.device)) {
        continue;
      }
      const device = await this.#joinedDevice(outcome.eventId);
      if (device !== null && !latest.devices.includes(device)) {
        admitted.push(device);
        spent.add(stored.envelope.device);
      }
    }
    if (admitted.length === 0) {
      return;
    }
    const next: RelayManifest = await createNextManifest(
      latest,
      {
        admins: latest.admins,
        devices: [...latest.devices, ...admitted],
        invites: latest.invites.filter((entry) => !spent.has(entry.key)),
      },
      this.#options.device.sign,
    );
    await this.#client.publishManifest(next);
    this.#options.onStatus();
  }

  // The device a MemberAdded names, read back from the event the intake applied.
  async #joinedDevice(eventId: string): Promise<string | null> {
    const rows = await this.#options.graph.run("MATCH (e:Event {id: $id}) RETURN e.json AS json", {
      id: eventId,
    });
    const json = rows[0]?.json;
    if (typeof json !== "string") {
      return null;
    }
    const event = JSON.parse(json) as { kind?: unknown; body?: { device?: { sign?: unknown } } };
    const sign = event.body?.device?.sign;
    return event.kind === "MemberAdded" && typeof sign === "string" ? sign : null;
  }
}

/** How long making an invite waits for the relay connection. */
export const INVITE_WAIT_MS = 10_000;

/** How often that wait checks the connection. */
const LIVE_POLL_MS = 50;

/** How often an open project's sync status is read again for the status bar. */
export const STATUS_POLL_MS = 1_000;
