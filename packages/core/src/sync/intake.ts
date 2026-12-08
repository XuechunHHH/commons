// How a device takes in envelopes from sync, and seals its own writes.
//
// Every received envelope is verified before its event touches the graph:
// `openEnvelope` checks the signature, the signer's right to write for the
// author in that epoch (with the epoch rule in membership.ts), the key
// record, and the event ID. Then the event itself must name the envelope's
// author and this project, must not be a private fact, and must have a
// plausible clock; an event whose clock is too far ahead is held back and
// tried again later. Only then is it applied.

import { isClockPlausible } from "../clock.js";
import { fromUtf8, utf8 } from "../crypto/bytes.js";
import {
  type Envelope,
  type KeyRecord,
  openEnvelope,
  parseEnvelope,
  parseKeyRecord,
  type SealedEnvelope,
  type SignerKind,
  sealEnvelope,
  verifyEnvelopeSignature,
} from "../crypto/envelope.js";
import type { SigningKeyPair } from "../crypto/keys.js";
import { claimsInviteSpend, isInviteMemberAdded } from "../crypto/membership-log.js";
import {
  DEFAULT_FACT_SCOPE,
  type Event,
  eventId as eventIdOf,
  eventIdText,
  readEvent,
} from "../events.js";
import { sha256Hex } from "../hash.js";
import type { ApplyResult } from "../projector.js";
import { InviteLedger, MEMBERSHIP_EVENT_KINDS, type SyncMembership } from "./membership.js";
import type { DeferredRetraction, StoredEnvelope, SyncStore } from "./store.js";

type DeferralMethod =
  | "deferRetraction"
  | "deferredRetractions"
  | "clearDeferredRetractions"
  | "deferredRetractionCount";

/**
 * The most retractions one author may have waiting in the store for targets
 * this device has not applied. Past it a retraction is taken in as usual and
 * kept only as the graph's Retraction node, which decides it when its target
 * arrives (`EventSink.retractionsOf`): never dropped, never asked for again.
 */
export const MAX_DEFERRED_RETRACTIONS_PER_AUTHOR = 1000;

/** The part of `Projector` the intake needs. */
export interface EventSink {
  apply(input: unknown): Promise<ApplyResult>;
  /**
   * The retractions the graph holds that name `target`, whether or not the
   * target is there. The Projector has it. With it, a retraction this device
   * could not keep waiting (past an author's cap, or on a store without
   * deferrals) is still decided when its target arrives.
   */
  retractionsOf?(target: string): Promise<DeferredRetraction[]>;
}

export interface IntakeOptions {
  readonly project: string;
  /** The project's creator, who may retract any event (LLD-02). */
  readonly creator: string;
  readonly sink: EventSink;
  readonly store: SyncStore;
  /**
   * Membership rebuilt from the event log, and the project keys this device
   * holds. When given, it decides who may sign, supplies the keys, and gets
   * every applied membership event; `projectKeyFor` and `authorize` are
   * then not used.
   */
  readonly membership?: SyncMembership;
  /** The project key with this key ID in this epoch, if this device holds it. */
  readonly projectKeyFor?: (epoch: number, keyId: string) => Uint8Array | undefined;
  /** `membershipAuthorizer`, or any function with its contract. */
  readonly authorize?: (
    author: string,
    device: string,
    epoch: number,
  ) => SignerKind | false | Promise<SignerKind | false>;
  /** ms since the Unix epoch. Date.now by default. */
  readonly now?: () => number;
  readonly ledger?: InviteLedger;
  /**
   * Gets an error thrown while taking in one envelope: a bug in Commons or a
   * store that failed, not bad data, which fails a check instead. That
   * envelope's outcome is "failed" (or "held", from `retryHeld`) and the
   * others go on. Called once per event ID while it keeps failing (the last
   * 1000 IDs are remembered; one taken in is forgotten). By default it logs the
   * error's name and the event ID only: an error's message may hold event text.
   */
  readonly onError?: (error: unknown, eventId: string | null) => void;
}

