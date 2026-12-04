// Export and import of a portable `.commons` event-log file. Relate's
// browser build cannot open a `.rl` file, so this is the export the web app
// offers. The file holds a project's sealed events (LLD-05 envelopes and key
// records), never plaintext, and rebuilds the graph wherever it is imported.
//
// The format is JSON Lines in UTF-8. The first line is a header:
//   {"format":"commons-event-log","project":"<id>","v":1}
// Each later line is one event, sorted by event ID:
//   {"envelope":{...},"keyRecord":{...}}
// A retracted event has no "keyRecord": its envelope stays, unreadable.

import { canonicalJson } from "../canonical.js";
import {
  type Envelope,
  type KeyRecord,
  parseEnvelope,
  parseKeyRecord,
  verifyEnvelopeSignature,
} from "../crypto/index.js";
import { type Event, readEvent, type UnknownEvent } from "../events.js";
import type { ApplyResult, Projector } from "../projector.js";
import { memoryStorage } from "../storage/memory.js";
import { envelopeKey, type SnapshotStorage } from "../storage/storage.js";
import { SnapshotIntegrityError } from "./errors.js";
import { applyInBatches } from "./export.js";
import type { ProjectKeyFor } from "./manifest.js";
import {
  encodeRecord,
  isTombstoned,
  readSealed,
  retractKeyRecord,
  type StoredSealed,
  storeEnvelope,
  storeSealed,
} from "./records.js";
import { effectiveRetractionTargets } from "./retractions.js";
import { type SealedEventLoaderOptions, sealedEventLoader } from "./slider.js";

/** The `format` value in the header line. */
export const EVENT_LOG_FORMAT = "commons-event-log";

/**
 * The format version this code writes. It reads this version only. Version 2
 * holds LLD-05 version 2 key records, whose event keys are wrapped with the
 * project key's `eventKeyWrap` subkey; version 1 files hold key records this
 * code no longer opens.
 */
export const EVENT_LOG_VERSION = 2;

/** The file name extension of an event-log file. */
export const EVENT_LOG_EXTENSION = ".commons";

/** The largest event-log file `readEventLog` accepts: 256 MiB. */
export const MAX_EVENT_LOG_BYTES = 256 * 1024 * 1024;

/** Thrown when bytes are not an event-log file this code can read. */
export class EventLogFormatError extends Error {
  override readonly name: string = "EventLogFormatError";
}

/** Thrown when an event-log file was written by a newer version of Commons. */
export class EventLogVersionError extends EventLogFormatError {
  override readonly name = "EventLogVersionError";
}

/** An event-log file, read and checked. */
export type EventLog = {
  project: string;
  /** One entry per event, sorted by event ID. */
  entries: StoredSealed[];
};

const UTF8 = new TextEncoder();
const NEWLINE = "\n";

/**
 * Builds the event-log file of every event in `storage`: each envelope, and
 * its key record unless it was retracted. Throws SnapshotIntegrityError if a
 * stored record is not valid or belongs to another project.
 */
export async function exportEventLog(
  storage: SnapshotStorage,
  project: string,
): Promise<Uint8Array> {
  const lines = [canonicalJson({ format: EVENT_LOG_FORMAT, project, v: EVENT_LOG_VERSION })];
  const prefix = "envelopes/";
  for (const key of await storage.list(prefix)) {
    const stored = await readSealed(storage, key.slice(prefix.length));
    if (stored === undefined) {
      continue;
    }
    if (stored.envelope.project !== project) {
      throw new SnapshotIntegrityError(
        `the envelope of ${stored.envelope.eventId} is for another project`,
      );
    }
    lines.push(
      canonicalJson(
        stored.keyRecord === undefined
          ? { envelope: stored.envelope }
          : { envelope: stored.envelope, keyRecord: stored.keyRecord },
      ),
    );
  }
  return UTF8.encode(lines.join(NEWLINE) + NEWLINE);
}

