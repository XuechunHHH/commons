// What a device trusts about membership when it syncs: the manifest chain it
// verified itself, and the deterministic rules LLD-04 adds for writes made
// off the relay (over files, snapshots, or peer to peer).
//
// - Epoch rule: an event signed under epoch E counts only if its device, or
//   its invite key, was listed by a manifest of epoch E. The relay checks
//   the latest manifest; this rule lets every peer decide the same way for
//   events that never went through the relay.
// - Invite rule: an invite key spends on one `MemberAdded`. When peers saw
//   different ones, the lowest event ID wins everywhere.
//
// `DeviceRegistry` (LLD-05) still decides which member a device signs for.
// Until core has `DeviceAdded`, `DeviceRemoved`, and `KeyRotated` events,
// callers fill it by hand; `membershipAuthorizer` combines the two.

import { compareCodeUnits } from "../canonical.js";
import { CryptoVerifyError, fromBase64Url } from "../crypto/bytes.js";
import type { DeviceRegistry } from "../crypto/devices.js";
import type { SignerKind } from "../crypto/envelope.js";
import {
  type DeviceKeys,
  deviceIdOf,
  memberIdOf,
  projectKeyId,
  SIGN_PUBLIC_KEY_BYTES,
} from "../crypto/keys.js";
import { manifestHash, type RelayManifest, verifyManifest } from "../crypto/manifest.js";
import { MembershipLog, type MembershipRecord } from "../crypto/membership-log.js";
import { openRotatedProjectKey } from "../crypto/rotation.js";

/**
 * A project's manifest chain as this device verified it, first to last. It
 * only grows: a manifest that does not follow the last one is refused, so a
 * relay cannot roll a device back to an older membership.
 */
export class ManifestChain {
  readonly #chain: RelayManifest[] = [];
  /** Device and invite keys listed by any manifest of each epoch. */
  readonly #keysByEpoch = new Map<number, Set<string>>();

  private constructor(readonly project: string) {}

  /** Verifies a stored chain from its first manifest. */
  static async fromChain(project: string, chain: readonly unknown[]): Promise<ManifestChain> {
    const result = new ManifestChain(project);
    for (const manifest of chain) {
      await result.append(manifest);
    }
    if (result.#chain.length === 0) {
      throw new CryptoVerifyError("the manifest chain is empty");
    }
    return result;
  }

  get latest(): RelayManifest {
    return this.#chain[this.#chain.length - 1] as RelayManifest;
  }

  get version(): number {
    return this.#chain.length;
  }

  /** The manifest of `version`, if held. */
  at(version: number): RelayManifest | undefined {
    return this.#chain[version - 1];
  }

  /** Every manifest after `version`, to send to a relay that is behind. */
  after(version: number): RelayManifest[] {
    return this.#chain.slice(Math.max(0, version));
  }

  /**
   * Adds the next manifest after checking it follows the last one. Returns
   * false for a copy of one already held; throws `CryptoVerifyError` for a
   * manifest that conflicts with the chain or skips a version.
   */
  async append(untrusted: unknown): Promise<boolean> {
    const previous = this.#chain.length === 0 ? null : this.latest;
    const candidate = untrusted as { version?: unknown };
    if (
      previous !== null &&
      typeof candidate?.version === "number" &&
      candidate.version <= previous.version
    ) {
      const held = this.#chain[candidate.version - 1];
      if (held !== undefined && (await manifestHash(untrusted)) === (await manifestHash(held))) {
        return false;
      }
      throw new CryptoVerifyError("manifest conflicts with the verified chain");
    }
    const next = await verifyManifest(untrusted, previous);
    if (next.project !== this.project) {
      throw new CryptoVerifyError("manifest is for another project");
    }
    if (this.latest !== previous && this.#chain.length > 0) {
      throw new CryptoVerifyError("manifest chain changed during the check");
    }
    this.#chain.push(next);
    const keys = this.#keysByEpoch.get(next.epoch) ?? new Set<string>();
    for (const device of next.devices) {
      keys.add(device);
    }
    for (const invite of next.invites) {
      keys.add(invite.key);
    }
    this.#keysByEpoch.set(next.epoch, keys);
    return true;
  }

  /** Whether any verified manifest listed `key` as a device. */
  listedEver(key: string): boolean {
    return this.#chain.some((manifest) => manifest.devices.includes(key));
  }

