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
import { CryptoVerifyError } from "../crypto/bytes.js";
import type { DeviceRegistry } from "../crypto/devices.js";
import type { SignerKind } from "../crypto/envelope.js";
import { manifestHash, type RelayManifest, verifyManifest } from "../crypto/manifest.js";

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

  /** Records an invite-signed event. Returns the invite's state after it. */
  record(invite: string, eventId: string): InviteSpend {
    const ids = this.#seen.get(invite) ?? new Set<string>();
    ids.add(eventId);
    this.#seen.set(invite, ids);
    return this.spend(invite) as InviteSpend;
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
