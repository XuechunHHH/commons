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
  MAX_NAME_LENGTH,
  MAX_TEXT_LENGTH,
  MEMBER_ID_PATTERN,
  parseHlc,
  type RelayManifest,
  type SigningKeyPair,
} from "@commons/core";
import {
  EventIntake,
  type EventSink,
  failReplay,
  InviteLedger,
  MemorySyncStore,
  REMOVED_MESSAGE,
  rejectMessage,
  type SocketFactory,
  SyncClient,
  SyncMembership,
  sealForSync,
} from "@commons/core/sync";
import { BUILT_IN_TEMPLATES } from "@commons/core/work";
import type { ProjectSyncView } from "../../shared/protocol";
import { WriteError } from "../project";
import type { SnapshotSyncStore } from "./syncStore";

/** Thrown when an invite can't be made or used. The message is for the person. */
export class InviteError extends Error {
  override readonly name = "InviteError";
}

/** What an invite carries besides the project key: enough to open the project on a new device. */
export type InviteDetails = {
  /** The project's creator, whose retractions always count. */
  creator: string;
  name: string;
  goal: string | null;
  /** The id of the project's built-in template, if it has one. */
  template: string | null;
};

/**
 * The invite payload as both apps write it (the daemon's `InviteProject`),
 * so a link made by `commons invite` opens in the browser and the other way
 * round. `goal` is a string, "" for none; `template` is the whole template.
 */
type InvitePayload = {
  name: string;
  goal: string;
  creator: string;
  template: unknown;
  /** The verified manifest chain, first to last, so the joiner can check the relay. */
  manifests: unknown[];
};

/** The most manifests an invite may carry: each invite and admission adds one. */
export const MAX_INVITE_MANIFESTS = 10_000;

/** Reads an invite payload from either app, or null when it isn't one. */
export function readInvitePayload(
  value: unknown,
): { details: InviteDetails; manifests: unknown[] } | null {
  const record = value as Partial<InvitePayload> | null;
  // The same limits an event's fields have, so the project record can't
  // hold what no event could.
  if (
    typeof record !== "object" ||
    record === null ||
    typeof record.name !== "string" ||
    record.name.trim() === "" ||
    record.name.length > MAX_NAME_LENGTH ||
    !(
      record.goal === null ||
      (typeof record.goal === "string" && record.goal.length <= MAX_TEXT_LENGTH)
    ) ||
    typeof record.creator !== "string" ||
    !MEMBER_ID_PATTERN.test(record.creator) ||
    !Array.isArray(record.manifests) ||
    record.manifests.length === 0 ||
    record.manifests.length > MAX_INVITE_MANIFESTS
  ) {
    return null;
  }
  const template = record.template as { id?: unknown } | string | null | undefined;
  const templateId =
    typeof template === "string" ? template : typeof template?.id === "string" ? template.id : null;
  return {
    details: {
      creator: record.creator,
      name: record.name,
      goal: record.goal === "" ? null : (record.goal ?? null),
      template: templateId,
    },
    manifests: record.manifests,
  };
}

