// The file "Export" downloads and "Import" reads.
//
// STUB for LLD-06's `.commons` event log. Core writes that format: sealed
// envelopes and key records. Another device can only open it with the
// project key, and project keys reach other devices through invites, which
// need the relay (LLD-04 with LLD-05). Until then this interface has one
// local implementation: the project's events as plain, unsigned JSON, named
// `.commons.json`, with a format marker the real reader refuses. The file
// only ever goes to the person's own disk, never to a server. Because
// nothing signs it, import only creates a project and never merges into one
// (see CommonsService.#import).

import {
  MAX_EVENT_LENGTH,
  MAX_NAME_LENGTH,
  MAX_TEXT_LENGTH,
  MEMBER_ID_PATTERN,
  PROJECT_ID_PATTERN,
  readEvent,
} from "@commons/core";

/**
 * The stub format's file extension. Not `.commons`, which is LLD-06's sealed
 * event log: a `.commons` file always means encrypted envelopes.
 */
export const PROJECT_FILE_EXTENSION = ".commons.json";

/** The format marker of the plain stub format. */
export const PLAIN_FORMAT = "commons-plain-event-log";

/** The version of the plain stub format. */
export const PLAIN_FORMAT_VERSION = 0;

/** The most events a file may hold: LLD-07's 100,000-event window per project. */
export const MAX_PROJECT_FILE_EVENTS = 100_000;

/** The largest file import reads: 64 MB. */
export const MAX_PROJECT_FILE_BYTES = 64 * 1024 * 1024;

/** What a project file holds. */
export type ProjectFileContents = {
  project: { id: string; name: string; goal: string | null; creator: string };
  events: unknown[];
};

/** Writes and reads project files. LLD-06 provides the `.commons` implementation. */
export type ProjectFileFormat = {
  encode(contents: ProjectFileContents): Uint8Array;
  /** Reads a file, checking its shape and every event. Throws ProjectFileError. */
  decode(bytes: Uint8Array): ProjectFileContents;
};

/** Thrown when a file is not a project file this build can read. */
export class ProjectFileError extends Error {
  override readonly name = "ProjectFileError";
}

/** The stub format: plain JSON events. */
export const plainProjectFile: ProjectFileFormat = {
  encode(contents) {
    return new TextEncoder().encode(
      JSON.stringify({ format: PLAIN_FORMAT, version: PLAIN_FORMAT_VERSION, ...contents }),
    );
  },
  decode(bytes) {
    if (bytes.byteLength > MAX_PROJECT_FILE_BYTES) {
      throw new ProjectFileError("The file is larger than 64 MB.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new ProjectFileError("This isn't a Commons project file.");
    }
    const file = parsed as Partial<ProjectFileContents> & { format?: unknown; version?: unknown };
    if (file?.format !== PLAIN_FORMAT || file.version !== PLAIN_FORMAT_VERSION) {
      throw new ProjectFileError("This file is from another version of Commons.");
    }
    const project = file.project;
    if (
      typeof project !== "object" ||
      project === null ||
      typeof project.id !== "string" ||
      !PROJECT_ID_PATTERN.test(project.id) ||
      typeof project.name !== "string" ||
      project.name.trim() === "" ||
      project.name.length > MAX_NAME_LENGTH ||
      typeof project.creator !== "string" ||
      !MEMBER_ID_PATTERN.test(project.creator) ||
      !(
        project.goal === null ||
        (typeof project.goal === "string" && project.goal.length <= MAX_TEXT_LENGTH)
      )
    ) {
      throw new ProjectFileError("The file's project details are missing or invalid.");
    }
    if (!Array.isArray(file.events)) {
      throw new ProjectFileError("The file has no events.");
    }
    if (file.events.length > MAX_PROJECT_FILE_EVENTS) {
      throw new ProjectFileError("The file holds more than 100,000 events.");
    }
    for (const event of file.events) {
      // Throws on a malformed event; the message names fields, never values.
      try {
        const read = readEvent(event);
        if (read.event.project !== project.id) {
          throw new ProjectFileError("The file holds events of another project.");
        }
      } catch (error) {
        if (error instanceof ProjectFileError) {
          throw error;
        }
        throw new ProjectFileError(`The file holds an invalid event: ${(error as Error).message}`);
      }
      if (JSON.stringify(event).length > MAX_EVENT_LENGTH) {
        throw new ProjectFileError("The file holds an event that is too long.");
      }
    }
    return {
      project: {
        id: project.id,
        name: project.name,
        goal: project.goal ?? null,
        creator: project.creator,
      },
      events: file.events,
    };
  },
};

/** A file name for a project: its name in lowercase words, and the extension. */
export function projectFileName(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${slug || "project"}${PROJECT_FILE_EXTENSION}`;
}
