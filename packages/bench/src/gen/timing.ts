// Timing helpers shared by the Node.js and browser runs.

/** Timed runs of each query after the first (cold) run. */
export const QUERY_REPEATS = 20;

export interface Timing {
  coldMs: number;
  medianMs: number;
  p95Ms: number;
  runs: number;
}

export function round(value: number, digits = 2): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

export function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) {
    return Number.NaN;
  }
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? Number.NaN;
}

/** Runs `run` once cold, then `repeats` more times, and summarizes the times. */
export function timeRepeated(run: () => void, repeats = QUERY_REPEATS): Timing {
  const start = performance.now();
  run();
  const coldMs = performance.now() - start;
  const times: number[] = [];
  for (let i = 0; i < repeats; i++) {
    const t0 = performance.now();
    run();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return {
    coldMs: round(coldMs),
    medianMs: round(percentile(times, 0.5)),
    p95Ms: round(percentile(times, 0.95)),
    runs: repeats,
  };
}

/** A query vector that is a seeded function of nothing else, so runs compare. */
export function fixedQueryVector(dimensions: number): number[] {
  const values: number[] = [];
  let norm = 0;
  for (let i = 0; i < dimensions; i++) {
    const value = Math.sin(i + 1);
    values.push(value);
    norm += value * value;
  }
  const scale = 1 / Math.sqrt(norm);
  return values.map((value) => value * scale);
}