/** The payload this app seals into an invite. Exported for the test that the daemon reads it. */
export function invitePayload(details: InviteDetails, manifests: unknown[]): InvitePayload {
  return {
    name: details.name,
    goal: details.goal ?? "",
    creator: details.creator,
    // The daemon reads a whole template, so the service always names one.
    template: BUILT_IN_TEMPLATES.find((item) => item.id === details.template) ?? null,
    manifests,
  };
}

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
  #manifestWork: Promise<void> = Promise.resolve();
  // When this device was last live with nothing waiting to send.
  #syncedAt: number | null = null;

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
    // Membership and the invite ledger are rebuilt from every stored
    // envelope, through the projector, which answers "duplicate" for what
    // the graph holds. So after a reload a member's added device, a rotated
    // key from a KeyRotated, and every invite spend are known again.
    const ledger = new InviteLedger();
    const now = options.now === undefined ? {} : { now: options.now };
    await new EventIntake({
      project: options.project,
      creator: options.creator,
      sink: options.sink,
      store: new MemorySyncStore(),
      membership,
      ledger,
      ...now,
      // A failure here would open the project with membership missing an
      // event: stop with an error that names only the event, and the project
      // opens to read (see WorkerService).
      onError: failReplay,
    }).receive(await options.store.list());
    const intake = new EventIntake({
      project: options.project,
      creator: options.creator,
      sink: options.sink,
      store: options.store,
      membership,
      ledger,
      ...now,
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
          void this.#admitAll();
        }
        options.onStatus();
      },
      onManifest: () => {
        options.onStatus();
      },
      onReject: (eventId, reason, retryAfterMs) => {
        this.#lastError = rejectMessage(reason, {
          eventId,
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        });
        options.onStatus();
      },
      onRemoved: () => {
        this.#lastError = REMOVED_MESSAGE;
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

  /** Whether this device is still joining, or waiting for an admin to let it in. */
  get joiningOrWaiting(): boolean {
    return this.#joining || this.waiting;
  }

  /** Whether this device is waiting for an admin to let it in. */
  get waiting(): boolean {
    return !this.#joining && !this.membership.chain.latest.devices.includes(this.#deviceId);
  }

  /** The connection as the screens show it. */
  view(): ProjectSyncView {
    const status = this.#client.status;
    // Synced means live with nothing waiting to send, as on the daemon. The
    // status poll reads this every second, so the time is within a second.
    if (status.state === "live" && status.outbox === 0 && !this.#paused && !this.#joining) {
      this.#syncedAt = (this.#options.now ?? Date.now)();
    }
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
      syncedAt: this.#syncedAt,
      relayUrl: this.#options.relayUrl,
      lastError: this.#lastError,
    };
  }

  async start(): Promise<void> {
    if (!this.#paused) {
      await this.#client.start();
    }
    // A joiner may have arrived while this device was closed.
    void this.#admitAll();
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
    // A project opened while paused never started the status poll.
    this.#statusTimer ??= setInterval(() => this.#options.onStatus(), STATUS_POLL_MS);
    void this.#admitAll();
    this.#options.onStatus();
  }

  stop(): void {
    clearInterval(this.#statusTimer);
    this.#statusTimer = undefined;
    this.#client.stop();
  }

  /** The current epoch and its key. */
  #epochKey(): { epoch: number; key: Uint8Array } {
    const latest = this.membership.chain.latest;
    const epoch = latest.epoch;
    // A key held on this device, or one membership opened from a KeyRotated.
    const key =
      this.#options.projectKeys.get(epoch) ??
      (latest.keyId === null ? undefined : this.membership.projectKeyFor(epoch, latest.keyId));
    if (key === undefined) {
      throw new Error("this device has no key for the project's current epoch");
    }
    return { epoch, key };
  }

  /** Seals a local event with this device's key and sends it, or keeps it in the outbox. */
  async publish(event: Event): Promise<void> {
    if (this.#joining && !(event.kind === "MemberAdded" && event.body.invite !== undefined)) {
      // An invite key may sign only this device's own MemberAdded, so other
      // writes wait until the device has its own key on the relay.
      throw new WriteError(
        "This device is still joining the project. Try again once it shows as synced.",
      );
    }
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
    // The new client exists before the old one stops, so a failure here
    // leaves this device joining with the invite key, ready to try again.
    const client = this.#newClient(this.#options.device.sign);
    this.#client.stop();
    this.#client = client;
    this.#joining = false;
    await this.start();
  }

  /** Shows a problem in the status, for a step the hub runs. */
  noteError(message: string): void {
    this.#lastError = message;
    this.#options.onStatus();
  }

  // Waits until the connection is live, or throws after INVITE_WAIT_MS.
  async #waitLive(): Promise<void> {
    const deadline = Date.now() + INVITE_WAIT_MS;
    while (this.#client.status.state !== "live") {
      if (this.#paused) {
        throw new InviteError(
          "Sync is paused on this device. Resume it in Settings to make an invite.",
        );
      }
      if (Date.now() > deadline) {
        throw new InviteError("The relay can't be reached right now. Try again in a moment.");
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
  async invite(site: string, details: InviteDetails): Promise<{ link: string; expiresAt: number }> {
    if (!this.isAdmin) {
      throw new InviteError("Only the project's admins can invite people.");
    }
    // The manifest and the bundle go to the relay at once, so the connection must be up.
    await this.#waitLive();
    return this.#serial(() => this.#makeInvite(site, details));
  }

  async #makeInvite(
    site: string,
    details: InviteDetails,
  ): Promise<{ link: string; expiresAt: number }> {
    const { epoch, key } = this.#epochKey();
    const latest = this.membership.chain.latest;
    // The joiner gets the chain up to now. The manifest that lists this
    // invite isn't signed yet (it needs the invite's key), so the relay sends
    // it, and any later ones, when the joiner connects.
    const members = invitePayload(details, await this.#options.store.manifests());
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
        // ponytail: expired invites stay listed. Dropping one could strand a
        // joiner whose spend reaches this device late; the relay refuses an
        // expired invite's signature on its own.
        invites: [...latest.invites, created.manifestEntry],
      },
      this.#options.device.sign,
    );
    await this.#client.publishManifest(next);
    if (!(await this.#client.putInvite(created.bundle))) {
      throw new InviteError("The relay didn't take the invite. Try again in a moment.");
    }
    return { link: created.link, expiresAt: created.manifestEntry.expiresAt };
  }

  // Runs manifest changes one at a time, so each is built on the one before.
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#manifestWork.then(work);
    this.#manifestWork = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  // Admits every pending joiner, reporting a failure in the status instead of throwing.
  #admitAll(): Promise<void> {
    return this.#serial(() => this.#admit()).catch((error: unknown) => {
      this.#lastError = error instanceof Error ? error.message : String(error);
      this.#options.onStatus();
    });
  }

  /**
   * As an admin: lists the devices of new members who joined by invite, and
   * drops their spent invites, in one new manifest. It reads the invite
   * ledger, which is rebuilt from what is stored, not only what just arrived,
   * so a joiner whose MemberAdded came while this device was closed, or whose
   * admission failed, is let in on the next try.
   */
  async #admit(): Promise<void> {
    if (!this.isAdmin) {
      return;
    }
    const latest = this.membership.chain.latest;
    const openInvites = new Set(latest.invites.map((entry) => entry.key));
    if (openInvites.size === 0) {
      return;
    }
    // The ledger knows each invite's winning spend: the lowest event ID, as core counts it.
    const winners = new Map<string, string>();
    for (const invite of openInvites) {
      const winner = this.#intake.ledger.spend(invite)?.winner;
      if (winner !== undefined) {
        winners.set(invite, winner);
      }
    }
    const joined = new Map<string, JoinedMember | null>();
    for (const eventId of winners.values()) {
      joined.set(eventId, await this.#joinedDevice(eventId));
    }
    const { admitted, spent } = chooseAdmissions({
      winners,
      joined,
      expiresAt: new Map(latest.invites.map((entry) => [entry.key, entry.expiresAt])),
      listed: latest.devices,
      memberOf: (device) => this.membership.log.registry.memberOf(device),
    });
    if (spent.size === 0) {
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
  async #joinedDevice(eventId: string): Promise<JoinedMember | null> {
    const rows = await this.#options.graph.run("MATCH (e:Event {id: $id}) RETURN e.json AS json", {
      id: eventId,
    });
    const json = rows[0]?.json;
    if (typeof json !== "string") {
      return null;
    }
    const event = JSON.parse(json) as {
      kind?: unknown;
      hlc?: unknown;
      body?: { member?: unknown; invite?: unknown; device?: { sign?: unknown } };
    };
    const sign = event.body?.device?.sign;
    const member = event.body?.member;
    const invite = event.body?.invite;
    if (
      event.kind !== "MemberAdded" ||
      typeof sign !== "string" ||
      typeof member !== "string" ||
      typeof invite !== "string" ||
      typeof event.hlc !== "string"
    ) {
      return null;
    }
    return { device: sign, member, invite, at: parseHlc(event.hlc).ms };
  }
}

