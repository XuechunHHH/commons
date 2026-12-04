// Which device may sign for which member in which epoch. Peers fill this from
// membership events (LLD-02) and pass `authorize` to `openEnvelope` as
// `isAuthorDevice`.
//
// What it refuses: a removed device in every epoch from its removal on, a
// device signing for a member it does not belong to, an invite key used for
// an existing member, and a second `MemberAdded` from an invite key this
// peer already spent.
//
// What it cannot refuse: a removed member still holds the keys of earlier
// epochs, so it can sign a new event labelled with an earlier epoch, and
// peers cannot tell that from a real old event. The relay refuses such
// events, because it checks the latest manifest; peers that take them over
// P2P or files accept them. Closing this needs causal order from sync
// (LLD-04). Peers also do not check invite expiry, and spend an invite in the
// order they see its `MemberAdded`; only the relay enforces "once" and
// "expires" for everyone.

import { CryptoFormatError } from "./bytes.js";
import type { SignerKind } from "./envelope.js";
import { checkEpoch } from "./validate.js";

interface DeviceGrant {
  readonly author: string;
  /** The first epoch the device may sign in. */
  readonly from: number;
  /** The first epoch the device may no longer sign in, once removed. */
  until?: number;
}

export class DeviceRegistry {
  readonly #devices = new Map<string, DeviceGrant>();
  readonly #invites = new Map<string, number>();
  readonly #spentInvites = new Set<string>();

  /** Lets `device` sign for `author` from `fromEpoch` on. A device belongs to one member. */
  addDevice(author: string, device: string, fromEpoch: number): void {
    checkEpoch(fromEpoch);
    const existing = this.#devices.get(device);
    if (existing !== undefined && existing.author !== author) {
      throw new CryptoFormatError("device already belongs to another member");
    }
    if (existing === undefined) {
      this.#devices.set(device, { author, from: fromEpoch });
    }
  }

  /**
   * Removes `device` from `fromEpoch` on: the epoch of the `KeyRotated` that
   * removed it. It may still have signed events of earlier epochs.
   */
  removeDevice(device: string, fromEpoch: number): void {
    checkEpoch(fromEpoch);
    const grant = this.#devices.get(device);
    if (grant !== undefined) {
      grant.until = Math.min(grant.until ?? fromEpoch, fromEpoch);
    }
  }

  /** Lets an invite key sign one `MemberAdded`, in the epoch whose key its bundle holds. */
  addInvite(inviteKey: string, epoch: number): void {
    this.#invites.set(inviteKey, checkEpoch(epoch));
  }

  /** Marks an invite key used, after its `MemberAdded` was accepted. */
  spendInvite(inviteKey: string): void {
    this.#spentInvites.add(inviteKey);
  }

  /** Whether any device was ever registered for `author`. */
  isMember(author: string): boolean {
    for (const grant of this.#devices.values()) {
      if (grant.author === author) {
        return true;
      }
    }
    return false;
  }

  /**
   * For `OpenEnvelopeInput.isAuthorDevice`. An invite key may sign only for
   * an author who is not yet a member, so a leaked link cannot speak for an
   * existing member. `openEnvelope` then requires the event to be a
   * `MemberAdded` for that same author.
   */
  authorize(author: string, device: string, epoch: number): SignerKind | false {
    const grant = this.#devices.get(device);
    if (grant !== undefined) {
      const current = epoch >= grant.from && (grant.until === undefined || epoch < grant.until);
      return grant.author === author && current ? "device" : false;
    }
    const inviteEpoch = this.#invites.get(device);
    if (inviteEpoch === epoch && !this.#spentInvites.has(device) && !this.isMember(author)) {
      return "invite";
    }
    return false;
  }
}