  /** The epoch rule: whether a manifest of `epoch` listed `key` as a device or invite key. */
  listedInEpoch(key: string, epoch: number): boolean {
    return this.#keysByEpoch.get(epoch)?.has(key) ?? false;
  }
}

/** The invite rule: of several `MemberAdded` event IDs signed by one invite key, the winner. */
export function inviteWinner(eventIds: Iterable<string>): string | undefined {
  let winner: string | undefined;
  for (const id of eventIds) {
    if (winner === undefined || compareCodeUnits(id, winner) < 0) {
      winner = id;
    }
  }
  return winner;
}

/** What a device saw for one invite key. */
export interface InviteSpend {
  readonly invite: string;
  readonly winner: string;
  /** Other `MemberAdded` events signed by the same invite key, which do not count. */
  readonly losers: readonly string[];
}

/**
 * Tracks every `MemberAdded` signed by each invite key, so a device can say
 * which one counts. The relay lets one through per invite; a second one can
 * only arrive off the relay.
 */
export class InviteLedger {
  readonly #seen = new Map<string, Set<string>>();
  readonly #epochs = new Map<string, number>();

  /**
   * Records an invite-signed event, and the epoch the invite was first spent
   * in. Returns the invite's state after it.
   */
  record(invite: string, eventId: string, epoch?: number): InviteSpend {
    const ids = this.#seen.get(invite) ?? new Set<string>();
    ids.add(eventId);
    this.#seen.set(invite, ids);
    if (epoch !== undefined && !this.#epochs.has(invite)) {
      this.#epochs.set(invite, epoch);
    }
    return this.spend(invite) as InviteSpend;
  }

  /**
   * The epoch an invite this device saw spent was first spent in, or
   * undefined. Membership refuses a spent invite, so the intake uses this
   * to still take in another spend of the same invite, which may be the
   * lower event ID that wins everywhere.
   */
  spentIn(invite: string): number | undefined {
    return this.#epochs.get(invite);
  }

  spend(invite: string): InviteSpend | undefined {
    const ids = this.#seen.get(invite);
    const winner = ids === undefined ? undefined : inviteWinner(ids);
    if (ids === undefined || winner === undefined) {
      return undefined;
    }
    const losers = [...ids].filter((id) => id !== winner).sort(compareCodeUnits);
    return { invite, winner, losers };
  }

  /** Whether `eventId` is the winning `MemberAdded` of `invite`, given what this device saw. */
  isWinner(invite: string, eventId: string): boolean {
    return this.spend(invite)?.winner === eventId;
  }
}

/**
 * `OpenEnvelopeInput.isAuthorDevice` for sync: the registry decides which
 * member a device signs for, and the chain applies the epoch rule. An invite
 * key is not spent here: `EventIntake` records it in its `InviteLedger`.
 */
export function membershipAuthorizer(
  registry: DeviceRegistry,
  chain: ManifestChain,
): (author: string, device: string, epoch: number) => SignerKind | false {
  return (author, device, epoch) => {
    if (!chain.listedInEpoch(device, epoch)) {
      return false;
    }
    return registry.authorize(author, device, epoch);
  };
}

/**
 * The member ID a device would have as its member's first device: the hash
 * of its signing key (LLD-05). The relay uses it to tell which authors a
 * manifest vouches for.
 */
export async function memberIdOfDevice(device: string): Promise<string> {
  return memberIdOf(await fromBase64Url(device, "device", SIGN_PUBLIC_KEY_BYTES));
}

/** The kinds `MembershipLog` applies. */
export const MEMBERSHIP_EVENT_KINDS: ReadonlySet<string> = new Set([
  "MemberAdded",
  "DeviceAdded",
  "DeviceRemoved",
  "KeyRotated",
]);

export interface SyncMembershipOptions {
  readonly project: string;
  /** The verified manifest chain this device holds, first to last. */
  readonly chain: readonly unknown[];
  /** This device's keys: the box key opens the project keys of later epochs. */
  readonly deviceKeys: DeviceKeys;
  /** Project keys this device already holds, by epoch, such as epoch 0's from the invite. */
  readonly projectKeys?: ReadonlyMap<number, Uint8Array>;
}

/**
 * Membership for sync, rebuilt from the event log (LLD-05's `MembershipLog`)
 * on top of the manifest chain, plus the project keys this device can open.
 *
 * - `authorize` is the epoch rule (`ManifestChain.listedInEpoch`) and the
 *   log's own check together.
 * - `apply` feeds each opened membership event to the log. One refused only
 *   because another has not arrived yet (a `DeviceAdded` before its
 *   member's `MemberAdded`, or a `KeyRotated` before its manifest) is kept
 *   and applied again after every change, until nothing more applies.
 * - An applied `KeyRotated` opens the next epoch's project key with this
 *   device's box key, so `projectKeyFor` has it.
 */