/** What a joiner's MemberAdded says: its device, its member, and the invite that signed it. */
export type JoinedMember = {
  device: string;
  member: string;
  invite: string;
  /** The MemberAdded's clock time, in ms since the epoch. */
  at: number;
};

/**
 * Which devices an admin lets in, and which invites that spends. For each
 * open invite's winning MemberAdded: it must name that invite, and this
 * device's membership log must have accepted its member for the device, and
 * its clock must be before the invite's expiry. The daemon uses the same
 * rules, so every admin lets in the same devices.
 */
export function chooseAdmissions(input: {
  winners: ReadonlyMap<string, string>;
  joined: ReadonlyMap<string, JoinedMember | null>;
  /** Each listed invite's expiry, in ms since the epoch. */
  expiresAt: ReadonlyMap<string, number>;
  listed: readonly string[];
  memberOf: (device: string) => string | undefined;
}): { admitted: string[]; spent: Set<string> } {
  const admitted: string[] = [];
  const spent = new Set<string>();
  for (const [invite, eventId] of input.winners) {
    const joined = input.joined.get(eventId) ?? null;
    if (joined === null || joined.invite !== invite) {
      continue;
    }
    // A spend counts only if it was written before the invite expired.
    const expiresAt = input.expiresAt.get(invite);
    if (expiresAt === undefined || !(joined.at < expiresAt)) {
      continue;
    }
    if (input.memberOf(joined.device) !== joined.member) {
      continue;
    }
    spent.add(invite);
    if (!input.listed.includes(joined.device)) {
      admitted.push(joined.device);
    }
  }
  return { admitted, spent };
}

/** How long making an invite waits for the relay connection. */
export const INVITE_WAIT_MS = 10_000;

/** How often that wait checks the connection. */
const LIVE_POLL_MS = 50;

/** How often an open project's sync status is read again for the status bar. */
export const STATUS_POLL_MS = 1_000;
