// Rebuilds who may sign from the event log, so every peer derives the same
// membership from the same events and the relay's manifest chain.
//
// Inputs:
// - the relay manifest chain, first to last, which lists device and invite
//   keys (never names) and, at each rotation, the epoch and key ID;
// - the membership events, each with the device and epoch that
//   `openEnvelope` reported for it: `MemberAdded`, `DeviceAdded`,
//   `DeviceRemoved`, and `KeyRotated` (LLD-02).
//
// Pass `authorize` to `openEnvelope` as `isAuthorDevice`, and
// `isInviteMemberAdded` as `isMemberAdded`, then `apply` each opened
// membership event in event order. A peer that replays its stored events
// through `rebuild` gets the same registry.
//
// Rules, each checked here and not trusted from the event:
// - A device listed in a manifest, whose hash is the member ID, may sign for
//   that member: that is how the project's creator, and any member an admin
//   admits directly, start. Their `MemberAdded` then records the box key.
// - An invite key may sign one `MemberAdded` that adds its own author, whose
//   member ID is the hash of the new device's signing key. That device then
//   signs for the member from the invite's epoch on.
// - `DeviceAdded` must be signed by a current device of the member.
// - `DeviceRemoved` must be signed by a current device of the member, or of
//   an admin in the manifest of that epoch.
// - `KeyRotated` must verify against the manifest chain. Devices the new
//   manifest drops are removed from its epoch on.
// See `DeviceRegistry` for what this cannot refuse.

import { compareEventOrder, type Event, type EventOf, parseEvent } from "../events.js";
import {
  CryptoFormatError,
  CryptoVerifyError,
  fromBase64Url,
  parseDecryptedJson,
} from "./bytes.js";
import { verifyDeviceProof } from "./device-proof.js";
import { DeviceRegistry } from "./devices.js";
import type { OpenedEnvelope, SignerKind } from "./envelope.js";
import { memberIdOf, SIGN_PUBLIC_KEY_BYTES } from "./keys.js";
import { manifestHash, type RelayManifest, verifyManifest } from "./manifest.js";
import { KeyRotationError, type KeyRotationRefusal, verifyKeyRotation } from "./rotation.js";
import { checkDerivedProjectId } from "./validate.js";

/** A membership event as `openEnvelope` opened it. */
export interface MembershipRecord {
  readonly id: string;
  readonly event: Event;
  /** The device (or invite key) that signed the envelope. */
  readonly device: string;
  readonly epoch: number;
  readonly via: SignerKind;
}

/** What `apply` did with one event. */
/** Why the log refused a membership event. Callers may branch on these. */
export type MembershipRefusal =
  | "a DeviceRemoved must be sealed in the epoch it takes effect from"
  | "an invite key cannot become a device"
  | "DeviceAdded is not signed by a current device of the member"
  | "DeviceRemoved is not signed by a current device"
  | "device already belongs to another member"
  | "event is for another project"
  | "invite is spent, for another epoch, or not an invite"
  | "member ID is not the hash of the device's signing key"
  | "MemberAdded has no device keys"
  | "MemberAdded is signed by neither an invite nor its own listed device"
  | "MemberAdded must be written by the member it adds"
  | "not a membership event"
  | "only an admin removes a device that is not yet added"
  | "only the member or an admin removes a device"
  | "the device does not belong to that member"
  | "the device's proof of holding its key does not verify"
  | "the event does not parse"
  | "the record's epoch is not a non-negative integer"
  | "the relay's chain does not hold the rotation's manifest yet"
  | "the rotation is for another project"
  | "the rotation is not signed by the admin who signed its manifest"
  | "the rotation does not match the manifest that rotates to its epoch"
  | "the rotation does not seal the key to exactly the manifest's devices"
  | "the rotation's signature does not verify"
  | "the rotation is malformed"
  | "the rotation's manifest does not verify"
  | "the rotation's manifest is malformed";

