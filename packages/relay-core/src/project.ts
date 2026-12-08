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
  verifyEnvelopeSignature,
  verifyKeyRecord,
  verifyManifest,
} from "@commons/core";
import {
  BucketIndex,
  bucketOf,
  CLOSE_CODES,
  type ClientMessage,
  differingBuckets,
  encodeMessage,
  MAX_BUNDLE_LENGTH,
  MAX_IDS_PER_MESSAGE,
  MAX_MESSAGE_LENGTH,
  MAX_PUT_ENVELOPES,
  memberIdOfDevice,
  newChallenge,
  ProtocolError,
  parseClientMessage,
  type RejectReason,
  type RelayMessage,
  verifyHello,
} from "@commons/core/sync";
import { DEFAULT_LIMITS, type RelayLimits, TokenBucket } from "./limits.js";
import type { ProjectStorage } from "./storage.js";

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
  /** Messages of this connection waiting in the project's queue. */
  queued = 0;
  /** Text of this connection waiting in the project's queue. */
  queuedLength = 0;
  /** Messages other than manifests sent before this connection's hello was handled. */
  unjoinedMessages = 0;
  /** Times this connection was refused because the share before hello was full. */
  shareFullRefusals = 0;
  /** Hellos of this connection waiting in the project's queue. */
  hellosQueued = 0;
  readonly bucket: TokenBucket;
  /** Envelopes the relay may still send this connection in answer to `want`. */
  readonly served: TokenBucket;

  constructor(
    readonly transport: SessionTransport,
    state: SessionState,
    limits: RelayLimits,
    now: number,
    /** When the connection opened, ms since the Unix epoch, for the hello timeout. */
    readonly openedAt: number = now,
  ) {
    this.state = state;
    this.bucket = new TokenBucket(limits.connectionBurst, limits.connectionPerSecond, now);
    this.served = new TokenBucket(limits.servedBurst, limits.servedPerSecond, now);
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
   * Takes a slot for a new project, called after a first manifest passed its
   * checks and before it is stored. Resolves false when the relay holds as
   * many projects as it allows. An adapter caps the number of projects with
   * it: the Node relay counts in memory, the Worker in one coordinating
   * Durable Object.
   */
  readonly reserveProject?: () => boolean | Promise<boolean>;
  /** Gives a slot back: when storing a reserved project failed, or the project expired. */
  readonly releaseProject?: () => void | Promise<void>;
  /** A relay-wide budget, so one client cannot use up a hosting plan's daily quotas. */
  readonly budget?: RelayBudget;
  /** Counters for operators. Never receives keys, IDs, or envelope contents. */
  readonly onReject?: (reason: RejectReason) => void;
  /**
   * Called when a connection's hello is accepted. The relay does not wait for
   * it, and a failure never affects the connection.
   */
  readonly onJoin?: (session: Session) => void | Promise<void>;
}

/**
 * What a relay-wide budget answers: true to go ahead, or how many ms to
 * wait. It must answer at once; an adapter refills it in the background.
 */
