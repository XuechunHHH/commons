// The device side of sync: one WebSocket to the relay, an outbox of local
// writes the relay has not acknowledged, catch-up by bucket hashes on every
// connect, and reconnects that back off from 1 second to 30, with jitter.
//
// `pause()` closes the socket and keeps writing to the outbox; `resume()`
// connects again and sends what was written meanwhile. Each acknowledged
// write records how long the relay took to accept it, for the status bar.

import type { SealedEnvelope } from "../crypto/envelope.js";
import { deviceIdOf, type SigningKeyPair } from "../crypto/keys.js";
import type { Event } from "../events.js";
import { BucketIndex } from "./buckets.js";
import type { EventIntake, IntakeOutcome } from "./intake.js";
import type { ManifestChain } from "./membership.js";
import {
  type ClientMessage,
  encodeMessage,
  MAX_IDS_PER_MESSAGE,
  MAX_MESSAGE_LENGTH,
  MAX_PUT_ENVELOPES,
  PERMANENT_REJECTS,
  ProtocolError,
  parseRelayMessage,
  projectPath,
  type RejectReason,
  type RelayMessage,
  signHello,
} from "./protocol.js";
import type { SyncStore } from "./store.js";

/** The first reconnect delay, in ms. */
export const RECONNECT_INITIAL_MS = 1_000;
/** The longest reconnect delay, in ms. */
export const RECONNECT_MAX_MS = 30_000;
/** How long to wait before sending writes the relay refused for a passing reason, in ms. */
export const OUTBOX_RETRY_MS = 1_000;
/** How many acknowledgement times `SyncStatus.ackTimes` keeps. */
export const ACK_TIMES_KEPT = 1_000;

/**
 * The delay before reconnect attempt `attempt` (0 for the first): doubling
 * from `initialMs` up to `maxMs`, then a random point in its upper half, so
 * devices that lost the relay together do not all return at once.
 */
export function reconnectDelay(
  attempt: number,
  random: () => number = Math.random,
  initialMs: number = RECONNECT_INITIAL_MS,
  maxMs: number = RECONNECT_MAX_MS,
): number {
  const base = Math.min(maxMs, initialMs * 2 ** Math.min(attempt, 30));
  return base / 2 + random() * (base / 2);
}

/** The subset of the WHATWG WebSocket the client uses. Browsers and Node.js 22 provide it. */
export interface SyncSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type SocketFactory = (url: string) => SyncSocket;

/** `WebSocket.OPEN`. */
const SOCKET_OPEN = 1;
/** The WebSocket close code for a normal close. */
const CLOSE_NORMAL = 1000;

export interface SyncClientOptions {
  /** The relay's base URL, such as `ws://127.0.0.1:8787`. The project path is added. */
  readonly relayUrl: string;
  readonly project: string;
  /** The key that signs `hello`: the device key, or an invite key while joining. */
  readonly signer: SigningKeyPair;
  readonly store: SyncStore;
  readonly intake: EventIntake;
  readonly chain: ManifestChain;
  readonly socket?: SocketFactory;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly reconnectInitialMs?: number;
  readonly reconnectMaxMs?: number;
  /** Called after envelopes from the relay were taken in. */
  readonly onReceive?: (outcomes: readonly IntakeOutcome[]) => void;
  /** Called when the relay refused a local write for good. */
  readonly onReject?: (eventId: string | null, reason: RejectReason) => void;
  /** Called when the verified manifest chain grew. */
  readonly onManifest?: (version: number) => void;
  /** Called on a protocol or verification problem. Never holds keys or event content. */
  readonly onError?: (message: string) => void;
}

export type SyncState = "idle" | "connecting" | "joining" | "live" | "paused" | "stopped";

export interface SyncStatus {
  readonly state: SyncState;
  readonly outbox: number;
  /** ms from each write to its acknowledgement, newest last. */
  readonly ackTimes: readonly number[];
  readonly lastAckMs: number | undefined;
  readonly reconnects: number;
}

export class SyncClient {
  readonly #options: SyncClientOptions;
  readonly #index = new BucketIndex();
  readonly #now: () => number;
  readonly #random: () => number;
  /** When each outbox entry was written, for its acknowledgement time. */
  readonly #writtenAt = new Map<string, number>();
  /** Event IDs this device refused, so it does not ask for them again on this run. */
  readonly #refused = new Set<string>();
  readonly #ackTimes: number[] = [];
  /** Callers waiting for the relay's answer about an invite bundle, by bundle ID. */
  readonly #inviteWaiters = new Map<string, ((bundle: Record<string, unknown> | null) => void)[]>();
  /** ms since the Unix epoch before which the relay asked not to be tried again. */
  #retryAfterUntil = 0;
  /** Retracts sent on the current connection and not yet answered. */
  readonly #retractsInFlight = new Set<string>();
  #socket: SyncSocket | undefined;
  #state: SyncState = "idle";
  #attempt = 0;
  #reconnects = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #queue: Promise<void> = Promise.resolve();
  #indexed = false;