export type IntakeStatus =
  /** Verified and applied to the graph. */
  | "applied"
  /** Already held. Nothing changed. */
  | "duplicate"
  /** Stored, but not applied yet: the clock is too far ahead, or the key is missing. */
  | "held"
  /**
   * Stored for sync, but not counted: retracted (never applied), or an
   * invite's losing `MemberAdded`, which the graph keeps so every peer holds
   * the same events, and does not count.
   */
  | "stored"
  /** Not stored: it failed a check. */
  | "refused"
  /**
   * Not taken in: Commons failed on it (see `onError`). Nothing says it is
   * bad: it is not stored, and sync asks for it again.
   */
  | "failed";

export interface IntakeOutcome {
  readonly eventId: string | null;
  readonly status: IntakeStatus;
  /** Why, for "held", "stored", "refused", and "failed". Never holds event content. */
  readonly reason?: string;
}

/** One envelope as it arrives, with the key record that came with it, if any. */
export interface Incoming {
  readonly envelope: unknown;
  readonly keyRecord?: unknown;
}

/** Thrown when a local write must not be synced, such as a private fact. */
export class NotSyncableError extends Error {
  override readonly name = "NotSyncableError";
}

/** Whether an event may leave this device: private facts never do. */
export function isSyncable(event: Event): boolean {
  return !(event.kind === "FactAdded" && (event.body.scope ?? DEFAULT_FACT_SCOPE) === "private");
}

export interface SealForSyncInput {
  readonly project: string;
  readonly epoch: number;
  readonly projectKey: Uint8Array;
  readonly signer: SigningKeyPair;
}

/**
 * Seals a local event for sync. Refuses a private fact, and an event whose
 * project is not `project`, with `NotSyncableError`.
 */
export async function sealForSync(event: Event, input: SealForSyncInput): Promise<SealedEnvelope> {
  if (!isSyncable(event)) {
    throw new NotSyncableError("private facts are never synced");
  }
  if (event.project !== input.project) {
    throw new NotSyncableError("the event is for another project");
  }
  return sealEnvelope({
    eventBytes: utf8(eventIdText(event)),
    eventId: await eventIdOf(event),
    project: input.project,
    epoch: input.epoch,
    author: event.author,
    signer: input.signer,
    projectKey: input.projectKey,
  });
}

