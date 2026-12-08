// Questions for the person running the agent: permission cards, claim
// offers, handoff drafts, and the share digest. A question goes to every
// answerer at once (the terminal, and the web app when it is paired), and the
// first answer wins.

/** The id prefix of a question that asks permission for a tool call: `permission-<tool call id>`. */
export const PERMISSION_QUESTION_PREFIX = "permission-";

/** The share question's choices: keep what the agent wrote on this device, or share it all. */
export const SHARE_KEEP = "keep";
export const SHARE_ALL = "share";

/** A question with fixed choices. */
export type Question = {
  id: string;
  text: string;
  choices: { id: string; label: string }[];
};

/** Something that can answer questions, such as the terminal. */
export interface Answerer {
  /** Resolves with a choice id, or rejects when `signal` aborts. */
  ask(question: Question, signal: AbortSignal): Promise<string>;
}

/** Sends each question to every answerer and resolves with the first answer. */
export class QuestionBroker {
  readonly #answerers = new Set<Answerer>();
  readonly #settled = new Set<(question: Question, choice: string | undefined) => void>();
  #next = 0;
  #queue: Promise<unknown> = Promise.resolve();

  add(answerer: Answerer): () => void {
    this.#answerers.add(answerer);
    return () => this.#answerers.delete(answerer);
  }

  /** Calls `listener` once each question is answered (or not, with undefined). */
  onSettled(listener: (question: Question, choice: string | undefined) => void): () => void {
    this.#settled.add(listener);
    return () => this.#settled.delete(listener);
  }

  /** A fresh question id. */
  nextId(prefix: string): string {
    this.#next += 1;
    return `${prefix}-${this.#next}`;
  }

  /**
   * Asks one question, after any question already being asked, so the
   * terminal shows one at a time. Resolves with undefined if `signal` aborts
   * first or no answerer is available.
   */
  ask(question: Question, signal?: AbortSignal): Promise<string | undefined> {
    const result = this.#queue.then(() => this.#askNow(question, signal));
    this.#queue = result.catch(() => undefined);
    return result.then(({ asked, choice }) => {
      // Only a question someone was shown is settled. A listener that fails
      // never changes the answer, or stops the listeners after it.
      if (asked) {
        for (const listener of this.#settled) {
          try {
            listener(question, choice);
          } catch {
            // Reporting how a question ended is best effort.
          }
        }
      }
      return choice;
    });
  }

  async #askNow(
    question: Question,
    outer?: AbortSignal,
  ): Promise<{ asked: boolean; choice: string | undefined }> {
    if (outer?.aborted || this.#answerers.size === 0) {
      return { asked: false, choice: undefined };
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    outer?.addEventListener("abort", abort, { once: true });
    const valid = new Set(question.choices.map((choice) => choice.id));
    try {
      const choice = await new Promise<string | undefined>((resolve) => {
        let pending = this.#answerers.size;
        controller.signal.addEventListener("abort", () => resolve(undefined), { once: true });
        for (const answerer of this.#answerers) {
          // An answer that is not one of the choices counts as that answerer giving up.
          const giveUp = () => {
            pending -= 1;
            if (pending === 0) {
              resolve(undefined);
            }
          };
          answerer.ask(question, controller.signal).then((choice) => {
            if (valid.has(choice)) {
              resolve(choice);
            } else {
              giveUp();
            }
          }, giveUp);
        }
      });
      return { asked: true, choice };
    } finally {
      controller.abort();
      outer?.removeEventListener("abort", abort);
    }
  }
}

/** Choices for a yes or no question. */
export const YES_NO = [
  { id: "yes", label: "Yes" },
  { id: "no", label: "No" },
];
