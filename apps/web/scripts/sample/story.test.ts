// The committed sample events match the story, and every event is valid.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEvent } from "@commons/core";
import { describe, expect, it } from "vitest";
import { buildSampleFile, SAMPLE_PROJECT_ID } from "./story";

const committed = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../../../../data/sample-events.json"),
    "utf8",
  ),
);

describe("data/sample-events.json", () => {
  it("matches the story. If not, run npm run sample -w apps/web", async () => {
    expect(committed).toEqual(await buildSampleFile());
  });

  it("holds two weeks of valid events of the sample project, in time order", () => {
    const events = committed.events.map(parseEvent);
    expect(events.every((event: { project: string }) => event.project === SAMPLE_PROJECT_ID)).toBe(
      true,
    );
    const ms = events.map((event: { hlc: string }) => Number(event.hlc.slice(0, 15)));
    expect([...ms].sort((a, b) => a - b)).toEqual(ms);
    expect(new Date(ms[0]).toISOString().slice(0, 10)).toBe("2026-11-20");
    expect(new Date(ms.at(-1)).toISOString().slice(0, 10)).toBe("2026-12-04");
  });
});