const ROTATION_REFUSALS: Record<KeyRotationRefusal, MembershipRefusal> = {
  "another-project": "the rotation is for another project",
  "signer-is-not-manifest-signer":
    "the rotation is not signed by the admin who signed its manifest",
  "does-not-match-manifest": "the rotation does not match the manifest that rotates to its epoch",
  "wrong-recipients": "the rotation does not seal the key to exactly the manifest's devices",
  "bad-signature": "the rotation's signature does not verify",
};

/**
 * The fixed reason for an error `verifyKeyRotation` threw. A bad rotation
 * from a peer is refused: a check that failed (`KeyRotationError`), a
 * malformed input (`CryptoFormatError`), or a manifest that does not verify
 * (`CryptoVerifyError`). Any other error is a bug in this code, such as a
 * `TypeError`, and is thrown, so it is seen rather than taken for a peer's
 * bad rotation. Exported for tests.
 */
export function rotationRefusal(error: unknown): MembershipRefusal {
  if (error instanceof KeyRotationError) {
    return ROTATION_REFUSALS[error.reason];
  }
  if (error instanceof CryptoFormatError) {
    return "the rotation is malformed";
  }
  if (error instanceof CryptoVerifyError) {
    // The log checks each manifest when it is appended, so this means the
    // stored chain itself no longer verifies.
    return "the rotation's manifest does not verify";
  }
  throw error;
}

export type MembershipOutcome =
  | { readonly applied: true }
  | { readonly applied: false; readonly reason: MembershipRefusal };

/** The registry queries callers may use. Changes go through `apply` only. */
export interface ReadonlyDeviceRegistry {
  authorize(author: string, device: string, epoch: number): SignerKind | false;
  memberOf(device: string): string | undefined;
  isRemoved(device: string, epoch: number): boolean;
}

const MEMBERSHIP_KINDS = new Set(["MemberAdded", "DeviceAdded", "DeviceRemoved", "KeyRotated"]);

/**
 * Whether an event claims an invite spend: a `MemberAdded` that names an
 * invite key. Only that invite's own signature may make the claim, so every
 * reader that opens envelopes (sync's intake, the snapshot loader) refuses
 * such an event unless `openEnvelope` reports it as invite-signed, and then
 * checks it with `isInviteMemberAdded`.
 */
export function claimsInviteSpend(event: { kind: string; body: unknown }): boolean {
  return (
    event.kind === "MemberAdded" &&
    typeof event.body === "object" &&
    event.body !== null &&
    (event.body as { invite?: unknown }).invite !== undefined
  );
}

/**
 * Whether decrypted event bytes are a `MemberAdded` that adds its own
 * signing author, with the new device's keys, and a member ID that is the
 * hash of the device's signing key, and that names the invite key that
 * signed it as `invite`. Pass it to `openEnvelope` as
 * `isMemberAdded`: it is the only event an invite key may sign.
 */
export async function isInviteMemberAdded(
  eventBytes: Uint8Array,
  signer: { readonly author: string; readonly device: string },
): Promise<boolean> {
  let event: Event;
  try {
    event = parseEvent(parseDecryptedJson(eventBytes, "event"));
  } catch {
    return false;
  }
  if (event.kind !== "MemberAdded" || event.body.device === undefined) {
    return false;
  }
  return (
    event.author === signer.author &&
    event.body.member === signer.author &&
    event.body.invite === signer.device &&
    event.body.device.sign !== signer.device &&
    (await memberIdFromKey(event.body.device.sign)) === event.body.member &&
    (await verifyDeviceProof(event.project, event.body.member, event.body.device))
  );
}

