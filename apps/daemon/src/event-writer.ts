// Builds this device's events and applies them. A thin helper over core: it
// stamps each event with the project, the author, the agent, and a clock
// value, validates it with core's parseEvent, and applies it with the
// Projector. It belongs in core later, next to HybridClock.

import {
  type ApplyResult,
  EVENT_SCHEMA_VERSION,
  type Event,
  type EventBody,
  type EventKind,
  type EventOf,
  eventId,
  GRAPH_LABELS,
  type GraphStore,
  HybridClock,
  type Projector,
  parseEvent,
} from "@commons/core";

/** Thrown when the Projector does not record an event, with core's reason. */
export class EventRejectedError extends Error {
  override readonly name = "EventRejectedError";
}

/** Applies an event and sends it to the project's other devices: sync's write. */
export type Publisher = (event: Event) => Promise<ApplyResult>;

/** One event this device wrote, with its ID. */
export type WrittenEvent = { event: Event; id: string };

export class EventWriter {
  readonly #projector: Projector;
  readonly #project: string;
  readonly #author: string;
  readonly #clock: HybridClock;
  readonly #afterWrite: () => void;
  readonly #publish: Publisher | undefined;

  private constructor(
    projector: Projector,
    project: string,
    author: string,
    clock: HybridClock,
    afterWrite: () => void,
    publish: Publisher | undefined,
  ) {
    this.#publish = publish;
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
    /** Applies and publishes each event through sync, instead of applying it only here. */
    publish?: Publisher;
  }): Promise<EventWriter> {
    const clock = new HybridClock(
      options.author,
      options.wallClock === undefined ? {} : { wallClock: options.wallClock },
    );
    const rows = await options.store.run(
      `MATCH (e:${GRAPH_LABELS.event}) RETURN max(e.hlc) AS hlc`,
    );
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
      options.publish,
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
    const id = await eventId(event);
    const result =
      this.#publish === undefined ? await this.#projector.apply(event) : await this.#publish(event);
    const [outcome] = result.outcomes;
    // A new event is applied. Core may still refuse it, for example by its author rules.
    if (outcome === undefined || outcome.status === "rejected" || outcome.status === "skipped") {
      throw new EventRejectedError(
        outcome !== undefined && "reason" in outcome
          ? outcome.reason
          : "the store did not apply it",
      );
    }
    this.#afterWrite();
    return { event, id };
  }
}
