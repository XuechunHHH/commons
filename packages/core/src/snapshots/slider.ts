// The time slider's data: the project as of an hour, and what changed
// between two snapshots. Both take only VerifiedSnapshot values, which come
// from `verifyChain` or `writeSnapshot`.

import { type OpenEnvelopeInput, openEnvelope, parseDecryptedJson } from "../crypto/index.js";
import { type Event, type EventKind, eventId, readEvent, type UnknownEvent } from "../events.js";
import { Projector } from "../projector.js";
import type { SnapshotStorage } from "../storage/storage.js";
import type { GraphStore } from "../store.js";
import { SnapshotIntegrityError } from "./errors.js";
import { applyInBatches } from "./export.js";
import { hourOf, loadEventIds, type ProjectKeyFor, type VerifiedSnapshot } from "./manifest.js";
import { isTombstoned, readSealed } from "./records.js";
import { effectiveRetractionTargets } from "./retractions.js";

/**
 * Returns the event with ID `id`, or undefined if its key record is gone,
 * which is what retraction does. It must throw if the event is there but
 * does not open or check out. `sealedEventLoader` builds one on LLD-05's
 * envelopes; the app may read a local copy first.
 */
export type EventLoader = (id: string) => Promise<unknown>;

/**
 * Whether an event was retracted, from the live project: an old snapshot
 * can be older than the `Retracted` event that removed its key record.
 */
export type RetractedCheck = (id: string) => boolean | Promise<boolean>;

/** The group, in a diff, of retracted events, which can no longer be read. */
export const RETRACTED = "retracted";

/**
 * Event IDs grouped by event kind, each list sorted. An event of a kind this
 * code does not know is grouped under its own kind.
 */
export type EventsByKind = Partial<Record<EventKind | typeof RETRACTED | string, string[]>>;

/**
 * For each device's chain (oldest first, from `verifyChain`), its newest
 * snapshot in the hour containing `ms` or before it. A device with nothing
 * that early is left out. Together they are the project as of that hour.
 */
export function snapshotsAt(
  chains: readonly (readonly VerifiedSnapshot[])[],
  ms: number,
): VerifiedSnapshot[] {
  const hour = hourOf(ms);
  const found: VerifiedSnapshot[] = [];
  for (const chain of chains) {
    let latest: VerifiedSnapshot | undefined;
    for (const snapshot of chain) {
      if (snapshot.at <= hour && (latest === undefined || snapshot.at > latest.at)) {
        latest = snapshot;
      }
    }
    if (latest !== undefined) {
      found.push(latest);
    }
  }
  return found;
}

/** What `sealedEventLoader` needs. */
export type SealedEventLoaderOptions = {
  storage: SnapshotStorage;
  project: string;
  projectKeyFor: ProjectKeyFor;
  /**
   * As LLD-05's `openEnvelope` takes it: whether `device` may sign for
   * `author` in `epoch`. `DeviceRegistry.authorize` implements it.
   */
  isAuthorDevice: OpenEnvelopeInput["isAuthorDevice"];
};

// Decrypted bytes are parsed with crypto's depth limit, so a deeply nested
// event body is refused before the event schema walks it.
const parseEventBytes = (bytes: Uint8Array) => readEvent(parseDecryptedJson(bytes, "event")).event;

// An invite key may sign only the MemberAdded that adds its own member and
// names that invite key, as the intake requires (LLD-04), so a store
// restored from a snapshot counts the same invite spends.
function isOwnMemberAdded(
  bytes: Uint8Array,
  signer: { readonly author: string; readonly device: string },
): boolean {
  try {
    const event = parseEventBytes(bytes);
    const { member, invite } = event.body as { member?: unknown; invite?: unknown };
    return event.kind === "MemberAdded" && member === signer.author && invite === signer.device;
  } catch {
    return false;
  }
}

// Whether opened event bytes are a MemberAdded that names an invite, which
// only that invite's own signature may do.
function namesInvite(bytes: Uint8Array): boolean {
  try {
    const event = parseEventBytes(bytes);
    return event.kind === "MemberAdded" && event.body.invite !== undefined;
  } catch {
    return false;
  }
}

/**
 * An EventLoader that opens each event's envelope from `storage` with
 * LLD-05's `openEnvelope`. It returns undefined when the key record is gone,
 * and throws SnapshotIntegrityError when the envelope is missing or does not
 * open.
 */
