// Builds this device's events and applies them. A thin helper over core: it
// stamps each event with the project, the author, the agent, and a clock
// value, validates it with core's parseEvent, and applies it with the
// Projector. It belongs in core later, next to HybridClock.

import {
  EVENT_SCHEMA_VERSION,
  type Event,
  type EventBody,
  type EventKind,
  type EventOf,
  eventId,
  type GraphStore,
  HybridClock,
  LABELS,
  type Projector,
  parseEvent,
} from "@commons/core";

/** One event this device wrote, with its ID. */
export type WrittenEvent = { event: Event; id: string };

export class EventWriter {
  readonly #projector: Projector;
  readonly #project: string;
  readonly #author: string;
  readonly #clock: HybridClock;
  readonly #afterWrite: () => void;

  private constructor(
    projector: Projector,
    project: string,
    author: string,
    clock: HybridClock,
    afterWrite: () => void,
  ) {
    this.#projector = projector;
    this.#project = project;
    this.#author = author;
    this.#clock = clock;
    this.#afterWrite = afterWrite;
  }

  /**
   * A writer whose clock starts after every event already in the store, so a
   * restart never reuses a clock value.
   */
  static async open(options: {
    store: GraphStore;
    projector: Projector;
    project: string;
    author: string;
    wallClock?: () => number;
    afterWrite?: () => void;
  }): Promise<EventWriter> {
    const clock = new HybridClock(
      options.author,
      options.wallClock === undefined ? {} : { wallClock: options.wallClock },
    );
    const rows = await options.store.run(`MATCH (e:${LABELS.event}) RETURN max(e.hlc) AS hlc`);
    const latest = rows[0]?.hlc;
    if (typeof latest === "string") {
      clock.observe(latest);
    }
    return new EventWriter(
      options.projector,
      options.project,
      options.author,
      clock,
      options.afterWrite ?? (() => undefined),
    );
  }

  get author(): string {
    return this.#author;
  }

  /** Builds, validates, and applies one event. Throws core's EventValidationError if invalid. */
  async write<K extends EventKind>(
    kind: K,
    body: EventBody<K>,
    agent?: string,
  ): Promise<WrittenEvent> {
    const event = parseEvent({
      v: EVENT_SCHEMA_VERSION,
      kind,
      project: this.#project,
      author: this.#author,
      ...(agent === undefined ? {} : { agent }),
      hlc: this.#clock.tick(),
      body,
    }) as EventOf<K>;
    await this.#projector.apply(event);
    this.#afterWrite();
    return { event, id: await eventId(event) };
  }
}
