// One project on the relay: its manifest gate, its stored envelopes, and its
// connections. The Node adapter keeps one `RelayProject` per project in
// memory; the Worker adapter keeps one per Durable Object.
//
// Every message of a project is handled in one queue, one at a time, so a
// manifest update never interleaves with an envelope check, and two
// envelopes signed by one invite key cannot both pass. After each await in a
// check, the device and invite lists are read again from the gate before
// anything is stored.
//
// The relay never lists projects, never logs envelope contents, and stores
// nothing readable besides manifests (public keys) and one activity time.

import {
  type Envelope,
  EVENT_ID_PATTERN,
  envelopeHash,
  type KeyRecord,
  manifestHash,
  parseEnvelope,
  parseKeyRecord,
  parseManifest,
  RelayGate,
  type RelayManifest,
  verifyManifest,
} from "@commons/core";
import {
  BucketIndex,
  type ClientMessage,
  differingBuckets,
  encodeMessage,
  MAX_BUNDLE_LENGTH,
  MAX_IDS_PER_MESSAGE,
  MAX_MESSAGE_LENGTH,
  MAX_PUT_ENVELOPES,
  newChallenge,
  ProtocolError,
  parseClientMessage,
  type RejectReason,
  type RelayMessage,
  verifyHello,
} from "@commons/core/sync";
import { DEFAULT_LIMITS, type RelayLimits, TokenBucket } from "./limits.js";
import type { ProjectStorage } from "./storage.js";

/** WebSocket close codes the relay uses. 4000 to 4999 are free for applications. */
export const CLOSE_CODES = {
  normal: 1000,
  policy: 1008,
  tooBig: 1009,
  error: 1011,
  removed: 4003,
  helloTimeout: 4008,
  tooManyConnections: 4029,
  expired: 4040,
} as const;

/** How an adapter sends to and closes one connection. */
export interface SessionTransport {
  send(text: string): void;
  close(code: number, reason: string): void;
  /** Saves the session's state, so an adapter that hibernates can restore it. */
  save?(state: SessionState): void;
}

/** What the relay knows about a connection. Small and JSON-safe, for hibernation. */
export interface SessionState {
  readonly nonce: string;
  readonly device?: string | undefined;
  readonly via?: "device" | "invite" | undefined;
}

export class Session {
  state: SessionState;
  strikes = 0;
  readonly bucket: TokenBucket;

  constructor(
    readonly transport: SessionTransport,
    state: SessionState,
    limits: RelayLimits,
    now: number,
  ) {
    this.state = state;
    this.bucket = new TokenBucket(limits.connectionBurst, limits.connectionPerSecond, now);
  }

  get joined(): boolean {
    return this.state.via !== undefined;
  }

  send(message: RelayMessage): void {
    try {
      this.transport.send(encodeMessage(message));
    } catch {
      // The connection is closing. Its close handler removes it.
    }
  }

  close(code: number, reason: string): void {
    try {
      this.transport.close(code, reason);
    } catch {
      // Already closed.
    }
  }
}

export interface RelayProjectOptions {
  readonly limits?: Partial<RelayLimits>;
  /** ms since the Unix epoch. Date.now by default. */
  readonly now?: () => number;
  /**
   * Whether the relay may start a new project now, called when a first
   * manifest arrives. An adapter caps the number of projects with it.
   */
  readonly allowNewProject?: () => boolean;
  /** Counters for operators. Never receives keys, IDs, or envelope contents. */
  readonly onReject?: (reason: RejectReason) => void;
}

export class RelayProject {
  readonly project: string;
  readonly limits: RelayLimits;
  readonly #storage: ProjectStorage;
  readonly #now: () => number;
  readonly #options: RelayProjectOptions;
  readonly #sessions = new Set<Session>();
  readonly #index = new BucketIndex();
  readonly #projectBucket: TokenBucket;
  #gate: RelayGate | undefined;
  #usage = 0;
  #lastTouch: number | undefined;
  /** Whether storage holds an activity time yet. */
  #touchStored = false;
  #queue: Promise<void> = Promise.resolve();
  #destroyed = false;