export class EventIntake {
  readonly #options: IntakeOptions;
  readonly #ledger: InviteLedger;
  readonly #now: () => number;
  readonly #projectKeyFor: (epoch: number, keyId: string) => Uint8Array | undefined;
  readonly #authorize: (
    author: string,
    device: string,
    epoch: number,
  ) => SignerKind | false | Promise<SignerKind | false>;
  /** Whether membership or keys changed since held events were last tried. */
  #changed = false;
  /** Event IDs already passed to `onError`. */
  readonly #reported = new Set<string>();

  constructor(options: IntakeOptions) {
    this.#options = options;
    this.#ledger = options.ledger ?? new InviteLedger();
    this.#now = options.now ?? Date.now;
    const { membership } = options;
    if (membership !== undefined) {
      this.#projectKeyFor = (epoch, keyId) => membership.projectKeyFor(epoch, keyId);
      this.#authorize = (author, device, epoch) => membership.authorize(author, device, epoch);
    } else if (options.projectKeyFor !== undefined && options.authorize !== undefined) {
      this.#projectKeyFor = options.projectKeyFor;
      this.#authorize = options.authorize;
    } else {
      throw new TypeError("EventIntake needs membership, or projectKeyFor and authorize");
    }
  }

  /**
   * Call after the client appended verified manifests to the chain: brings
   * membership up to date and tries held events again.
   */
  async manifestsChanged(): Promise<IntakeOutcome[]> {
    if (
      this.#options.membership !== undefined &&
      (await this.#options.membership.syncManifests())
    ) {
      return this.retryHeld();
    }
    return [];
  }

  get ledger(): InviteLedger {
    return this.#ledger;
  }

  /**
   * Whether membership has registered `device` to a member. A device that a
   * manifest lists but no `DeviceAdded` has registered yet, such as a
   * member's second device whose event arrived first, is not known yet: its
   * writes are held until the `DeviceAdded` applies.
   */
  #knowsDevice(device: string): boolean {
    return this.#options.membership?.log.registry.memberOf(device) !== undefined;
  }

  /** Applies a local event and stores its envelope. The caller then queues it in the outbox. */
  async local(event: Event, sealed: SealedEnvelope, via: SignerKind = "device"): Promise<void> {
    await this.#options.sink.apply(event);
    await this.#options.store.put({ envelope: sealed.envelope, keyRecord: sealed.keyRecord });
    await this.#applyMembership(sealed.envelope.eventId, event, sealed.envelope, via);
  }

  async #applyMembership(
    id: string,
    event: Event,
    envelope: Envelope,
    via: SignerKind,
  ): Promise<void> {
    const membership = this.#options.membership;
    if (membership === undefined || !MEMBERSHIP_EVENT_KINDS.has(event.kind)) {
      return;
    }
    const record = { id, event, device: envelope.device, epoch: envelope.epoch, via };
    if (await membership.apply(record)) {
      this.#changed = true;
    }
  }

  /** Takes in envelopes from sync, in order. One bad envelope never stops the others. */
  async receive(items: readonly Incoming[]): Promise<IntakeOutcome[]> {
    const outcomes: IntakeOutcome[] = [];
    for (const item of items) {
      const id = claimedEventId(item.envelope);
      try {
        const outcome = await this.#receiveOne(item);
        this.#settled(id);
        outcomes.push(outcome);
      } catch (error) {
        outcomes.push({ eventId: id, status: "failed", reason: this.#report(id, error) });
      }
    }
    // A membership event or a new key may let held events through now.
    if (this.#changed) {
      try {
        outcomes.push(...(await this.retryHeld()));
      } catch (error) {
        // `store.held()` failed, or `onError` threw (`failReplay` does). A
        // `ReplayError` already names its event; anything else is reported
        // here, and the outcomes so far stand.
        this.#report(null, error);
      }
    }
    return outcomes;
  }

  // Passes an error to `onError`, once per event ID while it keeps failing,
  // and returns the outcome's reason.
  #report(eventId: string | null, error: unknown): string {
    if (eventId !== null) {
      if (this.#reported.has(eventId)) {
        return FAILED;
      }
      // ponytail: forgets the oldest past MAX_REPORTED, so a long run of
      // failures may report one ID twice.
      if (this.#reported.size >= MAX_REPORTED) {
        this.#reported.delete(this.#reported.values().next().value as string);
      }
      this.#reported.add(eventId);
    }
    (this.#options.onError ?? logFailure)(error, eventId);
    return FAILED;
  }

  // An event taken in, or decided, is reported again if it ever fails later.
  #settled(eventId: string | null): void {
    if (eventId !== null) {
      this.#reported.delete(eventId);
    }
  }

  /** Tries the held events again, such as after the clock moved on or a key arrived. */
  async retryHeld(): Promise<IntakeOutcome[]> {
    const outcomes: IntakeOutcome[] = [];
    // Repeats while a pass changed membership, which may release more.
    do {
      this.#changed = false;
      for (const id of await this.#options.store.held()) {
        try {
          const item = await this.#options.store.get(id);
          if (item === undefined) {
            await this.#options.store.release(id);
            continue;
          }
          const outcome = await this.#open(item, true);
          if (outcome.status !== "held") {
            await this.#options.store.release(id);
          }
          this.#settled(id);
          outcomes.push(outcome);
        } catch (error) {
          // Stays held, so a fixed Commons, or a store that works again, takes it in later.
          outcomes.push({ eventId: id, status: "held", reason: this.#report(id, error) });
        }
      }
    } while (this.#changed);
    return outcomes;
  }

  async #receiveOne(item: Incoming): Promise<IntakeOutcome> {
    let envelope: Envelope;
    let keyRecord: KeyRecord | undefined;
    try {
      envelope = await parseEnvelope(item.envelope);
      keyRecord = item.keyRecord === undefined ? undefined : await parseKeyRecord(item.keyRecord);
    } catch {
      return { eventId: null, status: "refused", reason: "malformed" };
    }
    if (envelope.project !== this.#options.project) {
      return { eventId: envelope.eventId, status: "refused", reason: "another project" };
    }
    const store = this.#options.store;
    const existing = await store.get(envelope.eventId);
    if (existing !== undefined) {
      // A key record may arrive after its envelope. Store it only if it opens the held copy.
      if (existing.keyRecord === undefined && keyRecord !== undefined) {
        const outcome = await this.#open({ envelope: existing.envelope, keyRecord }, false);
        if (outcome.status === "held") {
          await store.hold(envelope.eventId);
        }
        if (outcome.status === "applied" || outcome.status === "held") {
          await store.putKeyRecord(envelope.eventId, keyRecord);
        }
        return outcome.status === "refused" ? { ...outcome, status: "duplicate" } : outcome;
      }
      return { eventId: envelope.eventId, status: "duplicate" };
    }
    if (await store.isRetracted(envelope.eventId)) {
      await store.put({ envelope });
      // Decided already: nothing waiting for it can change that.
      await this.#dropDeferred(envelope.eventId);
      return { eventId: envelope.eventId, status: "stored", reason: "retracted" };
    }
    if (keyRecord === undefined) {
      // The target of a retraction waiting here, sent without its key record,
      // as the relay does once a device retracted it. Tombstone it, so a key
      // record arriving later is refused as on a peer that had it first, but
      // only if its author really signed it and a waiting retraction may
      // take it back: a relay that lost or withheld the key record must not
      // make this device delete an event. Otherwise it is refused as before,
      // and the retractions keep waiting for the event with its key record.
      const waiting = await this.#waitingFor(envelope.eventId);
      if (
        waiting.some((entry) => this.#mayRetract(entry.author, envelope.author)) &&
        (await verifyEnvelopeSignature(envelope)) &&
        (await this.#signerKind(envelope.author, envelope.device, envelope.epoch)) !== false
      ) {
        await store.retract(envelope.eventId);
        await store.put({ envelope });
        await this.#dropDeferred(envelope.eventId);
        return { eventId: envelope.eventId, status: "stored", reason: "retracted" };
      }
      return { eventId: envelope.eventId, status: "refused", reason: "no key record" };
    }
    // If this throws, nothing is stored and sync sends it again (`receive`).
    const outcome = await this.#open({ envelope, keyRecord }, false);
    // Held before it is stored: a store that fails between the two writes
    // leaves a held ID with nothing stored, which `retryHeld` drops and sync
    // sends again, never a stored event that is not applied or held.
    if (outcome.status === "held") {
      await store.hold(envelope.eventId);
    }
    if (outcome.status !== "refused") {
      await store.put({ envelope, keyRecord });
    }
    return outcome;
  }

  /** Verifies, decrypts, checks, and applies one envelope. Stores nothing itself. */
  async #open(item: StoredEnvelope, retry: boolean): Promise<IntakeOutcome> {
    const { envelope, keyRecord } = item;
    const id = envelope.eventId;
    const options = this.#options;
    if (keyRecord === undefined) {
      return { eventId: id, status: "stored", reason: "retracted" };
    }
    if (this.#projectKeyFor(envelope.epoch, envelope.keyId) === undefined) {
      return { eventId: id, status: "held", reason: "no project key for this epoch" };
    }
    let event: Event | undefined;
    let other: { kind: string; author: string; project: string; hlc: string } | undefined;
    let via: SignerKind;
    let unknownSigner = false;
    try {
      const opened = await openEnvelope({
        envelope,
        keyRecord,
        project: options.project,
        projectKeyFor: this.#projectKeyFor,
        isAuthorDevice: async (author, device, epoch) => {
          const kind = await this.#signerKind(author, device, epoch);
          // Hold only a signer this device knows nothing about yet. A device
          // it knows, signing for an author it does not belong to, is a
          // forgery: refused, never kept.
          unknownSigner = kind === false && !this.#knowsDevice(device);
          return kind;
        },
        // One invite rule for every reader: crypto's, as the snapshot loader uses it.
        isMemberAdded: isInviteMemberAdded,
        eventIdOf: (bytes) => sha256Hex(fromUtf8(bytes)),
        isRetracted: (eventId) => options.store.isRetracted(eventId),
      });
      via = opened.via;
      const read = readEvent(JSON.parse(fromUtf8(opened.eventBytes)));
      if (read.known) {
        event = read.event;
      } else {
        other = read.event;
      }
    } catch {
      // A signer this device does not know yet, such as a device whose
      // DeviceAdded has not arrived, is held and tried again when
      // membership changes.
      return unknownSigner
        ? { eventId: id, status: "held", reason: "signer not known yet" }
        : { eventId: id, status: "refused", reason: "does not verify" };
    }
    const named = event ?? other;
    if (named?.author !== envelope.author || named?.project !== options.project) {
      return { eventId: id, status: "refused", reason: "event does not match its envelope" };
    }
    if (event !== undefined && !isSyncable(event)) {
      await this.#dropDeferred(id);
      return { eventId: id, status: "refused", reason: "private facts are never synced" };
    }
    // Every event, of a known kind or not, waits while its clock is too far ahead.
    if (!isClockPlausible(named.hlc, this.#now())) {
      return {
        eventId: id,
        status: "held",
        reason: retry ? "clock still too far ahead" : "clock too far ahead",
      };
    }
    if (event === undefined) {
      // A newer version or kind: apply it anyway, so every peer keeps the same events.
      return this.#apply(id, other, other?.kind ?? "", envelope.author);
    }
    if (claimsInviteSpend(event) && via !== "invite") {
      // Only an invite's own signature may name it, so no one can outrank a spend.
      await this.#dropDeferred(id);
      return { eventId: id, status: "refused", reason: "names an invite that did not sign it" };
    }
    if (via === "invite") {
      const spend = this.#ledger.record(envelope.device, id, envelope.epoch);
      // The graph counts only the lowest event ID that spent the invite,
      // whatever the order events arrive in, so a loser is applied too: every
      // peer then holds the same events and the same members. Membership
      // (who may sign) follows only the winner.
      const outcome = await this.#apply(id, event, event.kind, envelope.author);
      if (outcome.status === "refused") {
        return outcome;
      }
      if (spend.winner !== id) {
        return { eventId: id, status: "stored", reason: "another MemberAdded spent this invite" };
      }
      await this.#applyMembership(id, event, envelope, via);
      return outcome;
    }
    const outcome = await this.#apply(id, event, event.kind, envelope.author);
    // Also on "duplicate": an earlier try may have applied it and then
    // failed. `#retractTarget` is idempotent.
    if (
      (outcome.status === "applied" || outcome.status === "duplicate") &&
      event.kind === "Retracted"
    ) {
      await this.#retractTarget(event);
    }
    if (outcome.status === "applied" || outcome.status === "duplicate") {
      await this.#applyMembership(id, event, envelope, via);
    }
    return outcome;
  }

  // Applies a verified event, then decides the retractions that waited for it.
  async #apply(id: string, event: unknown, kind: string, author: string): Promise<IntakeOutcome> {
    const result = await this.#options.sink.apply(event);
    const outcome = result.outcomes[0];
    if (outcome?.status === "rejected") {
      await this.#dropDeferred(id);
      return { eventId: id, status: "refused", reason: "the graph rejected the event" };
    }
    // Already in the graph, such as on a peer restored from a snapshot: decided the same way.
    await this.#settleDeferred(id, kind, author);
    return { eventId: id, status: outcome?.status === "duplicate" ? "duplicate" : "applied" };
  }

  /**
   * A `Retracted` from the target's author or the project's creator deletes
   * the target's key record here too (LLD-05), so this device never serves
   * or opens it again, but only once the target is known to be of the kind
   * the retraction names: the projector applies a retraction only then, and
   * every peer must hold the same records whatever order events arrive in.
   * A target that is not here yet, or cannot be opened yet, is decided when
   * it is applied (`#settleDeferred`); until then nothing is deleted.
   */
  async #retractTarget(event: Extract<Event, { kind: "Retracted" }>): Promise<void> {
    const { target: id, targetKind } = event.body;
    // A source item's ID is derived (LLD-10), not an event's, so no key
    // record has it, and waiting for one would wait forever. The graph hides
    // the item and every version of it.
    // ponytail: the versions' key records stay; deleting them needs the
    // event-log import to know a version's item without opening it.
    if (targetKind === "SourceItemSeen") {
      return;
    }
    const target = await this.#options.store.get(id);
    if (target !== undefined && target.keyRecord === undefined) {
      return;
    }
    const kind = target === undefined ? undefined : await this.#kindOf(target);
    if (target === undefined || kind === undefined) {
      const deferral = this.#deferral();
      if (deferral !== undefined) {
        const waiting = await deferral.deferredRetractions(id);
        if (waiting.some((entry) => entry.kind === targetKind && entry.author === event.author)) {
          return;
        }
        if (
          (await deferral.deferredRetractionCount(event.author)) <
          MAX_DEFERRED_RETRACTIONS_PER_AUTHOR
        ) {
          await deferral.deferRetraction(id, { kind: targetKind, author: event.author });
          return;
        }
      }
      // Past the cap, or on a store without deferrals: the graph keeps the
      // Retraction node, and `#settleDeferred` reads it when the target is
      // applied.
      if (this.#options.sink.retractionsOf !== undefined) {
        return;
      }
      // ponytail: with no graph to ask either, the creator's retraction, or a
      // known target's author's, tombstones at once, as before #33: it may
      // delete a target a wrong-kind retraction names, but never keeps one a
      // right one names. Anyone else's waits for nothing.
      if (event.author === this.#options.creator || target?.envelope.author === event.author) {
        await this.#options.store.retract(id);
      }
      return;
    }
    if (kind === targetKind && this.#mayRetract(event.author, target.envelope.author)) {
      await this.#options.store.retract(id);
    }
  }

  #mayRetract(retractor: string, targetAuthor: string): boolean {
    return retractor === this.#options.creator || retractor === targetAuthor;
  }

  // Decides the retractions that waited for event `id`, now that it is in
  // the graph: its key record goes if one of them names its kind and may
  // retract it. On first receive this runs before the envelope is stored,
  // so the store keeps only the envelope; from `retryHeld` or a late key
  // record, `retract` drops the stored key record.
  async #settleDeferred(id: string, kind: string, author: string): Promise<void> {
    const waiting = await this.#waitingFor(id);
    if (waiting.some((entry) => entry.kind === kind && this.#mayRetract(entry.author, author))) {
      await this.#options.store.retract(id);
    }
    // Last, so a failed `retract` leaves them for the next try.
    await this.#dropDeferred(id);
  }

  // The retractions that name `id`: those waiting in the store, and those
  // the graph holds (one indexed lookup), which covers any the store could
  // not keep.
  async #waitingFor(id: string): Promise<DeferredRetraction[]> {
    const waiting = (await this.#deferral()?.deferredRetractions(id)) ?? [];
    const recorded = (await this.#options.sink.retractionsOf?.(id)) ?? [];
    return [...waiting, ...recorded];
  }

  // The store's deferral methods, only when it has all four, so deferrals
  // outlive a restart. Otherwise retractions do not wait (`#retractTarget`).
  #deferral(): Required<Pick<SyncStore, DeferralMethod>> | undefined {
    const { store } = this.#options;
    const { deferRetraction, deferredRetractions, clearDeferredRetractions } = store;
    const { deferredRetractionCount } = store;
    if (
      !deferRetraction ||
      !deferredRetractions ||
      !clearDeferredRetractions ||
      !deferredRetractionCount
    ) {
      return undefined;
    }
    return {
      deferRetraction: deferRetraction.bind(store),
      deferredRetractions: deferredRetractions.bind(store),
      clearDeferredRetractions: clearDeferredRetractions.bind(store),
      deferredRetractionCount: deferredRetractionCount.bind(store),
    };
  }

  // Drops the retractions that waited in the store for `id`.
  async #dropDeferred(id: string): Promise<void> {
    const deferral = this.#deferral();
    if (deferral !== undefined && (await deferral.deferredRetractions(id)).length > 0) {
      await deferral.clearDeferredRetractions(id);
    }
  }

  // A stored target's kind, or undefined when this device cannot open it
  // yet (a signer or key it does not know). It fails closed: nothing is
  // deleted on a guess.
  async #kindOf(target: StoredEnvelope): Promise<string | undefined> {
    if (target.keyRecord === undefined) {
      return undefined;
    }
    try {
      const opened = await openEnvelope({
        envelope: target.envelope,
        keyRecord: target.keyRecord,
        project: this.#options.project,
        projectKeyFor: this.#projectKeyFor,
        isAuthorDevice: (author, device, epoch) => this.#signerKind(author, device, epoch),
        isMemberAdded: isInviteMemberAdded,
        eventIdOf: (bytes) => sha256Hex(fromUtf8(bytes)),
        isRetracted: () => false,
      });
      const value = JSON.parse(fromUtf8(opened.eventBytes)) as { kind?: unknown };
      return typeof value.kind === "string" ? value.kind : undefined;
    } catch {
      return undefined;
    }
  }

  // Who may sign: membership's answer, or "invite" for another spend of an
  // invite this device saw spent in the same epoch, so the graph can pick
  // the lowest event ID. `isMemberAdded` still requires a MemberAdded that
  // names this invite.
  async #signerKind(author: string, device: string, epoch: number): Promise<SignerKind | false> {
    const kind = await this.#authorize(author, device, epoch);
    if (kind === false && this.#ledger.spentIn(device) === epoch) {
      return "invite";
    }
    return kind;
  }
}

