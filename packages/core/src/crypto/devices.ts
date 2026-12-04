// Which device may sign for which member in which epoch. Peers fill this from
// `DeviceAdded`, `MemberAdded`, and `KeyRotated` events (LLD-02) and pass
// `authorize` to `openEnvelope` as `isAuthorDevice`. It closes two gaps the
// relay cannot: a removed member writing old-epoch events over P2P or
// files, and a second `MemberAdded` from a spent invite key.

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

  /** For `OpenEnvelopeInput.isAuthorDevice`. */
  authorize(author: string, device: string, epoch: number): SignerKind | false {
    const grant = this.#devices.get(device);
    if (grant !== undefined) {
      const current = epoch >= grant.from && (grant.until === undefined || epoch < grant.until);
      return grant.author === author && current ? "device" : false;
    }
    const inviteEpoch = this.#invites.get(device);
    if (inviteEpoch === epoch && !this.#spentInvites.has(device)) {
      return "invite";
    }
    return false;
  }
}
