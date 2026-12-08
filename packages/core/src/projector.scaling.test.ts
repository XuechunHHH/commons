// Apply time must grow in proportion to the events, not faster. Facts here
// are as large as the schema allows in links: 50 sources and 50 entities each,
// shared across facts, so a statement that scans every Source or Entity node
// shows up as a ratio well above 4.

import { describe, expect, it } from "vitest";
import { MAX_LIST_LENGTH } from "./events.js";
import { makeEvent, openTestProjector, TEST_EPOCH_MS } from "./test-support.js";

const SMALL = 100;
const LARGE = 4 * SMALL;
const BATCH = 100;

// 4 times the events may take at most this many times as long.
const MAX_RATIO = 6;
// Each size is timed this many times, interleaved, and the medians compared,
// so one run slowed by a busy machine cannot decide the ratio.
const RUNS = 3;

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] as number;
}

function facts(count: number) {
  return Array.from({ length: count }, (_, index) =>
    makeEvent(
      "FactAdded",
      {
        text: `Fact ${index}`,
        sources: Array.from({ length: MAX_LIST_LENGTH }, (_, source) => ({
          kind: "file" as const,
          ref: `docs/${index % 7}/${source}.md`,
        })),
        about: Array.from({ length: MAX_LIST_LENGTH }, (_, entity) => `entity-${entity}`),
      },
      { ms: TEST_EPOCH_MS + index },
    ),
  );
}

async function timeToApply(count: number): Promise<number> {
  const projector = await openTestProjector();
  const events = facts(count);
  const start = performance.now();
  for (let index = 0; index < events.length; index += BATCH) {
    await projector.apply(events.slice(index, index + BATCH));
  }
  return performance.now() - start;
}

describe("Projector scaling", () => {
  it(`applies ${LARGE} large facts in less than ${MAX_RATIO} times the time of ${SMALL}`, async () => {
    // Warm up the engine, so the first measurement is not mostly start-up.
    await timeToApply(BATCH / 4);
    const small: number[] = [];
    const large: number[] = [];
    for (let run = 0; run < RUNS; run += 1) {
      small.push(await timeToApply(SMALL));
      large.push(await timeToApply(LARGE));
    }
    expect(median(large) / median(small)).toBeLessThan(MAX_RATIO);
  }, 120_000);
});