  private constructor(project: string, storage: ProjectStorage, options: RelayProjectOptions) {
    this.project = project;
    this.#storage = storage;
    this.#options = options;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.#now = options.now ?? Date.now;
    this.#projectBucket = new TokenBucket(
      this.limits.projectBurst,
      this.limits.projectPerSecond,
      this.#now(),
    );
  }

  /**
   * Opens a project from its storage. A stored manifest chain is verified
   * again from its first manifest with `RelayGate.resume`, so storage that
   * swapped or forged a manifest stops the project from opening.
   */
  static async open(
    project: string,
    storage: ProjectStorage,
    options: RelayProjectOptions = {},
  ): Promise<RelayProject> {
    const relay = new RelayProject(project, storage, options);
    const snapshot = await storage.load();
    if (snapshot.manifests.length > 0) {
      relay.#gate = await RelayGate.resume(project, snapshot.manifests, snapshot.spentInvites);
    }
    for (const { eventId, author } of snapshot.events) {
      relay.#index.add(author, eventId);
    }
    relay.#usage = snapshot.usage;
    // A project with no recorded activity counts as active from now, so it still expires.
    relay.#lastTouch = snapshot.lastActive ?? relay.#now();
    relay.#touchStored = snapshot.lastActive !== undefined;
    return relay;
  }

  /** The current manifest version, or 0 before the first manifest. */
  get manifestVersion(): number {
    return this.#gate?.manifest.version ?? 0;
  }

  get connections(): number {
    return this.#sessions.size;
  }

  get eventCount(): number {
    return this.#index.size;
  }

  /** The relay's bucket summary, for tests. */
  bucketHashes(): Promise<Record<string, string>> {
    return this.#index.hashes();
  }

  /** Whether the project has been idle for longer than the expiry, at `now`. */
  isExpired(now: number): boolean {
    return now - (this.#lastTouch ?? now) >= this.limits.idleExpiryMs;
  }

  /**
   * A new connection. Sends the challenge. Refuses the connection when the
   * project has too many.
   */
  async connect(transport: SessionTransport): Promise<Session | undefined> {
    const session = new Session(
      transport,
      { nonce: await newChallenge() },
      this.limits,
      this.#now(),
    );
    if (this.#destroyed || this.#sessions.size >= this.limits.maxConnectionsPerProject) {
      session.send({ type: "reject", eventId: null, reason: "too many connections" });
      session.close(CLOSE_CODES.tooManyConnections, "too many connections");
      return undefined;
    }
    this.#sessions.add(session);
    transport.save?.(session.state);
    session.send({
      type: "challenge",
      nonce: session.state.nonce,
      manifestVersion: this.manifestVersion,
    });
    return session;
  }

  /** Rebuilds a connection's session after the adapter woke from hibernation. */
  restore(transport: SessionTransport, state: SessionState): Session {
    const session = new Session(transport, state, this.limits, this.#now());
    this.#sessions.add(session);
    return session;
  }

  disconnect(session: Session): void {
    this.#sessions.delete(session);
  }

  /** Handles one message from a connection. Never throws. */
  message(session: Session, data: unknown): Promise<void> {
    const run = this.#queue.then(() => this.#handle(session, data));
    this.#queue = run.catch(() => undefined);
    return run.catch(() => {
      session.send({ type: "reject", eventId: null, reason: "relay error" });
    });
  }

  /** Closes the connections that never sent a valid `hello`. Adapters call it on a timer. */
  closeUnjoined(session: Session): void {
    if (!session.joined && this.#sessions.has(session)) {
      session.close(CLOSE_CODES.helloTimeout, "no hello");
      this.#sessions.delete(session);
    }
  }

  /** Deletes everything stored for the project and closes its connections. */
  async expire(): Promise<void> {
    const run = this.#queue.then(async () => {
      this.#destroyed = true;
      for (const session of this.#sessions) {
        session.close(CLOSE_CODES.expired, "project expired");
      }
      this.#sessions.clear();
      await this.#storage.destroy();
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  #reject(session: Session, eventId: string | null, reason: RejectReason, strike = true): void {
    this.#options.onReject?.(reason);
    session.send({ type: "reject", eventId, reason });
    if (strike) {
      session.strikes += 1;
      if (session.strikes >= this.limits.maxStrikes) {
        session.close(CLOSE_CODES.policy, "too many refused messages");
        this.#sessions.delete(session);
      }
    }
  }

  async #handle(session: Session, data: unknown): Promise<void> {
    if (!this.#sessions.has(session) || this.#destroyed) {
      return;
    }
    const now = this.#now();
    if (!session.bucket.take(1, now)) {
      this.#reject(session, null, "rate limited");
      return;
    }
    let message: ClientMessage;
    try {
      message = parseClientMessage(data);
    } catch (error) {
      if (error instanceof ProtocolError) {
        this.#reject(session, null, "malformed");
        return;
      }
      throw error;
    }
    if (message.type === "manifest") {
      return this.#onManifest(session, message.signed, now);
    }
    if (message.type === "invite.get") {
      return this.#onInviteGet(session, message.id, now);
    }
    if (message.type === "hello") {
      return this.#onHello(session, message, now);
    }
    if (!session.joined) {
      this.#reject(session, null, "not joined");
      return;
    }
    await this.#touch(now);
    switch (message.type) {
      case "put":
        return this.#onPut(session, message, now);
      case "ids":
        return this.#onIds(session, message.eventIds);
      case "want":
        return this.#onWant(session, message.eventIds);
      case "invite.put":
        return this.#onInvitePut(session, message.bundle, now);
      case "retract":
        return this.#onRetract(session, message.eventIds);
    }
  }

  async #touch(now: number): Promise<void> {
    if (
      !this.#touchStored ||
      this.#lastTouch === undefined ||
      now - this.#lastTouch >= this.limits.touchEveryMs
    ) {
      this.#lastTouch = now;
      this.#touchStored = true;
      await this.#storage.touch(now);
    }
  }

  /** Whether a joined session's key may still use the project at `now`. */
  #mayStay(session: Session, now: number): boolean {
    const gate = this.#gate;
    const device = session.state.device;
    if (gate === undefined || device === undefined) {
      return false;
    }
    if (gate.manifest.devices.includes(device)) {
      return session.state.via === "device";
    }
    // An invite connection stays until its invite leaves the manifest or
    // expires, so the new member can finish joining after spending it.
    const invite = gate.manifest.invites.find((entry) => entry.key === device);
    return session.state.via === "invite" && invite !== undefined && now < invite.expiresAt;
  }

  async #onManifest(session: Session, signed: unknown, now: number): Promise<void> {
    let manifest: RelayManifest;
    try {
      manifest = await parseManifest(signed);
    } catch {
      this.#reject(session, null, "manifest refused");
      return;
    }
    if (manifest.project !== this.project) {
      this.#reject(session, null, "another project");
      return;
    }
    const gate = this.#gate;
    if (gate === undefined) {
      if (manifest.version !== 1) {
        session.send({ type: "reject", eventId: null, reason: "manifest gap", manifestVersion: 0 });
        return;
      }
      if (this.#options.allowNewProject !== undefined && !this.#options.allowNewProject()) {
        this.#reject(session, null, "manifest refused");
        return;
      }
      let created: RelayGate;
      try {
        created = await RelayGate.create(this.project, manifest);
      } catch {
        this.#reject(session, null, "manifest refused");
        return;
      }
      if (this.#gate !== undefined) {
        // Another first manifest won while this one was checked.
        this.#reject(session, null, "manifest refused");
        return;
      }
      await this.#storage.appendManifest(1, created.manifest);
      this.#gate = created;
      await this.#touch(now);
      return;
    }
    const current = gate.manifest;
    if (manifest.version <= current.version) {
      // A copy of a manifest the relay holds is fine; a different one is a fork.
      const held = current.version === manifest.version ? current : undefined;
      if (held !== undefined && (await manifestHash(held)) === (await manifestHash(manifest))) {
        return;
      }
      if (held === undefined) {
        return;
      }
      this.#reject(session, null, "manifest refused");
      return;
    }
    if (manifest.version > current.version + 1) {
      session.send({
        type: "reject",
        eventId: null,
        reason: "manifest gap",
        manifestVersion: current.version,
      });
      return;
    }
    try {
      await verifyManifest(manifest, current);
    } catch {
      this.#reject(session, null, "manifest refused");
      return;
    }
    if (this.#gate?.manifest !== current) {
      this.#reject(session, null, "manifest refused");
      return;
    }
    // Durable first: a manifest the relay acts on is never lost by a restart.
    await this.#storage.appendManifest(manifest.version, manifest);
    await gate.update(manifest);
    await this.#afterManifest(now);
    for (const other of this.#sessions) {
      if (other !== session && other.joined) {
        other.send({ type: "manifest", signed: { ...manifest } });
      }
    }
  }

  /** Closes connections whose key left the manifest, and deletes closed invites' bundles. */
  async #afterManifest(now: number): Promise<void> {
    const gate = this.#gate;
    if (gate === undefined) {
      return;
    }
    for (const session of [...this.#sessions]) {
      if (session.joined && !this.#mayStay(session, now)) {
        session.close(CLOSE_CODES.removed, "removed from the manifest");
        this.#sessions.delete(session);
      }
    }
    for (const invite of gate.closedInvites(now)) {
      await this.#storage.deleteBundle(invite.bundle);
    }
    gate.pruneSpentInvites(now);
    await this.#storage.writeSpentInvites(gate.spentInvites);
  }

  async #onHello(
    session: Session,
    hello: Extract<ClientMessage, { type: "hello" }>,
    now: number,
  ): Promise<void> {
    if (session.joined) {
      this.#reject(session, null, "hello refused");
      return;
    }
    if (hello.project !== this.project) {
      this.#reject(session, null, "another project");
      return;
    }
    if (this.#gate === undefined) {
      this.#reject(session, null, "unknown project");
      return;
    }
    const verified = await verifyHello(this.project, session.state.nonce, hello.device, hello.sig);
    // Read the manifest again after the await.
    const via = this.#keyKind(hello.device, now);
    if (!verified || via === undefined) {
      this.#reject(session, null, "hello refused");
      return;
    }
    session.state = { nonce: session.state.nonce, device: hello.device, via };
    session.transport.save?.(session.state);
    await this.#touch(now);
    const gate = this.#gate;
    for (const manifest of await this.#chainAfter(hello.manifestVersion, gate)) {
      session.send({ type: "manifest", signed: { ...manifest } });
    }
    const mine = await this.#index.hashes();
    const buckets = differingBuckets(mine, hello.buckets);
    session.send({ type: "need", buckets, via });
    for (const bucket of buckets) {
      const ids = this.#index.ids(bucket);
      for (let start = 0; start < ids.length; start += MAX_IDS_PER_MESSAGE) {
        session.send({
          type: "ids",
          bucket,
          eventIds: ids.slice(start, start + MAX_IDS_PER_MESSAGE),
        });
      }
    }
  }

  /** Whether `key` is a device, or an open and unspent invite, in the current manifest. */
  #keyKind(key: string, now: number): "device" | "invite" | undefined {
    const gate = this.#gate;
    if (gate === undefined) {
      return undefined;
    }
    if (gate.manifest.devices.includes(key)) {
      return "device";
    }
    const invite = gate.manifest.invites.find((entry) => entry.key === key);
    const spent = gate.spentInvites.some((entry) => entry.key === key);
    return invite !== undefined && !spent && now < invite.expiresAt ? "invite" : undefined;
  }

  async #chainAfter(version: number, gate: RelayGate | undefined): Promise<RelayManifest[]> {
    if (gate === undefined || version >= gate.manifest.version) {
      return [];
    }
    const snapshot = await this.#storage.load();
    const chain: RelayManifest[] = [];
    for (const manifest of snapshot.manifests.slice(version)) {
      chain.push(await parseManifest(manifest));
    }
    return chain;
  }

  async #onPut(
    session: Session,
    put: Extract<ClientMessage, { type: "put" }>,
    now: number,
  ): Promise<void> {
    const gate = this.#gate;
    if (gate === undefined) {
      this.#reject(session, null, "unknown project");
      return;
    }
    if (!this.#projectBucket.take(put.envelopes.length, now)) {
      for (const envelope of put.envelopes) {
        this.#reject(session, idOf(envelope), "rate limited", false);
      }
      session.strikes += 1;
      return;
    }
    const accepted: string[] = [];
    const forwarded: { envelope: Envelope; keyRecord?: KeyRecord }[] = [];
    const records = new Map<string, unknown[]>();
    for (const record of put.keyRecords) {
      const id = idOf(record);
      if (id !== null) {
        records.set(id, [...(records.get(id) ?? []), record]);
      }
    }
    for (const value of put.envelopes) {
      const result = await this.#acceptEnvelope(session, value, now);
      if (typeof result === "string") {
        this.#reject(session, idOf(value), result);
        continue;
      }
      const { envelope, stored } = result;
      accepted.push(envelope.eventId);
      const keyRecord = await this.#acceptKeyRecord(envelope, records.get(envelope.eventId) ?? []);
      if (stored || keyRecord !== undefined) {
        forwarded.push(keyRecord === undefined ? { envelope } : { envelope, keyRecord });
      }
    }
    if (accepted.length > 0) {
      session.send({ type: "ack", eventIds: accepted });
    }
    if (forwarded.length > 0) {
      const message: RelayMessage = {
        type: "put",
        envelopes: forwarded.map((item) => ({ ...item.envelope })),
        keyRecords: forwarded.flatMap((item) =>
          item.keyRecord === undefined ? [] : [{ ...item.keyRecord }],
        ),
      };
      for (const other of this.#sessions) {
        if (other !== session && other.joined) {
          other.send(message);
        }
      }
    }
  }

  /**
   * The checks on one envelope (LLD-04): its size, its shape, an event ID not
   * already stored, the project's storage limit, and `RelayGate.check`: a
   * valid signature by a device or open invite key in the current manifest.
   * Returns the reason on refusal.
   */
  async #acceptEnvelope(
    session: Session,
    value: unknown,
    now: number,
  ): Promise<{ envelope: Envelope; stored: boolean } | RejectReason> {
    const length = JSON.stringify(value).length;
    if (length > this.limits.maxEnvelopeLength) {
      return "envelope too large";
    }
    let envelope: Envelope;
    try {
      envelope = await parseEnvelope(value);
    } catch {
      return "malformed";
    }
    if (envelope.project !== this.project) {
      return "another project";
    }
    if (session.state.via === "invite" && envelope.device !== session.state.device) {
      return "invite key may not do this";
    }
    const existing = await this.#storage.getEnvelope(envelope.eventId);
    if (existing !== undefined) {
      // The same envelope again, such as after a lost ack, is acknowledged.
      return existing.hash === (await envelopeHash(envelope))
        ? { envelope: existing.envelope, stored: false }
        : "event already stored";
    }
    if (this.#usage + length > this.limits.maxProjectBytes) {
      return "project storage full";
    }
    const gate = this.#gate as RelayGate;
    const result = await gate.check(envelope, now);
    if (!result.accepted) {
      return result.reason;
    }
    // Read the lists again after the await, before storing anything.
    const devices = gate.manifest.devices;
    if (result.via === "device" && !devices.includes(envelope.device)) {
      return "signer is not in the manifest";
    }
    if (result.via === "invite") {
      // Durable before the envelope is stored or forwarded, so a crash
      // between the two can never let the invite work again.
      await this.#storage.writeSpentInvites(gate.spentInvites);
      await this.#storage.deleteBundle(result.bundle);
    }
    if ((await this.#storage.getEnvelope(envelope.eventId)) !== undefined) {
      return "event already stored";
    }
    await this.#storage.putEnvelope({ envelope, hash: await envelopeHash(envelope) }, length);
    this.#usage += length;
    this.#index.add(envelope.author, envelope.eventId);
    return { envelope, stored: true };
  }

  /**
   * Stores the first valid key record for an envelope that has none: signed
   * by the envelope's device, matching its event, epoch, and key ID, and not
   * retracted. Returns the record now stored for the envelope, if any.
   */
  async #acceptKeyRecord(
    envelope: Envelope,
    candidates: readonly unknown[],
  ): Promise<KeyRecord | undefined> {
    const slot = await envelopeHash(envelope);
    if (await this.#storage.isRetracted(envelope.eventId)) {
      return undefined;
    }
    const held = await this.#storage.getKeyRecord(slot);
    if (held !== undefined) {
      return undefined;
    }
    for (const value of candidates) {
      let record: KeyRecord;
      try {
        record = await parseKeyRecord(value);
      } catch {
        continue;
      }
      const matches =
        record.eventId === envelope.eventId &&
        record.epoch === envelope.epoch &&
        record.keyId === envelope.keyId &&
        record.device === envelope.device;
      const length = JSON.stringify(record).length;
      if (!matches || length > this.limits.maxEnvelopeLength) {
        continue;
      }
      if (this.#usage + length > this.limits.maxProjectBytes) {
        return undefined;
      }
      if (!(await (this.#gate as RelayGate).checkKeyRecord(record))) {
        continue;
      }
      if (
        (await this.#storage.isRetracted(envelope.eventId)) ||
        (await this.#storage.getKeyRecord(slot)) !== undefined
      ) {
        return undefined;
      }
      await this.#storage.putKeyRecord(slot, record, length);
      this.#usage += length;
      return record;
    }
    return undefined;
  }

  async #onIds(session: Session, eventIds: readonly string[]): Promise<void> {
    const missing: string[] = [];
    for (const id of eventIds) {
      if ((await this.#storage.getEnvelope(id)) === undefined) {
        missing.push(id);
      }
    }
    if (missing.length > 0) {
      session.send({ type: "want", eventIds: missing });
    }
  }

  async #onWant(session: Session, eventIds: readonly string[]): Promise<void> {
    let envelopes: Record<string, unknown>[] = [];
    let keyRecords: Record<string, unknown>[] = [];
    let length = 0;
    const flush = () => {
      if (envelopes.length > 0) {
        session.send({ type: "put", envelopes, keyRecords });
      }
      envelopes = [];
      keyRecords = [];
      length = 0;
    };
    for (const id of eventIds) {
      const stored = await this.#storage.getEnvelope(id);
      if (stored === undefined) {
        continue;
      }
      const record = (await this.#storage.isRetracted(id))
        ? undefined
        : await this.#storage.getKeyRecord(stored.hash);
      const size =
        JSON.stringify(stored.envelope).length +
        (record === undefined ? 0 : JSON.stringify(record).length);
      if (envelopes.length >= MAX_PUT_ENVELOPES || length + size > MAX_MESSAGE_LENGTH / 2) {
        flush();
      }
      envelopes.push({ ...stored.envelope });
      if (record !== undefined) {
        keyRecords.push({ ...record });
      }
      length += size;
    }
    flush();
  }

  async #onInvitePut(
    session: Session,
    bundle: Record<string, unknown>,
    now: number,
  ): Promise<void> {
    const gate = this.#gate;
    const id = typeof bundle.id === "string" ? bundle.id : undefined;
    const length = JSON.stringify(bundle).length;
    if (session.state.via !== "device") {
      this.#reject(session, null, "invite key may not do this");
      return;
    }
    const open = gate?.manifest.invites.find(
      (entry) =>
        entry.bundle === id &&
        now < entry.expiresAt &&
        !gate.spentInvites.some((spent) => spent.key === entry.key),
    );
    if (id === undefined || open === undefined || length > MAX_BUNDLE_LENGTH) {
      this.#reject(session, null, "bundle refused");
      return;
    }
    if (this.#usage + length > this.limits.maxProjectBytes) {
      this.#reject(session, null, "project storage full");
      return;
    }
    if ((await this.#storage.getBundle(id)) === undefined) {
      await this.#storage.putBundle(id, bundle, length);
      this.#usage += length;
    }
    session.send({ type: "invite", id, bundle });
  }

  async #onInviteGet(session: Session, id: string, now: number): Promise<void> {
    const gate = this.#gate;
    const open = gate?.manifest.invites.find(
      (entry) =>
        entry.bundle === id &&
        now < entry.expiresAt &&
        !gate.spentInvites.some((spent) => spent.key === entry.key),
    );
    const bundle = open === undefined ? undefined : await this.#storage.getBundle(id);
    session.send({
      type: "invite",
      id,
      bundle: bundle === undefined ? null : (bundle as Record<string, unknown>),
    });
  }

  async #onRetract(session: Session, eventIds: readonly string[]): Promise<void> {
    if (session.state.via !== "device") {
      this.#reject(session, null, "invite key may not do this");
      return;
    }
    for (const id of eventIds) {
      await this.#storage.retract(id);
    }
    session.send({ type: "ack", eventIds: [...eventIds] });
  }
}

/** The event ID an untrusted envelope or key record claims, if it looks like one. */
function idOf(value: Record<string, unknown>): string | null {
  const id = value.eventId;
  return typeof id === "string" && EVENT_ID_PATTERN.test(id) ? id : null;
}