export class MembershipLog {
  readonly #registry = new DeviceRegistry();
  readonly #registryView: ReadonlyDeviceRegistry = Object.freeze({
    authorize: (author: string, device: string, epoch: number) =>
      this.#registry.authorize(author, device, epoch),
    memberOf: (device: string) => this.#registry.memberOf(device),
    isRemoved: (device: string, epoch: number) => this.#registry.isRemoved(device, epoch),
  });
  readonly #project: string;
  readonly #chain: RelayManifest[] = [];
  readonly #hashes = new Map<string, number>();
  readonly #boxKeys = new Map<string, string>();
  readonly #applied = new Set<string>();

  private constructor(project: string) {
    this.#project = checkDerivedProjectId(project);
  }

  /** Starts from the relay's manifest chain, first to last. Every link is verified. */
  static async create(project: string, chain: readonly unknown[]): Promise<MembershipLog> {
    const log = new MembershipLog(project);
    if (chain.length === 0) {
      throw new CryptoFormatError("the manifest chain is empty");
    }
    for (const manifest of chain) {
      await log.appendManifest(manifest);
    }
    return log;
  }

  /**
   * Replays membership events in event order (clock, then ID) on top of the
   * chain. Events of other kinds are skipped. Returns the registry's owner.
   */
  static async rebuild(
    project: string,
    chain: readonly unknown[],
    records: readonly MembershipRecord[],
  ): Promise<MembershipLog> {
    const log = await MembershipLog.create(project, chain);
    const ordered = [...records].sort((a, b) =>
      compareEventOrder({ hlc: a.event.hlc, id: a.id }, { hlc: b.event.hlc, id: b.id }),
    );
    for (const record of ordered) {
      await log.apply(record);
    }
    return log;
  }

  /**
   * Read-only queries on who may sign: a frozen view of the registry with
   * only its read methods, so no caller can reach `addDevice` or
   * `spendInvite` through a cast. Only `apply` and `appendManifest` change it.
   */
  get registry(): ReadonlyDeviceRegistry {
    return this.#registryView;
  }

  /**
   * Applies one membership event as `openEnvelope` returned it: parses the
   * event from the decrypted bytes and takes the signer, epoch, and signer
   * kind from the opened envelope.
   */
  async applyOpened(opened: OpenedEnvelope): Promise<MembershipOutcome> {
    let event: Event;
    try {
      event = parseEvent(parseDecryptedJson(opened.eventBytes, "event"));
    } catch {
      return refused("the event does not parse");
    }
    return this.apply({
      id: opened.eventId,
      event,
      device: opened.device,
      epoch: opened.epoch,
      via: opened.via,
    });
  }

  /** The newest manifest. */
  get manifest(): RelayManifest {
    return this.#chain[this.#chain.length - 1] as RelayManifest;
  }

  /** The key ID writers use in `epoch`: the one the chain's rotation to it named. */
  keyIdFor(epoch: number): string | null | undefined {
    return this.#chain.find((manifest) => manifest.epoch === epoch)?.keyId;
  }

  /** A device's box key, from its `MemberAdded` or `DeviceAdded`. */
  boxKeyOf(device: string): string | undefined {
    return this.#boxKeys.get(device);
  }

  /**
   * Appends the next relay manifest after verifying it against the last one.
   * Registers its invites, and removes the devices a rotation drops.
   */
  async appendManifest(value: unknown): Promise<void> {
    const previous = this.#chain.length === 0 ? null : this.manifest;
    const manifest = await verifyManifest(value, previous);
    if (manifest.project !== this.#project) {
      throw new CryptoVerifyError("manifest is for another project");
    }
    const hash = await manifestHash(manifest);
    this.#hashes.set(hash, this.#chain.length);
    this.#chain.push(manifest);
    for (const invite of manifest.invites) {
      this.#registry.addInvite(invite.key, invite.epoch);
    }
    if (previous !== null && manifest.epoch === previous.epoch + 1) {
      const kept = new Set(manifest.devices);
      for (const device of previous.devices) {
        if (!kept.has(device)) {
          this.#registry.removeDevice(device, manifest.epoch);
        }
      }
    }
  }

  /**
   * For `OpenEnvelopeInput.isAuthorDevice`. A registered device signs for its
   * member; an unclaimed device listed in a manifest of that epoch signs for
   * the member whose ID is its hash; an open invite key signs one
   * `MemberAdded`.
   */
  async authorize(author: string, device: string, epoch: number): Promise<SignerKind | false> {
    const registered = this.#registry.authorize(author, device, epoch);
    if (registered !== false) {
      return registered;
    }
    if (this.#registry.memberOf(device) !== undefined || this.#registry.isRemoved(device, epoch)) {
      return false;
    }
    if (!this.#listedIn(device, epoch)) {
      return false;
    }
    return (await memberIdFromKey(device)) === author ? "device" : false;
  }

  /**
   * Applies one opened membership event. Returns why it was refused, if it
   * was; a refused event stays in the log as history but changes nothing.
   * Applying an event twice changes nothing.
   */
  async apply(record: MembershipRecord): Promise<MembershipOutcome> {
    const { event } = record;
    if (!MEMBERSHIP_KINDS.has(event.kind)) {
      return refused("not a membership event");
    }
    if (event.project !== this.#project) {
      return refused("event is for another project");
    }
    if (!Number.isSafeInteger(record.epoch) || record.epoch < 0) {
      return refused("the record's epoch is not a non-negative integer");
    }
    if (this.#applied.has(record.id)) {
      return { applied: true };
    }
    const outcome = await this.#applyKind(record);
    if (outcome.applied) {
      this.#applied.add(record.id);
    }
    return outcome;
  }

  async #applyKind(record: MembershipRecord): Promise<MembershipOutcome> {
    const { event } = record;
    switch (event.kind) {
      case "MemberAdded":
        return this.#memberAdded(record, event);
      case "DeviceAdded":
        return this.#deviceAdded(record, event);
      case "DeviceRemoved":
        return this.#deviceRemoved(record, event);
      case "KeyRotated":
        return this.#keyRotated(event);
      default:
        return refused("not a membership event");
    }
  }

  async #memberAdded(
    record: MembershipRecord,
    event: EventOf<"MemberAdded">,
  ): Promise<MembershipOutcome> {
    const { member, device } = event.body;
    if (device === undefined) {
      return refused("MemberAdded has no device keys");
    }
    if (event.author !== member) {
      return refused("MemberAdded must be written by the member it adds");
    }
    if ((await memberIdFromKey(device.sign)) !== member) {
      return refused("member ID is not the hash of the device's signing key");
    }
    if (!(await verifyDeviceProof(this.#project, member, device))) {
      return refused("the device's proof of holding its key does not verify");
    }
    if (this.#isInviteKey(device.sign)) {
      return refused("an invite key cannot become a device");
    }
    if (record.via === "invite") {
      if (this.#registry.authorize(member, record.device, record.epoch) !== "invite") {
        return refused("invite is spent, for another epoch, or not an invite");
      }
    } else if (record.device !== device.sign || !this.#listedIn(device.sign, record.epoch)) {
      return refused("MemberAdded is signed by neither an invite nor its own listed device");
    }
    const added = this.#addDevice(member, device.sign, record.epoch);
    if (added !== undefined) {
      return added;
    }
    if (record.via === "invite") {
      this.#registry.spendInvite(record.device);
    }
    this.#boxKeys.set(device.sign, device.box);
    return { applied: true };
  }

  async #deviceAdded(
    record: MembershipRecord,
    event: EventOf<"DeviceAdded">,
  ): Promise<MembershipOutcome> {
    const { member, device } = event.body;
    if ((await this.authorize(member, record.device, record.epoch)) !== "device") {
      return refused("DeviceAdded is not signed by a current device of the member");
    }
    if (!(await verifyDeviceProof(this.#project, member, device))) {
      return refused("the device's proof of holding its key does not verify");
    }
    if (this.#isInviteKey(device.sign)) {
      return refused("an invite key cannot become a device");
    }
    if (this.#registry.memberOf(record.device) === undefined) {
      const signer = this.#addDevice(member, record.device, record.epoch);
      if (signer !== undefined) {
        return signer;
      }
    }
    const added = this.#addDevice(member, device.sign, record.epoch);
    if (added !== undefined) {
      return added;
    }
    this.#boxKeys.set(device.sign, device.box);
    return { applied: true };
  }

  /**
   * A removal must be sealed in the epoch it takes effect from, so the
   * remover holds that epoch's key: a member already removed cannot remove
   * the admins who removed them. The member may remove their own device;
   * an admin of that epoch's manifest may remove any device, including one
   * not yet added (the removal waits for it).
   */
  async #deviceRemoved(
    record: MembershipRecord,
    event: EventOf<"DeviceRemoved">,
  ): Promise<MembershipOutcome> {
    const { member, device, fromEpoch } = event.body;
    if (fromEpoch !== record.epoch) {
      return refused("a DeviceRemoved must be sealed in the epoch it takes effect from");
    }
    if ((await this.authorize(event.author, record.device, record.epoch)) !== "device") {
      return refused("DeviceRemoved is not signed by a current device");
    }
    const byAdmin = this.#manifestFor(fromEpoch)?.admins.includes(record.device) ?? false;
    const owner = this.#registry.memberOf(device);
    if (owner !== undefined && owner !== member) {
      return refused("the device does not belong to that member");
    }
    if (owner === undefined && !byAdmin) {
      return refused("only an admin removes a device that is not yet added");
    }
    if (event.author !== member && !byAdmin) {
      return refused("only the member or an admin removes a device");
    }
    this.#registry.removeDevice(device, fromEpoch);
    return { applied: true };
  }

  /**
   * A KeyRotated counts only once the relay's chain holds its manifest: the
   * relay accepts one manifest per version, so this settles two rotations to
   * the same epoch. A rotation whose manifest the chain does not hold yet is
   * refused, and the caller applies it again after `appendManifest`.
   */
  async #keyRotated(event: EventOf<"KeyRotated">): Promise<MembershipOutcome> {
    let hash: string;
    try {
      hash = await manifestHash(event.body.manifest);
    } catch {
      return refused("the rotation's manifest is malformed");
    }
    const index = this.#hashes.get(hash);
    if (index === undefined || index === 0) {
      return refused("the relay's chain does not hold the rotation's manifest yet");
    }
    const manifest = this.#chain[index] as RelayManifest;
    const previous = this.#chain[index - 1] as RelayManifest;
    try {
      await verifyKeyRotation(event.body.rotation, { previous, manifest });
    } catch (error) {
      return refused(rotationRefusal(error));
    }
    return { applied: true };
  }

  /** Adds a device, turning a conflicting claim into a refusal instead of a throw. */
  #addDevice(member: string, device: string, epoch: number): MembershipOutcome | undefined {
    try {
      this.#registry.addDevice(member, device, epoch);
      return undefined;
    } catch (error) {
      if (error instanceof CryptoVerifyError) {
        return refused("device already belongs to another member");
      }
      throw error;
    }
  }

  /** Whether any manifest in the chain lists `key` as an invite. */
  #isInviteKey(key: string): boolean {
    return this.#chain.some((manifest) => manifest.invites.some((invite) => invite.key === key));
  }

  /** The newest manifest in force for `epoch`. */
  #manifestFor(epoch: number): RelayManifest | undefined {
    let found: RelayManifest | undefined;
    for (const manifest of this.#chain) {
      if (manifest.epoch === epoch) {
        found = manifest;
      }
    }
    return found;
  }

  /** Whether any manifest of `epoch` lists `device`. */
  #listedIn(device: string, epoch: number): boolean {
    return this.#chain.some(
      (manifest) => manifest.epoch === epoch && manifest.devices.includes(device),
    );
  }
}

function refused(reason: MembershipRefusal): MembershipOutcome {
  return { applied: false, reason };
}

/** The member ID a signing key would have: BLAKE2b-256 of it. */
async function memberIdFromKey(signKey: string): Promise<string> {
  return memberIdOf(await fromBase64Url(signKey, "device", SIGN_PUBLIC_KEY_BYTES));
}
