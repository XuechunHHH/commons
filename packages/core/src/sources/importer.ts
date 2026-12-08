// One import run from a source (LLD-10), shared by every connector: it
// counts requests and writes against the budgets, and for each item it
// scrubs secrets, skips an item the project retracted, and writes only a
// version the project does not have yet.

import type { SourceSystem } from "../events.js";
import { type ImportBudget, type ImportUsage, reachedBudget } from "./budgets.js";
import {
  needsWrite,
  type ProjectedSourceItem,
  type SourceItemBody,
  scrubSourceItem,
} from "./item.js";

/** Where an import reads the project and writes its events, such as the daemon's EventWriter. */
export type ImportSink = {
  /** What the project has of an item (`Projector.projectedSourceItem`). */
  projected(system: SourceSystem, externalId: string): Promise<ProjectedSourceItem | null>;
  /** Whether a retraction names the item (`Projector.skipsExternalId`). */
  skips(system: SourceSystem, externalId: string): Promise<boolean>;
  /**
   * Writes one `SourceItemSeen` with this body: "written", or "invalid"
   * when it makes no valid event (such as a time later than now) or the
   * project refuses it.
   */
  write(body: SourceItemBody): Promise<"written" | "invalid">;
  /** How many events the project holds now. */
  projectEvents(): Promise<number>;
};

/**
 * Why an import stopped before it read everything: a budget, a rate limit
 * longer than the connector waits, a cancel, or a failed call.
 */
export type ImportStop = ImportBudget | "rateLimited" | "cancelled" | "failed";

/** What one import did. */
export type ImportReport = {
  /** Items written: new, or a newer version. */
  written: number;
  /** Items the project already had in this version. */
  unchanged: number;
  /** Items left out because the project retracted them. */
  retracted: number;
  /** Items left out because they did not make a valid event, such as a bad time. */
  invalid: number;
  /** Secrets replaced with the placeholder, across every item written. */
  secretsRemoved: number;
  requests: number;
  /** Null when the import read everything it was asked to. */
  stopped: ImportStop | null;
};

/** Thrown inside an import to stop it; the connector catches it and reports `stop`. */
export class ImportStoppedError extends Error {
  override readonly name = "ImportStoppedError";
  readonly stop: ImportStop;

  constructor(stop: ImportStop) {
    super(`the import stopped: ${stop}`);
    this.stop = stop;
  }
}

/** The counts and budgets of one import. A connector makes one per run. */
export class SourceImport {
  readonly #sink: ImportSink;
  readonly #signal: AbortSignal | undefined;
  readonly #usage: ImportUsage = { items: 0, requests: 0, projectEvents: 0 };
  #unchanged = 0;
  #retracted = 0;
  #invalid = 0;
  #secretsRemoved = 0;
  #started = false;

  constructor(sink: ImportSink, signal?: AbortSignal) {
    this.#sink = sink;
    this.#signal = signal;
  }

  /** Counts one API request, or throws ImportStoppedError if a budget or a cancel stops the import. */
  async request(): Promise<void> {
    await this.#check();
    this.#usage.requests += 1;
  }

  /** Writes the item unless the project has it or retracted it. Throws ImportStoppedError past a budget. */
  async offer(candidate: SourceItemBody): Promise<void> {
    await this.#check();
    if (await this.#sink.skips(candidate.system, candidate.externalId)) {
      this.#retracted += 1;
      return;
    }
    // Scrubbed before the comparison, so the hash compares what was written.
    const { body, removed } = scrubSourceItem(candidate);
    const projected = await this.#sink.projected(body.system, body.externalId);
    if (!needsWrite(projected, body)) {
      this.#unchanged += 1;
      return;
    }
    // One malformed item from the system must not end the whole import.
    if ((await this.#sink.write(body)) === "invalid") {
      this.#invalid += 1;
      return;
    }
    this.#secretsRemoved += removed;
    this.#usage.items += 1;
    this.#usage.projectEvents += 1;
  }

  /** The report so far, with `stopped` as given. */
  report(stopped: ImportStop | null): ImportReport {
    return {
      written: this.#usage.items,
      unchanged: this.#unchanged,
      retracted: this.#retracted,
      invalid: this.#invalid,
      secretsRemoved: this.#secretsRemoved,
      requests: this.#usage.requests,
      stopped,
    };
  }

  /** Throws ImportStoppedError if a budget or a cancel stops the import, without counting anything. */
  check(): Promise<void> {
    return this.#check();
  }

  async #check(): Promise<void> {
    if (this.#signal?.aborted === true) {
      throw new ImportStoppedError("cancelled");
    }
    if (!this.#started) {
      this.#started = true;
      this.#usage.projectEvents = await this.#sink.projectEvents();
    }
    const budget = reachedBudget(this.#usage);
    if (budget !== null) {
      throw new ImportStoppedError(budget);
    }
  }
}