export function sealedEventLoader(options: SealedEventLoaderOptions): EventLoader {
  const { storage, project, projectKeyFor, isAuthorDevice } = options;
  return async (id) => {
    const stored = await readSealed(storage, id);
    if (stored === undefined) {
      throw new SnapshotIntegrityError(`the envelope of ${id} is missing`);
    }
    if (stored.keyRecord === undefined) {
      return undefined;
    }
    let opened: Awaited<ReturnType<typeof openEnvelope>>;
    try {
      opened = await openEnvelope({
        envelope: stored.envelope,
        keyRecord: stored.keyRecord,
        project,
        projectKeyFor,
        isAuthorDevice,
        isMemberAdded: isOwnMemberAdded,
        eventIdOf: (bytes) => eventId(parseEventBytes(bytes)),
        // A tombstoned event never opens, even if a key record came back.
        isRetracted: (eventId) => isTombstoned(storage, eventId),
      });
    } catch (error) {
      throw new SnapshotIntegrityError(
        `the envelope of ${id} does not open: ${error instanceof Error ? error.message : "error"}`,
      );
    }
    if (opened.via !== "invite" && namesInvite(opened.eventBytes)) {
      throw new SnapshotIntegrityError(`event ${id} names an invite that did not sign it`);
    }
    return parseDecryptedJson(opened.eventBytes, "event");
  };
}

// An event of a newer version or an unknown kind is returned unchanged; the
// Projector stores it without projecting it.
async function loadChecked(
  id: string,
  loadEvent: EventLoader,
): Promise<Event | UnknownEvent | undefined> {
  const input = await loadEvent(id);
  if (input === undefined) {
    return undefined;
  }
  const { event } = readEvent(input);
  if ((await eventId(event)) !== id) {
    throw new SnapshotIntegrityError(`the event loaded for ${id} has another ID`);
  }
  return event;
}

// Throws unless every unreadable ID was retracted: by a Retracted event in
// `loaded` that takes effect (its author wrote the target or created the
// project), or in the live project. A key record that is gone for any other
// reason means someone deleted it, which is tampering, not history.
async function checkUnreadable(
  unreadable: readonly string[],
  loaded: Iterable<Event | UnknownEvent>,
  context: { storage: SnapshotStorage; isRetracted: RetractedCheck; creator: string },
): Promise<void> {
  const { storage, isRetracted, creator } = context;
  if (unreadable.length === 0) {
    return;
  }
  const targets = await effectiveRetractionTargets(
    loaded,
    async (id) => (await readSealed(storage, id))?.envelope.author,
    creator,
  );
  for (const id of unreadable) {
    if (!targets.has(id) && !(await isRetracted(id))) {
      throw new SnapshotIntegrityError(
        `event ${id} cannot be read and was not retracted: its key record was removed`,
      );
    }
  }
}

async function unionIds(
  source: { storage: SnapshotStorage; projectKeyFor: ProjectKeyFor },
  snapshots: readonly VerifiedSnapshot[],
): Promise<{ project: string; ids: string[] }> {
  const [first] = snapshots;
  if (first === undefined) {
    throw new RangeError("no snapshot to open");
  }
  const ids = new Set<string>();
  for (const snapshot of snapshots) {
    if (snapshot.manifest.project !== first.manifest.project) {
      throw new SnapshotIntegrityError("the snapshots belong to different projects");
    }
    const listed = await loadEventIds(
      { ...source, project: first.manifest.project },
      snapshot.manifest.root,
      snapshot.count,
    );
    for (const id of listed) {
      ids.add(id);
    }
  }
  return { project: first.manifest.project, ids: [...ids].sort() };
}

const asList = (value: VerifiedSnapshot | readonly VerifiedSnapshot[]) =>
  Array.isArray(value) ? (value as readonly VerifiedSnapshot[]) : [value as VerifiedSnapshot];

/** What `openSnapshot` needs. */
export type OpenSnapshotOptions = {
  storage: SnapshotStorage;
  /** One snapshot, or one per device, such as `snapshotsAt` returns. */
  snapshots: VerifiedSnapshot | readonly VerifiedSnapshot[];
  /** The project keys, to open the snapshots' sealed ID lists. */
  projectKeyFor: ProjectKeyFor;
  loadEvent: EventLoader;
  isRetracted: RetractedCheck;
  /** A fresh, empty graph store, such as an in-memory Relate database. */
  store: GraphStore;
  /**
   * The member who created the project, as `Projector.open` needs it: the
   * creator recorded in the live project's `Project` node.
   */
  creator: string;
};