// The event ID an envelope claims, for an outcome when taking it in failed.
function claimedEventId(envelope: unknown): string | null {
  const id = (envelope as { eventId?: unknown } | null)?.eventId;
  return typeof id === "string" ? id : null;
}

const FAILED = "Commons failed on it";
/** How many event IDs `onError` remembers, so it is called once per ID. */
const MAX_REPORTED = 1000;

/**
 * Thrown by `failReplay`: rebuilding membership from stored events failed
 * on one. The message holds only the event ID and the error's name, never
 * the error's own message, which may quote event text.
 */
export class ReplayError extends Error {
  override readonly name = "ReplayError";
  constructor(
    readonly eventId: string | null,
    readonly errorName: string,
  ) {
    super(
      `Commons could not rebuild this project's members from stored event ${eventId ?? "(no ID)"} (${errorName}).`,
    );
  }
}

/** The `onError` of a startup replay: stop it with a `ReplayError`. */
export function failReplay(error: unknown, eventId: string | null): never {
  // From `retryHeld`, inside `receive`: already named its event.
  if (error instanceof ReplayError) {
    throw error;
  }
  throw new ReplayError(eventId, error instanceof Error ? error.name : typeof error);
}

// The default `onError`: the error's name and the event ID, never its
// message, which may quote event text.
function logFailure(error: unknown, eventId: string | null): void {
  const name = error instanceof Error ? error.name : typeof error;
  console.error(`Commons sync failed on event ${eventId ?? "(no ID)"}: ${name}`);
}