export class SyncMembership {
  readonly chain: ManifestChain;
  readonly log: MembershipLog;
  readonly #deviceKeys: DeviceKeys;
  readonly #device: string;
  /** Project keys by key ID. */
  readonly #keys = new Map<string, Uint8Array>();
  readonly #waiting = new Map<string, MembershipRecord>();

  private constructor(
    chain: ManifestChain,
    log: MembershipLog,
    deviceKeys: DeviceKeys,
    device: string,
  ) {
    this.chain = chain;
    this.log = log;
    this.#deviceKeys = deviceKeys;
    this.#device = device;
  }

  static async open(options: SyncMembershipOptions): Promise<SyncMembership> {
    const chain = await ManifestChain.fromChain(options.project, options.chain);
    const log = await MembershipLog.create(options.project, options.chain);
    const membership = new SyncMembership(
      chain,
      log,
      options.deviceKeys,
      await deviceIdOf(options.deviceKeys.sign.publicKey),
    );
    for (const [epoch, key] of options.projectKeys ?? []) {
      membership.#keys.set(await projectKeyId(options.project, epoch, key), key);
    }
    return membership;
  }

  /** For `OpenEnvelopeInput.isAuthorDevice`. */
  async authorize(author: string, device: string, epoch: number): Promise<SignerKind | false> {
    if (!this.chain.listedInEpoch(device, epoch)) {
      return false;
    }
    return this.log.authorize(author, device, epoch);
  }

  /** The project key with this key ID, if this device holds it. */
  projectKeyFor(_epoch: number, keyId: string): Uint8Array | undefined {
    return this.#keys.get(keyId);
  }

  /**
   * Brings the log up to the chain, after the client appended verified
   * manifests to it. Returns whether anything changed that held events may
   * now need.
   */
  async syncManifests(): Promise<boolean> {
    if (this.log.manifest.version >= this.chain.version) {
      return false;
    }
    for (const manifest of this.chain.after(this.log.manifest.version)) {
      await this.log.appendManifest(manifest);
    }
    await this.#retryWaiting();
    return true;
  }

  /**
   * Applies one opened membership event. Returns whether membership or the
   * key ring changed, so the caller tries its held events again.
   */
  async apply(record: MembershipRecord): Promise<boolean> {
    if (!MEMBERSHIP_EVENT_KINDS.has(record.event.kind)) {
      return false;
    }
    const outcome = await this.log.apply(record);
    if (!outcome.applied) {
      this.#waiting.set(record.id, record);
      return false;
    }
    await this.#afterApplied(record);
    await this.#retryWaiting();
    return true;
  }

  async #afterApplied(record: MembershipRecord): Promise<void> {
    const { event } = record;
    if (event.kind !== "KeyRotated") {
      return;
    }
    const manifest = this.chain.at(this.#versionOf(event.body.epoch));
    if (manifest === undefined) {
      return;
    }
    const previous = this.chain.at(manifest.version - 1);
    if (previous === undefined) {
      return;
    }
    try {
      const key = await openRotatedProjectKey({
        rotation: event.body.rotation,
        previous,
        manifest,
        device: this.#device,
        boxKeys: this.#deviceKeys.box,
      });
      this.#keys.set(await projectKeyId(this.chain.project, event.body.epoch, key), key);
    } catch {
      // This device was removed in the rotation, or holds no box in it:
      // it keeps the keys it had and cannot read the new epoch.
    }
  }

  /** The version of the manifest that rotated to `epoch`: the first one of that epoch. */
  #versionOf(epoch: number): number {
    for (let version = 1; version <= this.chain.version; version += 1) {
      if (this.chain.at(version)?.epoch === epoch) {
        return version;
      }
    }
    return 0;
  }

  async #retryWaiting(): Promise<void> {
    let progress = true;
    while (progress && this.#waiting.size > 0) {
      progress = false;
      for (const [id, record] of [...this.#waiting]) {
        if ((await this.log.apply(record)).applied) {
          this.#waiting.delete(id);
          await this.#afterApplied(record);
          progress = true;
        }
      }
    }
  }

  /** This device's ID, base64url of its signing key. */
  get device(): string {
    return this.#device;
  }
}