/** A project as of one point on the time slider. */
export type OpenedSnapshot = {
  /** A Projector holding the graph built from just the snapshots' events. */
  projector: Projector;
  /** The IDs of events applied. */
  applied: string[];
  /** The IDs of retracted events, which can no longer be read, sorted. */
  retracted: string[];
};

/**
 * Builds the project as it was: reads the event IDs of every snapshot given,
 * loads those events, checks each one hashes to its ID, and applies them to
 * a new Projector on `store`, in clock order and in batches (see
 * `applyInBatches`). Throws SnapshotIntegrityError if an event cannot be
 * read and was not retracted.
 */
export async function openSnapshot(options: OpenSnapshotOptions): Promise<OpenedSnapshot> {
  const { storage, loadEvent, isRetracted, store, creator } = options;
  const { project, ids } = await unionIds(options, asList(options.snapshots));
  const events: (Event | UnknownEvent)[] = [];
  const unreadable: string[] = [];
  for (const id of ids) {
    const event = await loadChecked(id, loadEvent);
    if (event === undefined) {
      unreadable.push(id);
    } else {
      events.push(event);
    }
  }
  await checkUnreadable(unreadable, events, { storage, isRetracted, creator });
  const projector = await Projector.open(store, { project, creator });
  const { outcomes } = await applyInBatches(projector, events);
  const applied = outcomes.flatMap((outcome) => (outcome.status === "applied" ? [outcome.id] : []));
  return { projector, applied, retracted: unreadable };
}

/** What changed between two snapshots. */
export type SnapshotDiff = {
  /** Events in `to` but not in `from`. */
  added: EventsByKind;
  /**
   * Events in `from` but not in `to`. Empty when `to` is later on one
   * device's chain; not empty when the two come from devices that knew
   * different events.
   */
  removed: EventsByKind;
};

/** What `diffSnapshots` needs. */
export type DiffSnapshotsOptions = {
  storage: SnapshotStorage;
  from: VerifiedSnapshot | readonly VerifiedSnapshot[];
  to: VerifiedSnapshot | readonly VerifiedSnapshot[];
  /** The project keys, to open the snapshots' sealed ID lists. */
  projectKeyFor: ProjectKeyFor;
  loadEvent: EventLoader;
  isRetracted: RetractedCheck;
  /** The member who created the project, whose retractions always take effect. */
  creator: string;
};

async function groupByKind(
  ids: readonly string[],
  loadEvent: EventLoader,
  context: { storage: SnapshotStorage; isRetracted: RetractedCheck; creator: string },
): Promise<EventsByKind> {
  const groups: EventsByKind = {};
  const loaded: (Event | UnknownEvent)[] = [];
  const unreadable: string[] = [];
  for (const id of ids) {
    const event = await loadChecked(id, loadEvent);
    if (event === undefined) {
      unreadable.push(id);
    } else {
      loaded.push(event);
    }
    const kind = event?.kind ?? RETRACTED;
    const group = groups[kind] ?? [];
    group.push(id);
    groups[kind] = group;
  }
  await checkUnreadable(unreadable, loaded, context);
  return groups;
}

/**
 * The events added and removed between two points, grouped by kind for
 * display. Only the events in the difference are loaded. Throws
 * SnapshotIntegrityError if one cannot be read and was not retracted.
 */
export async function diffSnapshots(options: DiffSnapshotsOptions): Promise<SnapshotDiff> {
  const { storage, loadEvent, isRetracted, creator } = options;
  const context = { storage, isRetracted, creator };
  const before = await unionIds(options, asList(options.from));
  const after = await unionIds(options, asList(options.to));
  if (before.project !== after.project) {
    throw new SnapshotIntegrityError("the two snapshots belong to different projects");
  }
  const beforeSet = new Set(before.ids);
  const afterSet = new Set(after.ids);
  return {
    added: await groupByKind(
      after.ids.filter((id) => !beforeSet.has(id)),
      loadEvent,
      context,
    ),
    removed: await groupByKind(
      before.ids.filter((id) => !afterSet.has(id)),
      loadEvent,
      context,
    ),
  };
}
