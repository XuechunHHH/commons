// The relay-wide budget inside one project's object. It holds a small
// allowance of messages and envelopes granted by the registry, takes from it
// without waiting, and asks for the next chunk in the background before it
// runs out. When the registry says the day's budget is spent, it refuses
// with the time until the reset.

import type { RelayBudget } from "@commons/relay-core";
import { askRegistry } from "./registry.js";

/** Messages the registry grants per request: one registry call per this many messages. */
export const MESSAGE_CHUNK = 200;
/** Envelopes per grant. */
export const ENVELOPE_CHUNK = 50;
/** How long to wait while a grant is on its way, in ms. */
const WAIT_FOR_GRANT_MS = 1_000;

export class WorkerBudget implements RelayBudget {
  readonly #registry: DurableObjectNamespace;
  #messages = 0;
  #envelopes = 0;
  #blockedUntil = 0;
  #asking: Promise<void> | undefined;

  constructor(registry: DurableObjectNamespace) {
    this.#registry = registry;
  }

  /** Asks for the first grant. Call it when the object wakes, before any message. */
  async start(): Promise<void> {
    await this.#ask(MESSAGE_CHUNK, ENVELOPE_CHUNK);
  }

  takeMessage(now: number): true | number {
    if (this.#messages > 0) {
      this.#messages -= 1;
      if (this.#messages < MESSAGE_CHUNK / 2) {
        this.#refill(MESSAGE_CHUNK, 0);
      }
      return true;
    }
    this.#refill(MESSAGE_CHUNK, 0);
    return Math.max(WAIT_FOR_GRANT_MS, this.#blockedUntil - now);
  }

  takeEnvelopes(count: number, now: number): true | number {
    if (this.#envelopes >= count) {
      this.#envelopes -= count;
      if (this.#envelopes < ENVELOPE_CHUNK / 2) {
        this.#refill(0, ENVELOPE_CHUNK);
      }
      return true;
    }
    this.#refill(0, Math.max(ENVELOPE_CHUNK, count));
    return Math.max(WAIT_FOR_GRANT_MS, this.#blockedUntil - now);
  }

  #refill(messages: number, envelopes: number): void {
    if (this.#asking === undefined && Date.now() >= this.#blockedUntil) {
      this.#asking = this.#ask(messages, envelopes).finally(() => {
        this.#asking = undefined;
      });
    }
  }

  async #ask(messages: number, envelopes: number): Promise<void> {
    const answer = await askRegistry(this.#registry, "spend", { messages, envelopes });
    if (answer.ok) {
      this.#messages += messages;
      this.#envelopes += envelopes;
    } else {
      this.#blockedUntil = Date.now() + answer.retryAfterMs;
    }
  }
}