  constructor(options: SyncClientOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? Math.random;
  }

  get status(): SyncStatus {
    return {
      state: this.#state,
      outbox: this.#writtenAt.size,
      ackTimes: [...this.#ackTimes],
      lastAckMs: this.#ackTimes[this.#ackTimes.length - 1],
      reconnects: this.#reconnects,
    };
  }

  /** The device's bucket summary, to compare copies in tests and diagnostics. */
  bucketHashes(): Promise<Record<string, string>> {
    return this.#serial(async () => {
      await this.#ensureIndex();
      return this.#index.hashes();
    });
  }

  /** Connects, and keeps reconnecting until `stop` or `pause`. */
  start(): Promise<void> {
    return this.#serial(async () => {
      await this.#ensureIndex();
      if (this.#state === "idle" || this.#state === "paused") {
        this.#connect();
      }
    });
  }

  /** Closes the socket and stops reconnecting. Writes still go to the outbox. */
  pause(): void {
    this.#state = "paused";
    this.#disconnect();
  }

  resume(): Promise<void> {
    if (this.#state !== "paused") {
      return Promise.resolve();
    }
    this.#state = "idle";
    this.#attempt = 0;
    return this.start();
  }

  stop(): void {
    this.#state = "stopped";
    this.#disconnect();
  }

  /**
   * Applies a local event, stores its envelope, and queues it for the relay.
   * Seal it with `sealForSync`, which refuses private facts.
   */
  publish(event: Event, sealed: SealedEnvelope): Promise<void> {
    return this.#serial(async () => {
      await this.#ensureIndex();
      await this.#options.intake.local(event, sealed);
      const { envelope, keyRecord } = sealed;
      this.#index.add(envelope.author, envelope.eventId);
      await this.#options.store.addToOutbox(envelope.eventId);
      this.#writtenAt.set(envelope.eventId, this.#now());
      if (this.#state === "live") {
        this.#sendPuts([{ envelope, keyRecord }]);
      }
    });
  }

  /**
   * Retracts an event: deletes its key record here and queues a retract for
   * the relay, sent now if live and otherwise on the next connect. A received
   * `Retracted` queues one the same way, through `SyncStore.retract`.
   */
  retract(eventId: string): Promise<void> {
    return this.#serial(async () => {
      await this.#options.store.retract(eventId);
      if (this.#state === "live") {
        await this.#flushRetracts();
      }
    });
  }

  /**
   * Sends the queued retracts for envelopes this device signed: the relay
   * deletes only those. Others are dropped from the queue, because the
   * author's device sends them when it applies the same `Retracted`.
   */
  async #flushRetracts(): Promise<void> {
    const store = this.#options.store;
    const device = await deviceIdOf(this.#options.signer.publicKey);
    const mine: string[] = [];
    for (const id of await store.pendingRetracts()) {
      if (this.#retractsInFlight.has(id)) {
        continue;
      }
      const item = await store.get(id);
      if (item?.envelope.device === device) {
        mine.push(id);
      } else {
        await store.removePendingRetract(id);
      }
    }
    for (let start = 0; start < mine.length; start += MAX_IDS_PER_MESSAGE) {
      const batch = mine.slice(start, start + MAX_IDS_PER_MESSAGE);
      for (const id of batch) {
        this.#retractsInFlight.add(id);
      }
      this.#send({ type: "retract", eventIds: batch });
    }
  }

  async #onRetracted(): Promise<void> {
    // The relay answers with the IDs it deleted; the rest of the batch it
    // does not hold, so none of them needs sending again.
    for (const id of [...this.#retractsInFlight]) {
      this.#retractsInFlight.delete(id);
      await this.#options.store.removePendingRetract(id);
    }
  }

  /**
   * Publishes the next manifest this device's admin key signed, such as one
   * from `createNextManifest` or `rotateProjectKey`: verifies it into the
   * chain, stores it, updates membership, and sends it to the relay now if
   * live, or on the next connect.
   */
  publishManifest(signed: unknown): Promise<void> {
    return this.#serial(async () => {
      if (await this.#options.chain.append(signed)) {
        await this.#options.store.appendManifest(signed);
        this.#options.onManifest?.(this.#options.chain.version);
        const outcomes = await this.#options.intake.manifestsChanged();
        if (outcomes.length > 0) {
          this.#options.onReceive?.(outcomes);
        }
      }
      if (this.#state === "live") {
        this.#send({ type: "manifest", signed: { ...(signed as Record<string, unknown>) } });
      }
    });
  }

  /**
   * Stores an invite bundle on the relay (LLD-05's `createInvite`), after
   * the manifest that lists the invite reached it. Resolves true once the
   * relay holds it; false if it refused, or the connection is not live.
   */
  putInvite(bundle: { readonly id: string }): Promise<boolean> {
    if (this.#state !== "live") {
      return Promise.resolve(false);
    }
    const answer = this.#waitForInvite(bundle.id);
    this.#send({ type: "invite.put", bundle: { ...bundle } });
    return answer.then((stored) => stored !== null);
  }

  /** Fetches an open invite's bundle by its ID. Null if the relay has none. */
  getInvite(id: string): Promise<Record<string, unknown> | null> {
    const socket = this.#socket;
    if (socket === undefined || socket.readyState !== SOCKET_OPEN) {
      return Promise.resolve(null);
    }
    const answer = this.#waitForInvite(id);
    this.#send({ type: "invite.get", id });
    return answer;
  }

  #waitForInvite(id: string): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      const waiting = this.#inviteWaiters.get(id) ?? [];
      waiting.push(resolve);
      this.#inviteWaiters.set(id, waiting);
    });
  }

  #onInvite(id: string, bundle: Record<string, unknown> | null): void {
    const waiting = this.#inviteWaiters.get(id) ?? [];
    this.#inviteWaiters.delete(id);
    for (const resolve of waiting) {
      resolve(bundle);
    }
  }

  /** Answers every waiting invite call with null, when the connection goes. */
  #dropInviteWaiters(): void {
    for (const id of [...this.#inviteWaiters.keys()]) {
      this.#onInvite(id, null);
    }
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #ensureIndex(): Promise<void> {
    if (this.#indexed) {
      return;
    }
    for (const item of await this.#options.store.list()) {
      this.#index.add(item.envelope.author, item.envelope.eventId);
    }
    const now = this.#now();
    for (const id of await this.#options.store.outbox()) {
      this.#writtenAt.set(id, now);
    }
    this.#indexed = true;
  }

  #connect(): void {
    const factory = this.#options.socket ?? defaultSocket;
    const url = `${this.#options.relayUrl.replace(/\/+$/, "")}${projectPath(this.#options.project)}`;
    this.#state = "connecting";
    let socket: SyncSocket;
    try {
      socket = factory(url);
    } catch {
      this.#scheduleReconnect();
      return;
    }
    this.#socket = socket;
    socket.onopen = () => {
      if (this.#socket === socket) {
        this.#state = "joining";
      }
    };
    socket.onmessage = (event) => {
      if (this.#socket !== socket) {
        return;
      }
      void this.#serial(() => this.#handle(socket, event.data)).catch((error: unknown) => {
        this.#report(error instanceof ProtocolError ? error.message : "sync message failed");
      });
    };
    socket.onclose = () => {
      if (this.#socket !== socket) {
        return;
      }
      this.#socket = undefined;
      this.#dropInviteWaiters();
      if (this.#state !== "paused" && this.#state !== "stopped") {
        this.#scheduleReconnect();
      }
    };
    socket.onerror = () => {
      // onclose follows and schedules the reconnect.
    };
  }

  #disconnect(): void {
    this.#dropInviteWaiters();
    clearTimeout(this.#timer);
    clearTimeout(this.#retryTimer);
    this.#timer = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket !== undefined) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close(CLOSE_NORMAL, "closed by the device");
      } catch {
        // Already closed.
      }
    }
  }

  #scheduleReconnect(): void {
    this.#state = "idle";
    clearTimeout(this.#timer);
    const delay = reconnectDelay(
      this.#attempt,
      this.#random,
      this.#options.reconnectInitialMs,
      this.#options.reconnectMaxMs,
    );
    this.#attempt += 1;
    const wait = Math.max(delay, this.#retryAfterUntil - this.#now());
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#state === "idle") {
        this.#reconnects += 1;
        this.#connect();
      }
    }, wait);
  }

  #send(message: ClientMessage): void {
    const socket = this.#socket;
    if (socket !== undefined && socket.readyState === SOCKET_OPEN) {
      socket.send(encodeMessage(message));
    }
  }

  #report(message: string): void {
    this.#options.onError?.(message);
  }

  async #handle(socket: SyncSocket, data: unknown): Promise<void> {
    if (this.#socket !== socket) {
      return;
    }
    const message = parseRelayMessage(data);
    if (message.type === "invite") {
      // Not queued behind sync work, and not needing a joined session.
      this.#onInvite(message.id, message.bundle);
      return;
    }
    switch (message.type) {
      case "challenge":
        return this.#onChallenge(message);
      case "manifest":
        return this.#onManifest(message.signed);
      case "need":
        return this.#onNeed(message.buckets);
      case "ids":
        return this.#onIds(message.eventIds);
      case "want":
        return this.#onWant(message.eventIds);
      case "put":
        return this.#onPut(message);
      case "ack":
        return this.#onAck(message.eventIds);
      case "retracted":
        return this.#onRetracted();
      case "reject":
        return this.#onReject(message);
    }
  }

  async #onChallenge(message: Extract<RelayMessage, { type: "challenge" }>): Promise<void> {
    const { chain, project, signer } = this.#options;
    // A relay that lost manifests, or was rolled back, gets them back from here.
    for (const manifest of chain.after(message.manifestVersion)) {
      this.#send({ type: "manifest", signed: { ...manifest } });
    }
    const { device, sig } = await signHello(project, message.nonce, signer);
    this.#send({
      type: "hello",
      project,
      device,
      manifestVersion: chain.version,
      buckets: await this.#index.hashes(),
      sig,
    });
  }

  async #onManifest(signed: unknown): Promise<void> {
    try {
      if (await this.#options.chain.append(signed)) {
        await this.#options.store.appendManifest(signed);
        this.#options.onManifest?.(this.#options.chain.version);
        // Membership follows the chain, and held events may now open.
        const outcomes = await this.#options.intake.manifestsChanged();
        if (outcomes.length > 0) {
          this.#options.onReceive?.(outcomes);
        }
      }
    } catch {
      this.#report("the relay sent a manifest that does not follow the verified chain");
    }
  }

  async #onNeed(buckets: readonly string[]): Promise<void> {
    this.#state = "live";
    this.#attempt = 0;
    this.#retractsInFlight.clear();
    for (const bucket of buckets) {
      // A bucket this device has nothing in needs no ids: the relay's own ids
      // for it are enough.
      const ids = this.#index.ids(bucket);
      for (let start = 0; start < ids.length; start += MAX_IDS_PER_MESSAGE) {
        this.#send({
          type: "ids",
          bucket,
          eventIds: ids.slice(start, start + MAX_IDS_PER_MESSAGE),
        });
      }
    }
    await this.#flushOutbox();
    await this.#flushRetracts();
  }

  async #onIds(eventIds: readonly string[]): Promise<void> {
    const missing: string[] = [];
    for (const id of eventIds) {
      if (!this.#refused.has(id) && (await this.#options.store.get(id)) === undefined) {
        missing.push(id);
      }
    }
    if (missing.length > 0) {
      this.#send({ type: "want", eventIds: missing });
    }
  }

  async #onWant(eventIds: readonly string[]): Promise<void> {
    const items = [];
    for (const id of eventIds) {
      const item = await this.#options.store.get(id);
      if (item !== undefined) {
        items.push(item);
      }
    }
    this.#sendPuts(items);
  }

  async #onPut(message: Extract<RelayMessage, { type: "put" }>): Promise<void> {
    const records = new Map<string, unknown>();
    for (const record of message.keyRecords) {
      if (typeof record.eventId === "string" && !records.has(record.eventId)) {
        records.set(record.eventId, record);
      }
    }
    const incoming = message.envelopes.map((envelope) => {
      const keyRecord =
        typeof envelope.eventId === "string" ? records.get(envelope.eventId) : undefined;
      return keyRecord === undefined ? { envelope } : { envelope, keyRecord };
    });
    const outcomes = await this.#options.intake.receive(incoming);
    for (const [index, outcome] of outcomes.entries()) {
      const envelope = message.envelopes[index];
      if (outcome.status === "refused") {
        if (outcome.eventId !== null) {
          this.#refused.add(outcome.eventId);
        }
        continue;
      }
      if (outcome.eventId !== null && typeof envelope?.author === "string") {
        this.#index.add(envelope.author, outcome.eventId);
      }
    }
    this.#options.onReceive?.(outcomes);
  }

  async #onAck(eventIds: readonly string[]): Promise<void> {
    const now = this.#now();
    for (const id of eventIds) {
      const writtenAt = this.#writtenAt.get(id);
      if (writtenAt === undefined) {
        continue;
      }
      this.#writtenAt.delete(id);
      await this.#options.store.removeFromOutbox(id);
      this.#ackTimes.push(now - writtenAt);
      if (this.#ackTimes.length > ACK_TIMES_KEPT) {
        this.#ackTimes.shift();
      }
    }
  }

  async #onReject(message: Extract<RelayMessage, { type: "reject" }>): Promise<void> {
    const { eventId, reason } = message;
    if (reason === "relay busy") {
      // The relay's budget is spent: wait as long as it says before trying again.
      this.#retryAfterUntil = Math.max(
        this.#retryAfterUntil,
        this.#now() + (message.retryAfterMs ?? OUTBOX_RETRY_MS),
      );
    }
    if (reason === "manifest gap" && message.manifestVersion !== undefined) {
      for (const manifest of this.#options.chain.after(message.manifestVersion)) {
        this.#send({ type: "manifest", signed: { ...manifest } });
      }
      return;
    }
    if (eventId !== null && this.#writtenAt.has(eventId)) {
      if (PERMANENT_REJECTS.has(reason)) {
        this.#writtenAt.delete(eventId);
        await this.#options.store.removeFromOutbox(eventId);
        this.#options.onReject?.(eventId, reason);
      } else {
        this.#scheduleOutboxRetry();
      }
      return;
    }
    if (eventId === null) {
      this.#options.onReject?.(null, reason);
      if (
        reason === "hello refused" ||
        reason === "too many connections" ||
        reason === "relay busy"
      ) {
        this.#socket?.close(CLOSE_NORMAL, "refused");
      }
    }
  }

  #scheduleOutboxRetry(): void {
    if (this.#retryTimer !== undefined) {
      return;
    }
    const wait = Math.max(OUTBOX_RETRY_MS, this.#retryAfterUntil - this.#now());
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (this.#state === "live") {
        void this.#serial(() => this.#flushOutbox());
      }
    }, wait);
  }

  async #flushOutbox(): Promise<void> {
    const items = [];
    for (const id of await this.#options.store.outbox()) {
      const item = await this.#options.store.get(id);
      if (item !== undefined) {
        items.push(item);
      }
    }
    this.#sendPuts(items);
  }

  /** Sends envelopes in `put` messages that stay under the protocol's limits. */
  #sendPuts(items: readonly { envelope: unknown; keyRecord?: unknown }[]): void {
    let envelopes: unknown[] = [];
    let keyRecords: unknown[] = [];
    let length = 0;
    const flush = () => {
      if (envelopes.length > 0) {
        this.#send({
          type: "put",
          envelopes: envelopes as Record<string, unknown>[],
          keyRecords: keyRecords as Record<string, unknown>[],
        });
      }
      envelopes = [];
      keyRecords = [];
      length = 0;
    };
    for (const item of items) {
      const size =
        JSON.stringify(item.envelope).length +
        (item.keyRecord === undefined ? 0 : JSON.stringify(item.keyRecord).length);
      if (envelopes.length >= MAX_PUT_ENVELOPES || length + size > MAX_MESSAGE_LENGTH / 2) {
        flush();
      }
      envelopes.push(item.envelope);
      if (item.keyRecord !== undefined) {
        keyRecords.push(item.keyRecord);
      }
      length += size;
    }
    flush();
  }
}