function parseLine(line: string, number: number): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new EventLogFormatError(`line ${number} is not JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new EventLogFormatError(`line ${number} is not a JSON object`);
  }
  return value as Record<string, unknown>;
}

function readHeader(line: string | undefined): { project: string } {
  if (line === undefined) {
    throw new EventLogFormatError("the file is empty");
  }
  const header = parseLine(line, 1);
  if (header.format !== EVENT_LOG_FORMAT) {
    throw new EventLogFormatError("not a Commons event-log file");
  }
  if (typeof header.v !== "number" || !Number.isSafeInteger(header.v) || header.v < 1) {
    throw new EventLogFormatError("the header has no valid version");
  }
  if (header.v > EVENT_LOG_VERSION) {
    throw new EventLogVersionError(
      `the file is version ${header.v}, made by a newer Commons; this one reads version ${EVENT_LOG_VERSION}`,
    );
  }
  if (header.v < EVENT_LOG_VERSION) {
    throw new EventLogVersionError(
      `the file is version ${header.v}, made by an older Commons whose key records this one no longer opens; this one reads version ${EVENT_LOG_VERSION}`,
    );
  }
  if (typeof header.project !== "string" || header.project.length === 0) {
    throw new EventLogFormatError("the header has no project");
  }
  const known = new Set(["format", "project", "v"]);
  if (Object.keys(header).some((key) => !known.has(key))) {
    throw new EventLogFormatError("the header has an unknown field");
  }
  return { project: header.project };
}

/**
 * Reads and checks an event-log file: its size, the header, and the shape of
 * every envelope and key record. Every record must belong to the header's
 * project, each key record to its line's envelope, and no event may appear
 * twice. Signatures and decryption are checked on import.
 */
export async function readEventLog(bytes: Uint8Array): Promise<EventLog> {
  if (bytes.length > MAX_EVENT_LOG_BYTES) {
    throw new EventLogFormatError(`the file is larger than ${MAX_EVENT_LOG_BYTES} bytes`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new EventLogFormatError("the file is not UTF-8 text");
  }
  if (!text.endsWith(NEWLINE)) {
    throw new EventLogFormatError("the file does not end with a newline, so it may be cut off");
  }
  const lines = text.slice(0, -NEWLINE.length).split(NEWLINE);
  const { project } = readHeader(lines[0]);
  const entries: StoredSealed[] = [];
  const seen = new Set<string>();
  for (const [index, line] of lines.slice(1).entries()) {
    const number = index + 2;
    const record = parseLine(line, number);
    if (Object.keys(record).some((key) => key !== "envelope" && key !== "keyRecord")) {
      throw new EventLogFormatError(`line ${number} has an unknown field`);
    }
    let envelope: Envelope;
    let keyRecord: KeyRecord | undefined;
    try {
      envelope = await parseEnvelope(record.envelope);
      keyRecord =
        record.keyRecord === undefined ? undefined : await parseKeyRecord(record.keyRecord);
    } catch (error) {
      throw new EventLogFormatError(
        `line ${number}: ${error instanceof Error ? error.message : "not a valid record"}`,
      );
    }
    if (envelope.project !== project) {
      throw new EventLogFormatError(`line ${number} is for another project`);
    }
    if (keyRecord !== undefined && keyRecord.eventId !== envelope.eventId) {
      throw new EventLogFormatError(`line ${number} has the key record of another event`);
    }
    if (seen.has(envelope.eventId)) {
      throw new EventLogFormatError(`line ${number} repeats event ${envelope.eventId}`);
    }
    seen.add(envelope.eventId);
    entries.push({ envelope, keyRecord });
  }
  return { project, entries };
}

/**
 * Writes an event log's envelopes and key records into `storage`, each once,
 * after checking their signatures (see `storeSealed`). A key record of an
 * event that has a tombstone in `storage` is not stored.
 */
export async function storeEventLog(storage: SnapshotStorage, log: EventLog): Promise<void> {
  for (const { envelope, keyRecord } of log.entries) {
    if (keyRecord !== undefined) {
      await storeSealed(storage, { envelope, keyRecord });
    } else if (await verifyEnvelopeSignature(envelope)) {
      await storeEnvelope(storage, envelope.eventId, encodeRecord(envelope));
    } else {
      throw new SnapshotIntegrityError(`the envelope of ${envelope.eventId} is not validly signed`);
    }
  }
}

/** What `importEventLog` needs. */
export type ImportEventLogOptions = {
  bytes: Uint8Array;
  /** The project the caller expects. A file of another project is refused. */
  project: string;
  /** The member who created the project, whose retractions always take effect. */
  creator: string;
  projectKeyFor: ProjectKeyFor;
  /** As LLD-05's `openEnvelope` takes it (see SealedEventLoaderOptions). */
  isAuthorDevice: SealedEventLoaderOptions["isAuthorDevice"];
  /** A Projector for the project, usually on a fresh store. */
  target: Projector;
  /**
   * Where to keep the imported envelopes. Nothing is written here until the
   * whole file has been checked. Defaults to a new in-memory storage.
   */
  storage?: SnapshotStorage;
};

/** What `importEventLog` did. */
export type ImportEventLogResult = ApplyResult & {
  /** Events retracted in the file, whose key records are not kept, sorted. */
  retracted: string[];
};

/**
 * Imports an event-log file. Every check runs on a scratch copy first:
 * the file's shape, both signatures of every record, and opening every event
 * with LLD-05's `openEnvelope` (author device, key, decryption, event ID).
 * Only then does anything reach `storage` or `target`, so a refused file
 * leaves both untouched.
 *
 * A `Retracted` event takes effect, as in the Projector, only if its author
 * wrote the target or created the project. Each event it retracts gets a
 * tombstone in `storage` before any record is copied, and its key record is
 * never kept, even if the file carries one. An event with no key record must
 * be one of those, or already have a tombstone in `storage`; otherwise the
 * file was tampered with and the import is refused. A different envelope
 * already stored under one of the file's event IDs also refuses it.
 *
 * Events are applied in clock order and in batches. An event of a newer
 * version or an unknown kind is stored but not projected, so it survives a
 * later export.
 */
export async function importEventLog(
  options: ImportEventLogOptions,
): Promise<ImportEventLogResult> {
  const log = await readEventLog(options.bytes);
  if (log.project !== options.project) {
    throw new EventLogFormatError("the file is for another project");
  }
  const scratch = memoryStorage();
  await storeEventLog(scratch, log);
  const load = sealedEventLoader({
    storage: scratch,
    project: log.project,
    projectKeyFor: options.projectKeyFor,
    isAuthorDevice: options.isAuthorDevice,
  });
  const events: (Event | UnknownEvent)[] = [];
  const unreadable: string[] = [];
  for (const { envelope } of log.entries) {
    const input = await load(envelope.eventId);
    if (input === undefined) {
      unreadable.push(envelope.eventId);
    } else {
      events.push(readEvent(input).event);
    }
  }
  const authors = new Map(log.entries.map(({ envelope }) => [envelope.eventId, envelope.author]));
  const targets = await effectiveRetractionTargets(
    events,
    (id) => authors.get(id),
    options.creator,
  );
  const storage = options.storage ?? scratch;
  for (const id of unreadable) {
    if (!targets.has(id) && !(await isTombstoned(storage, id))) {
      throw new SnapshotIntegrityError(`event ${id} has no key record and was not retracted`);
    }
  }
  if (storage !== scratch) {
    // A different envelope already in the caller's storage refuses the file
    // before anything is written.
    for (const { envelope } of log.entries) {
      const existing = await storage.get(envelopeKey(envelope.eventId));
      const bytes = encodeRecord(envelope);
      if (existing !== undefined && !sameBytes(existing, bytes)) {
        throw new SnapshotIntegrityError(
          `another envelope already holds the slot of ${envelope.eventId}`,
        );
      }
    }
  }
  // Tombstones first, so no retracted key record is ever written.
  const retracted = [
    ...new Set([...[...targets].filter((id) => authors.has(id)), ...unreadable]),
  ].sort();
  for (const id of retracted) {
    await retractKeyRecord(storage, id);
  }
  if (storage !== scratch) {
    await storeEventLog(storage, log);
  }
  const result = await applyInBatches(options.target, events);
  return { ...result, retracted };
}

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);
