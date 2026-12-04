// Loads libsodium once. Every function in this folder awaits `getSodium()`
// before it calls libsodium, so callers never see an uninitialized library.

import sodium from "libsodium-wrappers-sumo";

export type Sodium = typeof sodium;

let loaded: Promise<Sodium> | undefined;

/** Resolves once libsodium is ready. Safe to call many times. */
export function getSodium(): Promise<Sodium> {
  loaded ??= sodium.ready.then(() => sodium);
  return loaded;
}

/** Waits for libsodium to load. Call it at startup to pay the load cost early. */
export async function cryptoReady(): Promise<void> {
  await getSodium();
}
