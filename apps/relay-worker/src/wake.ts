// What one alarm does for a project's Durable Object, apart from the
// runtime, so tests run it in Node.js. It deletes an expired project, or
// deletes closed invites' bundles and sets the next wake. Whatever throws,
// opening the project included, it sets a fallback wake, so expiry and
// cleanup are never lost once the runtime stops retrying the alarm.

/** How long after a failed wake the next one is, in ms. */
export const FALLBACK_WAKE_MS = 60 * 60 * 1000;

/** The part of `RelayProject` an alarm uses. */
export interface WakeTarget {
  isExpired(now: number): boolean;
  expire(): Promise<void>;
  cleanup(): Promise<void>;
  nextWakeAt(now: number): number;
}

export type WakeResult = "expired" | "woken" | "failed";

export async function runWake(
  open: () => Promise<WakeTarget>,
  setAlarm: (at: number) => Promise<void>,
  now: () => number = Date.now,
): Promise<WakeResult> {
  let relay: WakeTarget;
  try {
    relay = await open();
    if (relay.isExpired(now())) {
      // The project and its storage are gone: no next wake.
      await relay.expire();
      return "expired";
    }
  } catch {
    await setAlarm(now() + FALLBACK_WAKE_MS);
    return "failed";
  }
  let next = relay.nextWakeAt(now());
  try {
    await relay.cleanup();
    next = relay.nextWakeAt(now());
    return "woken";
  } catch {
    next = now() + FALLBACK_WAKE_MS;
    return "failed";
  } finally {
    await setAlarm(next);
  }
}
