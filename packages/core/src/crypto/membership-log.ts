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
import { DeviceRegistry } from "./devices.js";
import type { SignerKind } from "./envelope.js";
import { memberIdOf, SIGN_PUBLIC_KEY_BYTES } from "./keys.js";
import { manifestHash, type RelayManifest, verifyManifest } from "./manifest.js";
import { verifyKeyRotation } from "./rotation.js";
import { checkEpoch, checkProjectId } from "./validate.js";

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
export type MembershipOutcome =
  | { readonly applied: true }
  | { readonly applied: false; readonly reason: string };

const MEMBERSHIP_KINDS = new Set(["MemberAdded", "DeviceAdded", "DeviceRemoved", "KeyRotated"]);

/**
 * Whether decrypted event bytes are a `MemberAdded` that adds its own
 * signing author, with the new device's keys, and a member ID that is the
 * hash of the device's signing key. Pass it to `openEnvelope` as
 * `isMemberAdded`: it is the only event an invite key may sign.
 */
export async function isInviteMemberAdded(
  eventBytes: Uint8Array,
  signer: { readonly author: string },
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
    (await memberIdFromKey(event.body.device.sign)) === event.body.member
  );
}

export class MembershipLog {
  readonly registry = new DeviceRegistry();
  readonly #project: string;
  readonly #chain: RelayManifest[] = [];
  readonly #hashes = new Map<string, number>();
  readonly #boxKeys = new Map<string, string>();
  readonly #applied = new Set<string>();

  private constructor(project: string) {
    this.#project = checkProjectId(project);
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
      this.registry.addInvite(invite.key, invite.epoch);
    }
    if (previous !== null && manifest.epoch === previous.epoch + 1) {
      const kept = new Set(manifest.devices);
      for (const device of previous.devices) {
        if (!kept.has(device)) {
          this.registry.removeDevice(device, manifest.epoch);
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
    const registered = this.registry.authorize(author, device, epoch);
    if (registered !== false) {
      return registered;
    }
    if (this.registry.memberOf(device) !== undefined || this.registry.isRemoved(device, epoch)) {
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
    checkEpoch(record.epoch);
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
    if (event.author !== member || (await memberIdFromKey(device.sign)) !== member) {
      return refused("member ID is not its author or not the hash of its device key");
    }
    if (record.via === "invite") {
      if (this.registry.authorize(member, record.device, record.epoch) !== "invite") {
        return refused("invite key is not open for this epoch");
      }
      this.registry.spendInvite(record.device);
    } else if (record.device !== device.sign || !this.#listedIn(device.sign, record.epoch)) {
      return refused("MemberAdded is signed by neither an invite nor its own listed device");
    }
    this.registry.addDevice(member, device.sign, record.epoch);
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
    if (this.registry.memberOf(record.device) === undefined) {
      this.registry.addDevice(member, record.device, record.epoch);
    }
    try {
      this.registry.addDevice(member, device.sign, record.epoch);
    } catch (error) {
      if (error instanceof CryptoVerifyError) {
        return refused(error.message);
      }
      throw error;
    }
    this.#boxKeys.set(device.sign, device.box);
    return { applied: true };
  }

  async #deviceRemoved(
    record: MembershipRecord,
    event: EventOf<"DeviceRemoved">,
  ): Promise<MembershipOutcome> {
    const signer = await this.authorize(event.author, record.device, record.epoch);
    if (signer !== "device") {
      return refused("DeviceRemoved is not signed by a current device");
    }
    const byMember = event.author === event.body.member;
    const byAdmin = this.#manifestFor(record.epoch)?.admins.includes(record.device) ?? false;
    if (!byMember && !byAdmin) {
      return refused("only the member or an admin removes a device");
    }
    if (this.registry.memberOf(event.body.device) !== event.body.member) {
      return refused("the device does not belong to that member");
    }
    this.registry.removeDevice(event.body.device, event.body.fromEpoch);
    return { applied: true };
  }

  async #keyRotated(event: EventOf<"KeyRotated">): Promise<MembershipOutcome> {
    const previous = this.#previousOf(event.body.manifest);
    if (previous === null) {
      return refused("the rotation's manifest does not follow one in the chain");
    }
    let next: RelayManifest;
    try {
      next = await verifyManifest(event.body.manifest, previous);
    } catch (error) {
      return refused(error instanceof Error ? error.message : "manifest does not verify");
    }
    try {
      await verifyKeyRotation(event.body.rotation, { previous, manifest: next });
    } catch (error) {
      return refused(error instanceof Error ? error.message : "rotation does not verify");
    }
    const hash = await manifestHash(next);
    const index = this.#hashes.get(hash);
    if (index === undefined) {
      if (this.manifest !== previous) {
        return refused("the rotation's manifest is not in the relay's chain");
      }
      await this.appendManifest(next);
    }
    return { applied: true };
  }

  /** The manifest that `value` names as its previous one, if it is in the chain. */
  #previousOf(value: unknown): RelayManifest | null {
    const prev = (value as { prev?: unknown } | null)?.prev;
    if (typeof prev !== "string") {
      return null;
    }
    const index = this.#hashes.get(prev);
    return index === undefined ? null : (this.#chain[index] as RelayManifest);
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

function refused(reason: string): MembershipOutcome {
  return { applied: false, reason };
}

/** The member ID a signing key would have: BLAKE2b-256 of it. */
async function memberIdFromKey(signKey: string): Promise<string> {
  return memberIdOf(await fromBase64Url(signKey, "device", SIGN_PUBLIC_KEY_BYTES));
}