function defaultSocket(url: string): SyncSocket {
  return new WebSocket(url) as unknown as SyncSocket;
}

/** How long `fetchInviteBundle` waits for the relay, in ms. */
export const INVITE_FETCH_TIMEOUT_MS = 10_000;

/**
 * Fetches an invite bundle for a device that is joining and has no keys in
 * the project yet: it opens a connection, sends `invite.get` without a
 * hello, and closes. Resolves null if the relay has no open invite with
 * that bundle ID, or does not answer in time. Open the bundle with LLD-05's
 * `openInviteBundle`.
 */
export function fetchInviteBundle(
  relayUrl: string,
  project: string,
  id: string,
  socketFactory: SocketFactory = defaultSocket,
  timeoutMs: number = INVITE_FETCH_TIMEOUT_MS,
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const socket = socketFactory(`${relayUrl.replace(/\/+$/, "")}${projectPath(project)}`);
    let done = false;
    const finish = (bundle: Record<string, unknown> | null) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      try {
        socket.close(CLOSE_NORMAL, "done");
      } catch {
        // Already closed.
      }
      resolve(bundle);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.onmessage = (event) => {
      let message: RelayMessage;
      try {
        message = parseRelayMessage(event.data);
      } catch {
        finish(null);
        return;
      }
      if (message.type === "challenge") {
        socket.send(encodeMessage({ type: "invite.get", id }));
      } else if (message.type === "invite" && message.id === id) {
        finish(message.bundle);
      }
    };
    socket.onclose = () => finish(null);
    socket.onerror = () => finish(null);
  });
}