export interface RelayBudget {
  /** One message from a device. */
  takeMessage(now: number): true | number;
  /** Envelopes about to be stored, which cost storage writes. */
  takeEnvelopes(count: number, now: number): true | number;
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
  /** The verified manifest chain, first to last, kept so hello never reads storage. */
  readonly #chain: RelayManifest[] = [];
  /** Member IDs of every device any verified manifest listed: the authors a device may write as. */
  readonly #members = new Set<string>();
  /** Authors of stored envelopes. Capped, so `need` never exceeds `MAX_BUCKETS`. */
  readonly #authors = new Set<string>();
  /** The author each device writes as, fixed by its first accepted envelope. */
  readonly #deviceAuthors = new Map<string, string>();
  /**
   * Member IDs some device wrote as its own: real members. Only a device
   * writing as its own ID adds one, so no other device can make an ID look
   * taken, or make one up.
   */
  readonly #realMembers = new Set<string>();
  /** Text that connections without a hello have waiting in the queue. */
  #unjoinedQueuedLength = 0;
  #usage = 0;
  #lastTouch: number | undefined;
  /** Whether storage holds an activity time yet. */
  #touchStored = false;
  #queue: Promise<void> = Promise.resolve();
  /** Text waiting in the queue, in UTF-16 code units. */
  #queuedLength = 0;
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
      for (const manifest of snapshot.manifests) {
        const parsed = await parseManifest(manifest);
        relay.#chain.push(parsed);
        await relay.#learnMembers(parsed);
      }
    }
    // Stored events count only under authors a manifest vouches for, or as
    // the one MemberAdded a spent invite let in. Anything else, such as
    // envelopes made-up authors left before authors were checked, is not
    // offered to devices, so it can never push a need past MAX_BUCKETS.
    const spentEnvelopes = new Set(snapshot.spentInvites.map((spent) => spent.envelope));
    for (const { eventId, author } of snapshot.events) {
      if (!relay.#members.has(author)) {
        // Only a spent invite's MemberAdded can pass, so read storage only
        // while some spent envelope is still unfound: a project full of
        // unvouched rows costs no reads once they are all accounted for.
        if (spentEnvelopes.size === 0) {
          continue;
        }
        const stored = await storage.getEnvelope(eventId);
        if (stored === undefined || !spentEnvelopes.delete(stored.hash)) {
          continue;
        }
      }
      relay.#index.add(author, eventId);
      relay.#authors.add(author);
      // A stored author a manifest vouches for was written by a member's own
      // device; projects stored before bindings existed keep their members.
      if (relay.#members.has(author)) {
        relay.#realMembers.add(author);
      }
    }
    for (const [device, author] of (await storage.deviceAuthors?.()) ?? []) {
      relay.#deviceAuthors.set(device, author);
    }
    // Manifests count toward the project's storage too.
    relay.#usage =
      snapshot.usage +
      snapshot.manifests.reduce(
        (sum: number, manifest) => sum + JSON.stringify(manifest).length,
        0,
      );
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
   * A new connection. Sends the challenge. Connections that have not sent a
   * valid hello have their own small limit, and the oldest of them is closed
   * to make room, so silent connections can never lock members out. Only
   * joined connections count toward `maxConnectionsPerProject`, checked at
   * hello.
   */
  async connect(transport: SessionTransport): Promise<Session | undefined> {
    const now = this.#now();
    const session = new Session(transport, { nonce: await newChallenge() }, this.limits, now);
    if (this.#destroyed) {
      session.send({ type: "reject", eventId: null, reason: "too many connections" });
      session.close(CLOSE_CODES.tooManyConnections, "too many connections");
      return undefined;
    }
    this.#pruneUnjoined(now, this.limits.maxUnjoinedPerProject - 1);
    this.#sessions.add(session);
    transport.save?.(session.state);
    session.send({
      type: "challenge",
      nonce: session.state.nonce,
      manifestVersion: this.manifestVersion,
    });
    return session;
  }

  /**
   * Rebuilds a connection's session after the adapter woke from hibernation.
   * A connection that never sent a valid hello and is past the timeout is
   * closed instead, and undefined returned.
   */
  restore(transport: SessionTransport, state: SessionState, openedAt: number): Session | undefined {
    const now = this.#now();
    const session = new Session(transport, state, this.limits, now, openedAt);
    if (this.#destroyed || (!session.joined && now - openedAt >= this.limits.helloTimeoutMs)) {
      session.close(CLOSE_CODES.helloTimeout, "no hello");
      return undefined;
    }
    this.#sessions.add(session);
    this.#pruneUnjoined(now, this.limits.maxUnjoinedPerProject);
    return session;
  }

  /**
   * Closes unjoined connections past the hello timeout, then the oldest
   * unjoined ones until at most `keep` remain. A connection whose hello waits
   * in the queue keeps its place until the timeout, so newer connections can
   * never close a device that already answered its challenge.
   */
  #pruneUnjoined(now: number, keep: number): void {
    const unjoined = [...this.#sessions]
      .filter((session) => !session.joined)
      .sort((a, b) => a.openedAt - b.openedAt);
    let remaining = unjoined.length;
    for (const session of unjoined) {
      const expired = now - session.openedAt >= this.limits.helloTimeoutMs;
      if (expired || (remaining > keep && session.hellosQueued === 0)) {
        session.close(CLOSE_CODES.helloTimeout, "no hello");
        this.#sessions.delete(session);
        remaining -= 1;
      }
    }
  }

  #joinedCount(): number {
    let count = 0;
    for (const session of this.#sessions) {
      if (session.joined) {
        count += 1;
      }
    }
    return count;
  }

  disconnect(session: Session): void {
    this.#sessions.delete(session);
  }

  /**
   * Handles one message from a connection. Never throws. The rate limit,
   * the relay-wide budget, and the queue bounds are checked here, before the
   * message waits in the project's queue, so a flood is refused without
   * being held in memory.
   */
  message(session: Session, data: unknown): Promise<void> {
    if (!this.#sessions.has(session) || this.#destroyed) {
      return Promise.resolve();
    }
    const now = this.#now();
    if (!session.bucket.take(1, now)) {
      this.#reject(session, null, "rate limited");
      return Promise.resolve();
    }
    const budget = this.#options.budget?.takeMessage(now) ?? true;
    if (budget !== true) {
      this.#busy(session, null, budget);
      return Promise.resolve();
    }
    const length = typeof data === "string" ? data.length : 0;
    // Before its hello a connection may send a few messages, and connections
    // without a hello share a small part of the queue, so they can never fill
    // it for joined devices. Each connection holds at most its equal part of
    // that share, so the most connections without a hello a project keeps can
    // never take the share from another one.
    const unjoined = !session.joined;
    let manifest = false;
    let hello = false;
    if (unjoined) {
      // One connection may hold only its own part of the share, so it can
      // never take the whole share from the others: refused as its own fault.
      // Manifests don't count toward the message cap: a device putting back
      // a long chain on a relay that expired the project sends them all
      // before its hello.
      manifest = typeof data === "string" && data.startsWith(MANIFEST_MESSAGE_PREFIX);
      hello = typeof data === "string" && data.startsWith(HELLO_MESSAGE_PREFIX);
      if (
        (!manifest && session.unjoinedMessages >= UNJOINED_QUEUED_MESSAGES) ||
        session.queuedLength + length > UNJOINED_QUEUED_LENGTH / this.limits.maxUnjoinedPerProject
      ) {
        this.#reject(session, null, "not joined");
        return Promise.resolve();
      }
      // A full share is not this connection's fault the first time: a time
      // to try again. A connection that keeps sending into it gets strikes.
      if (this.#unjoinedQueuedLength + length > UNJOINED_QUEUED_LENGTH) {
        this.#busy(session, null, QUEUE_FULL_RETRY_MS);
        session.shareFullRefusals += 1;
        if (session.shareFullRefusals > 1) {
          this.#strike(session);
        }
        return Promise.resolve();
      }
      if (!manifest) {
        session.unjoinedMessages += 1;
      }
    }
    if (session.queued >= this.limits.maxQueuedPerSession) {
      this.#reject(session, null, "rate limited");
      return Promise.resolve();
    }
    if (this.#queuedLength + length > this.limits.maxQueuedLength) {
      // The project's queue is shared, so a full one is not this connection's fault.
      this.#busy(session, null, QUEUE_FULL_RETRY_MS);
      return Promise.resolve();
    }
    session.queued += 1;
    session.queuedLength += length;
    this.#queuedLength += length;
    if (unjoined) {
      this.#unjoinedQueuedLength += length;
    }
    if (hello) {
      session.hellosQueued += 1;
    }
    const run = this.#queue.then(() => this.#handle(session, data, unjoined && manifest));
    this.#queue = run.catch(() => undefined);
    return run
      .catch(() => {
        session.send({ type: "reject", eventId: null, reason: "relay error" });
      })
      .finally(() => {
        session.queued -= 1;
        session.queuedLength -= length;
        this.#queuedLength -= length;
        if (unjoined) {
          this.#unjoinedQueuedLength -= length;
        }
        if (hello) {
          session.hellosQueued -= 1;
        }
      });
  }

  /** Refuses for now: the relay-wide budget is spent. Not a strike. */
  #busy(session: Session, eventId: string | null, retryAfterMs: number): void {
    this.#options.onReject?.("relay busy");
    session.send({
      type: "reject",
      eventId,
      reason: "relay busy",
      retryAfterMs: Math.max(0, Math.ceil(retryAfterMs)),
    });
  }

  /** Closes the connections that never sent a valid `hello`. Adapters call it on a timer. */
  closeUnjoined(session: Session): void {
    if (!session.joined && this.#sessions.has(session)) {
      session.close(CLOSE_CODES.helloTimeout, "no hello");
      this.#sessions.delete(session);
    }
  }

  /**
   * Deletes closed invites' bundles now. Adapters call it from their expiry
   * timers, so an idle project does not keep an expired invite's bundle.
   */
  cleanup(): Promise<void> {
    const run = this.#queue.then(() => this.#deleteClosedBundles(this.#now()));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Deletes everything stored for the project and closes its connections. */
  async expire(): Promise<void> {
    const run = this.#queue.then(async () => {
      const held = this.#gate !== undefined;
      this.#destroyed = true;
      for (const session of this.#sessions) {
        session.close(CLOSE_CODES.expired, "project expired");
      }
      this.#sessions.clear();
      await this.#storage.destroy();
      if (held) {
        await this.#options.releaseProject?.();
      }
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  #reject(session: Session, eventId: string | null, reason: RejectReason, strike = true): void {
    this.#options.onReject?.(reason);
    session.send({ type: "reject", eventId, reason });
    if (strike) {
      this.#strike(session);
    }
  }

  /** Counts a refused message, and closes the connection after too many. */
  #strike(session: Session): void {
    session.strikes += 1;
    if (session.strikes >= this.limits.maxStrikes) {
      session.close(CLOSE_CODES.policy, "too many refused messages");
      this.#sessions.delete(session);
    }
  }

  /** `exempt` is set when the message skipped the cap on messages before hello as a manifest. */
  async #handle(session: Session, data: unknown, exempt: boolean): Promise<void> {
    if (!this.#sessions.has(session) || this.#destroyed) {
      return;
    }
    const now = this.#now();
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
    // The cap's test reads only the text's start, and JSON keeps the last of
    // two "type" keys: a message that passed as a manifest must parse as one.
    if (exempt && message.type !== "manifest") {
      this.#reject(session, null, "malformed");
      return;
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
        return this.#onIds(session, message.bucket, message.eventIds);
      case "want":
        return this.#onWant(session, message.eventIds, now);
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
      await this.#deleteClosedBundles(now);
      await this.#scheduleWake(now);
    }
  }

  /**
   * When the project next needs to wake: its idle expiry, or the expiry of
   * its next open invite, whichever is first, so a bundle is deleted when its
   * invite expires and an idle project costs no other wakes.
   */
  nextWakeAt(now: number): number {
    let at = (this.#lastTouch ?? now) + this.limits.idleExpiryMs;
    const gate = this.#gate;
    if (gate !== undefined) {
      const spent = new Set(gate.spentInvites.map((entry) => entry.key));
      for (const invite of gate.manifest.invites) {
        if (!spent.has(invite.key) && invite.expiresAt > now) {
          at = Math.min(at, invite.expiresAt);
        }
      }
    }
    return Math.max(at, now + 1);
  }

  async #scheduleWake(now: number): Promise<void> {
    await this.#storage.scheduleWake?.(this.nextWakeAt(now));
  }

  /**
   * Deletes the bundles of invites that are spent or have expired, so an
   * invite that simply runs out does not keep its bundle until the next
   * manifest. Runs with each activity time, at most once an hour.
   */
  async #deleteClosedBundles(now: number): Promise<void> {
    const gate = this.#gate;
    if (gate === undefined) {
      return;
    }
    for (const invite of gate.closedInvites(now)) {
      if ((await this.#storage.getBundle(invite.bundle)) !== undefined) {
        await this.#storage.deleteBundle(invite.bundle);
      }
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
      let created: RelayGate;
      try {
        created = await RelayGate.create(this.project, manifest);
      } catch {
        this.#reject(session, null, "manifest refused");
        return;
      }
      // The project cap is checked only for a first manifest that verified,
      // and counted only once it is stored, so refused ones never use a slot.
      if (this.#gate !== undefined) {
        this.#reject(session, null, "manifest refused");
        return;
      }
      const reserve = this.#options.reserveProject;
      if (reserve !== undefined && !(await reserve())) {
        this.#reject(session, null, "relay project limit reached");
        return;
      }
      if (this.#gate !== undefined) {
        await this.#options.releaseProject?.();
        this.#reject(session, null, "manifest refused");
        return;
      }
      try {
        await this.#storage.appendManifest(1, created.manifest);
      } catch (error) {
        await this.#options.releaseProject?.();
        throw error;
      }
      this.#gate = created;
      this.#chain.push(created.manifest);
      await this.#learnMembers(created.manifest);
      this.#usage += JSON.stringify(created.manifest).length;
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
    const length = JSON.stringify(manifest).length;
    if (this.#usage + length > this.limits.maxProjectBytes) {
      this.#reject(session, null, "project storage full");
      return;
    }
    // Durable first: a manifest the relay acts on is never lost by a restart.
    await this.#storage.appendManifest(manifest.version, manifest);
    this.#usage += length;
    await gate.update(manifest);
    this.#chain.push(manifest);
    await this.#learnMembers(manifest);
    await this.#afterManifest(now, manifest);
    await this.#scheduleWake(now);
    for (const other of this.#sessions) {
      if (other !== session && other.joined) {
        other.send({ type: "manifest", signed: { ...manifest } });
      }
    }
  }

  /** Closes connections whose key left the manifest, and deletes closed invites' bundles. */
  async #afterManifest(now: number, manifest: RelayManifest): Promise<void> {
    const gate = this.#gate;
    if (gate === undefined) {
      return;
    }
    for (const session of [...this.#sessions]) {
      if (session.joined && !this.#mayStay(session, now)) {
        // The manifest first, so the device can verify why it is closed
        // rather than trust a bare close code from the relay.
        session.send({ type: "manifest", signed: { ...manifest } });
        // An invite session closes because its invite closed, usually because
        // an admin let the new device in: not a removal.
        if (session.state.via === "invite") {
          session.close(CLOSE_CODES.inviteClosed, "invite closed");
        } else {
          session.close(CLOSE_CODES.removed, "removed from the manifest");
        }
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
      // A device that proved its key, which an earlier manifest listed and
      // the current one does not, was removed while it was away. Send it the
      // manifests it lacks, which hold public keys only, so it can verify
      // that for itself.
      const removed =
        verified &&
        !this.#gate.manifest.devices.includes(hello.device) &&
        this.#chain.some((manifest) => manifest.devices.includes(hello.device));
      if (removed) {
        // Up to the manifest that dropped it, and none after: a removed key
        // learns why it was refused, and nothing about the project since.
        for (const manifest of this.#chainUntilDropped(hello.device, hello.manifestVersion)) {
          session.send({ type: "manifest", signed: { ...manifest } });
        }
      }
      this.#reject(session, null, "hello refused");
      if (removed) {
        session.close(CLOSE_CODES.removed, "removed from the manifest");
        this.#sessions.delete(session);
      }
      return;
    }
    if (this.#joinedCount() >= this.limits.maxConnectionsPerProject) {
      this.#reject(session, null, "too many connections", false);
      session.close(CLOSE_CODES.tooManyConnections, "too many connections");
      this.#sessions.delete(session);
      return;
    }
    session.state = { nonce: session.state.nonce, device: hello.device, via };
    session.transport.save?.(session.state);
    try {
      void Promise.resolve(this.#options.onJoin?.(session)).catch(() => undefined);
    } catch {
      // An adapter's hook must not break a join.
    }
    await this.#touch(now);
    for (const manifest of this.#chainAfter(hello.manifestVersion)) {
      session.send({ type: "manifest", signed: { ...manifest } });
    }
    const mine = await this.#index.hashes();
    const buckets = differingBuckets(mine, hello.buckets);
    // The catch-up this need starts costs the device up to one ids and one
    // want per bucket. Grant that once, so a large project never trips the
    // rate limit while a device catches up.
    session.bucket.credit(2 * buckets.length);
    // And the envelopes it may ask for: every one in those buckets, once.
    session.served.credit(buckets.reduce((sum, bucket) => sum + this.#index.ids(bucket).length, 0));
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

  /**
   * Whether `device` may write as `author`, from what the relay can see:
   * - the author is the member ID of a device some verified manifest listed;
   * - a device may always write as its own member ID;
   * - a device that wrote as its own ID, a member's first device, writes
   *   only as that member;
   * - another device, such as a member's second device, may write as a real
   *   member (one whose own device wrote as itself), and then only as the
   *   author of its first accepted envelope.
   * The relay cannot read DeviceAdded, so a device's very first envelope is
   * trusted; every peer's intake checks it against the membership log.
   */
  async #mayWriteAs(device: string, author: string): Promise<boolean> {
    if (!this.#members.has(author)) {
      return false;
    }
    const bound = this.#deviceAuthors.get(device);
    if (bound !== undefined) {
      return bound === author;
    }
    const own = await memberIdOfDevice(device);
    if (own === author) {
      return true;
    }
    // Writing as someone else, such as a second device for its member: only
    // as a real member, and never from a device that wrote as itself.
    return this.#realMembers.has(author) && !this.#realMembers.has(own);
  }

  /** Adds the member IDs of a verified manifest's devices to the authors devices may write as. */
  async #learnMembers(manifest: RelayManifest): Promise<void> {
    for (const device of manifest.devices) {
      this.#members.add(await memberIdOfDevice(device));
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

  /** The manifests after `version`, up to the first one that no longer listed `device`. */
  #chainUntilDropped(device: string, version: number): RelayManifest[] {
    let lastListed = -1;
    this.#chain.forEach((manifest, index) => {
      if (manifest.devices.includes(device)) {
        lastListed = index;
      }
    });
    return this.#chain.slice(Math.max(0, version), lastListed + 2);
  }

  /** The manifests after `version`, from the chain kept in memory: no storage read. */
  #chainAfter(version: number): RelayManifest[] {
    return this.#chain.slice(Math.max(0, version));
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
    const budget = this.#options.budget?.takeEnvelopes(put.envelopes.length, now) ?? true;
    if (budget !== true) {
      for (const envelope of put.envelopes) {
        this.#busy(session, idOf(envelope), budget);
      }
      return;
    }
    if (!this.#projectBucket.take(put.envelopes.length, now)) {
      // The project's rate is shared by all its devices, so hitting it is not
      // this connection's fault: no strike, and a time to try again.
      const wait = this.#projectBucket.waitFor(put.envelopes.length);
      for (const envelope of put.envelopes) {
        this.#busy(session, idOf(envelope), wait);
      }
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
      const result = await this.#acceptEnvelope(session, value, records, now);
      if (typeof result === "string") {
        this.#reject(session, idOf(value), result);
        continue;
      }
      const { envelope, keyRecord, stored } = result;
      accepted.push(envelope.eventId);
      if (stored) {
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
   * already stored, a valid key record with it, the project's storage limit,
   * and `RelayGate.check`: a valid signature by a device or open invite key
   * in the current manifest. The envelope and its key record are stored
   * together or not at all, so the relay never acknowledges an event that
   * no one could decrypt. Returns the reason on refusal. `stored` is true
   * when this call stored something new, which is then forwarded.
   */
  async #acceptEnvelope(
    session: Session,
    value: unknown,
    records: ReadonlyMap<string, readonly unknown[]>,
    now: number,
  ): Promise<{ envelope: Envelope; keyRecord?: KeyRecord; stored: boolean } | RejectReason> {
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
    const candidates = records.get(envelope.eventId) ?? [];
    const hash = await envelopeHash(envelope);
    const existing = await this.#storage.getEnvelope(envelope.eventId);
    if (existing !== undefined) {
      if (existing.hash !== hash) {
        return "event already stored";
      }
      // The same envelope again, such as after a lost ack, is acknowledged.
      // A key record the relay lacks for it is stored now.
      const missing =
        !(await this.#storage.isRetracted(envelope.eventId)) &&
        (await this.#storage.getKeyRecord(hash)) === undefined;
      const selected = missing ? await this.#selectKeyRecord(envelope, candidates) : undefined;
      const record =
        selected !== undefined &&
        (await (this.#gate as RelayGate).checkKeyRecord(selected.record, existing.envelope))
          ? selected
          : undefined;
      if (record === undefined || this.#usage + record.length > this.limits.maxProjectBytes) {
        return { envelope: existing.envelope, stored: false };
      }
      await this.#storage.putKeyRecord(hash, record.record, record.length);
      this.#usage += record.length;
      return { envelope: existing.envelope, keyRecord: record.record, stored: true };
    }
    // Name the signer's problem before the key record's: neither check spends an invite.
    const gate = this.#gate as RelayGate;
    const listed =
      gate.manifest.devices.includes(envelope.device) ||
      gate.manifest.invites.some((entry) => entry.key === envelope.device);
    if (!listed) {
      return "signer is not in the manifest";
    }
    if (!(await verifyEnvelopeSignature(envelope))) {
      return "signature does not verify";
    }
    const retracted = await this.#storage.isRetracted(envelope.eventId);
    const record = retracted ? undefined : await this.#selectKeyRecord(envelope, candidates);
    if (!retracted && record === undefined) {
      return "key record refused";
    }
    if (this.#usage + length + (record?.length ?? 0) > this.limits.maxProjectBytes) {
      return "project storage full";
    }
    // The number of authors is capped before anything is spent, so made-up
    // authors can never push the relay's bucket list past what clients accept.
    if (
      !this.#authors.has(envelope.author) &&
      this.#authors.size >= this.limits.maxAuthorsPerProject
    ) {
      return "project storage full";
    }
    // An invite-signed envelope is its new member's own MemberAdded, so its
    // author is new: never the member ID of a device a manifest listed. That
    // keeps an invite holder from taking a listed device's ID. Checked before
    // the gate, so no invite is spent.
    if (!gate.manifest.devices.includes(envelope.device) && this.#members.has(envelope.author)) {
      return "invite key may not do this";
    }
    // A device signing for an author it may not write as is refused before
    // the gate: neither check spends an invite.
    if (
      gate.manifest.devices.includes(envelope.device) &&
      !(await this.#mayWriteAs(envelope.device, envelope.author))
    ) {
      return "signer is not in the manifest";
    }
    const result = await gate.check(envelope, now);
    if (!result.accepted) {
      return result.reason;
    }
    // Read again after the awaits: a device envelope's author must be a member
    // a manifest vouches for. An invite-signed envelope is the new member's
    // own MemberAdded, so its author is new.
    if (result.via === "device" && !(await this.#mayWriteAs(envelope.device, envelope.author))) {
      return "signer is not in the manifest";
    }
    if (record !== undefined && !(await gate.checkKeyRecord(record.record, envelope))) {
      return "key record refused";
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
    // The key record first, the envelope last: a write torn between them
    // leaves a key record no envelope points to, which nothing serves and the
    // envelope's next upload replaces. The other order would leave an
    // envelope without its key record, which peers read as retracted.
    const keep = record !== undefined && !(await this.#storage.isRetracted(envelope.eventId));
    if (keep) {
      await this.#storage.putKeyRecord(hash, record.record, record.length);
    }
    await this.#storage.putEnvelope({ envelope, hash }, length);
    this.#usage += length + (keep ? record.length : 0);
    this.#index.add(envelope.author, envelope.eventId);
    this.#authors.add(envelope.author);
    if (result.via === "device" && envelope.author === (await memberIdOfDevice(envelope.device))) {
      this.#realMembers.add(envelope.author);
    }
    if (result.via === "device" && !this.#deviceAuthors.has(envelope.device)) {
      this.#deviceAuthors.set(envelope.device, envelope.author);
      await this.#storage.bindDevice?.(envelope.device, envelope.author);
    }
    return record === undefined
      ? { envelope, stored: true }
      : { envelope, keyRecord: record.record, stored: true };
  }

  /**
   * The first valid key record for an envelope: signed by the envelope's
   * device, a device or invite key in the manifest, and matching its event,
   * epoch, and key ID. Checks only; stores nothing.
   */
  async #selectKeyRecord(
    envelope: Envelope,
    candidates: readonly unknown[],
  ): Promise<{ record: KeyRecord; length: number } | undefined> {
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
      // The gate's own check needs the accepted envelope and, for an invite,
      // the spend; `#acceptEnvelope` runs it again once the envelope passed.
      if (await verifyKeyRecord(record, this.project)) {
        return { record, length };
      }
    }
    return undefined;
  }

  /** Asks for the IDs of a bucket the relay lacks. Checks memory only, never storage. */
  async #onIds(session: Session, bucket: string, eventIds: readonly string[]): Promise<void> {
    const missing: string[] = [];
    for (const id of eventIds) {
      if (bucketOf(authorOfBucket(bucket), id) === bucket && !this.#index.hasIn(bucket, id)) {
        missing.push(id);
      }
    }
    if (missing.length > 0) {
      session.send({ type: "want", eventIds: missing });
    }
  }

  /**
   * Sends the envelopes asked for. Each costs one of the connection's
   * served tokens, so one `want` of 5,000 IDs cannot make the relay read and
   * send a whole project again and again. Past the limit the rest is
   * refused, and the device asks again on its next connection.
   */
  async #onWant(session: Session, eventIds: readonly string[], now: number): Promise<void> {
    const known = eventIds.filter((id) => this.#index.hasId(id));
    if (known.length > 0 && !session.served.take(known.length, now)) {
      this.#reject(session, null, "rate limited");
      return;
    }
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
    for (const id of known) {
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

  /**
   * Deletes key records, for envelopes this relay stores that the session's
   * own device signed. Other IDs are skipped, so a retract can never grow
   * storage or delete another device's records. A retraction by the project
   * creator of someone else's event reaches the relay when the author's
   * device applies the `Retracted` event and sends its own retract.
   */
  async #onRetract(session: Session, eventIds: readonly string[]): Promise<void> {
    if (session.state.via !== "device") {
      this.#reject(session, null, "invite key may not do this");
      return;
    }
    const done: string[] = [];
    for (const id of eventIds) {
      const stored = await this.#storage.getEnvelope(id);
      if (stored !== undefined && stored.envelope.device === session.state.device) {
        await this.#storage.retract(id);
        done.push(id);
      }
    }
    session.send({ type: "retracted", eventIds: done });
  }
}

/** The event ID an untrusted envelope or key record claims, if it looks like one. */
function idOf(value: Record<string, unknown>): string | null {
  const id = value.eventId;
  return typeof id === "string" && EVENT_ID_PATTERN.test(id) ? id : null;
}

/** How long a device waits when the project's queue is full, in ms. */
const QUEUE_FULL_RETRY_MS = 1_000;
/** Messages other than manifests one connection may send before its hello is handled. */
const UNJOINED_QUEUED_MESSAGES = 8;
/**
 * Text all connections without a hello may have waiting together, in UTF-16
 * code units. Each holds at most this divided by `maxUnjoinedPerProject`.
 */
export const UNJOINED_QUEUED_LENGTH = 2 * 1024 * 1024;
/** How a hello message starts, as `encodeMessage` writes it. */
const HELLO_MESSAGE_PREFIX = '{"type":"hello"';
/** How a manifest message starts, as `encodeMessage` writes it. */
const MANIFEST_MESSAGE_PREFIX = '{"type":"manifest"';

/** The author part of a bucket name, `<author>.<hex digit>`. */
function authorOfBucket(bucket: string): string {
  return bucket.slice(0, bucket.lastIndexOf("."));
}
