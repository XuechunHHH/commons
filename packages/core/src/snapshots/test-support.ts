// Helpers for the snapshot tests. Excluded from the build.
//
// The fake signer stands in for LLD-05's Ed25519 device keys: an HMAC-SHA256
// with a secret per device, through Web Crypto. It has the same interface, so
// LLD-05's signer plugs in without changing the snapshot code.

import { canonicalJson } from "../canonical.js";
import type { Event } from "../events.js";
import { makeEventWithId, TEST_EPOCH_MS } from "../test-support.js";
import { toHex } from "./hash.js";
import { HOUR_MS, type ManifestSigner, type ManifestVerifier } from "./manifest.js";

const UTF8 = new TextEncoder();

function hmacKey(device: string) {
  return globalThis.crypto.subtle.importKey(
    "raw",
    UTF8.encode(`fake device secret for ${device}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

/** A fake signer for `device`. */
export function fakeSigner(device: string): ManifestSigner {
  return {
    device,
    async sign(message) {
      return toHex(
        new Uint8Array(
          await globalThis.crypto.subtle.sign("HMAC", await hmacKey(device), message.slice()),
        ),
      );
    },
  };
}

/** A fake verifier that knows every device's fake key. */
export const fakeVerifier: ManifestVerifier = {
  async verify(device, message, sig) {
    return sig === (await fakeSigner(device).sign(message));
  },
};

/** A stored event and its ID. */
export type HistoryEvent = { event: Event; id: string };

/**
 * A small project history over three hours: hour 0 adds a member, a fact,
 * and a decision; hour 1 adds a task and supersedes the decision; hour 2
 * claims the task and retracts the fact.
 */
export async function sampleHistory(): Promise<HistoryEvent[][]> {
  const member = await makeEventWithId("MemberAdded", { member: "ana", name: "Ana" });
  const fact = await makeEventWithId(
    "FactAdded",
    { text: "Stripe charges 2.9%", sources: [{ kind: "url", ref: "https://example.com/fees" }] },
    { ms: TEST_EPOCH_MS + 1 },
  );
  const decision = await makeEventWithId(
    "DecisionMade",
    { choice: "Use Stripe", reason: "Lowest fees", basedOn: [fact.id] },
    { ms: TEST_EPOCH_MS + 2 },
  );
  const task = await makeEventWithId(
    "TaskCreated",
    { title: "Wire up Stripe" },
    { ms: TEST_EPOCH_MS + HOUR_MS },
  );
  const next = await makeEventWithId(
    "DecisionMade",
    { choice: "Use Adyen", reason: "Better EU support", supersedes: [decision.id] },
    { ms: TEST_EPOCH_MS + HOUR_MS + 1 },
  );
  const claim = await makeEventWithId(
    "Claimed",
    { task: task.id, until: TEST_EPOCH_MS + 3 * HOUR_MS },
    { ms: TEST_EPOCH_MS + 2 * HOUR_MS },
  );
  const retraction = await makeEventWithId(
    "Retracted",
    { target: fact.id, targetKind: "FactAdded", reason: "Wrong rate" },
    { ms: TEST_EPOCH_MS + 2 * HOUR_MS + 1 },
  );
  return [
    [member, fact, decision],
    [task, next],
    [claim, retraction],
  ];
}

/**
 * A fake envelope: the event's canonical JSON. Real envelopes are sealed by
 * LLD-05; the snapshot code treats both as opaque bytes.
 */
export const fakeSeal = (event: Event): Uint8Array => UTF8.encode(canonicalJson(event));
