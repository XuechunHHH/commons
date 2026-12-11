// Writes the plain note that run A of the scripted agent reads: the Stripe
// decision as an agent would have saved it to a memory file when it was made,
// with GitHub #9 as it read then. Everything comes from
// data/sample-events.json; nothing is typed here.
//
//   node video/write-note.mjs <file>

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const EVENTS = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "sample-events.json");
const CHOICE = "Use Stripe invoices, not our own PDFs";
const ISSUE = "commons-sample/billing#9";

const out = process.argv[2];
if (out === undefined) {
  console.error("usage: node video/write-note.mjs <file>");
  process.exit(2);
}
/** @type {{ events: { kind: string, hlc: string, body: Record<string, any> }[] }} */
const sample = JSON.parse(readFileSync(EVENTS, "utf8"));
const decision = sample.events.find((e) => e.kind === "DecisionMade" && e.body.choice === CHOICE);
if (decision === undefined) throw new Error(`no decision "${CHOICE}" in the sample`);
// The hybrid logical clock starts with the wall time in milliseconds.
const decidedAt = Number(decision.hlc.split("-")[0]);
const seen = sample.events.filter(
  (e) =>
    e.kind === "SourceItemSeen" &&
    e.body.externalId === ISSUE &&
    Date.parse(e.body.updatedAt) <= decidedAt,
);
const issue = seen.at(-1);
if (issue === undefined) throw new Error(`no version of ${ISSUE} before the decision`);
const day = new Date(decidedAt).toLocaleDateString("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const note = [
  `Decision (${day}): ${decision.body.choice}.`,
  `Why: ${decision.body.reason}`,
  `Based on GitHub #9: ${issue.body.title}. ${issue.body.excerpt ?? ""}`.trim(),
].join("\n");
writeFileSync(out, `${note}\n`);
console.log(note);
