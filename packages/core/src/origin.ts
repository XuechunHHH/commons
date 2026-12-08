// One strict reading of every site and relay a person names: an invite
// link's site, the sites allowed to pair with the live view, and the relay.
//
// The URL parser decodes and normalizes what it reads: percent-escapes,
// U+3002 as a dot, IDN, backslashes, tabs and newlines, "/." paths, default
// ports, IPv4 shorthand. So a value can read as one host and parse as
// another, such as "https://commons.example%2eevil.example". A value is
// taken only if, lower-cased and without one trailing slash, it is exactly
// the origin the parser makes of it. Anything the parser would change is
// refused, never quietly rewritten.

/** The hosts that mean this machine, where http:// and ws:// are allowed. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

// Printable ASCII only, with no space: no IDN (so no homographs), no
// control characters, and no "%" or "\" for the parser to decode.
const PLAIN = /^[\x21-\x24\x26-\x5b\x5d-\x7e]+$/;

/**
 * The origin `value` names, if it names exactly one and nothing else: its
 * scheme is one of `schemes`, and lower-cased, without one trailing slash,
 * it equals the parser's origin. Otherwise null.
 */
export function exactOrigin(value: string, schemes: readonly string[]): string | null {
  if (!PLAIN.test(value)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  // A host is letters, digits, dots, and hyphens, or an IPv6 literal.
  if (!schemes.includes(url.protocol) || !/^([a-z0-9.-]+|\[[0-9a-f:.]+\])$/.test(url.hostname)) {
    return null;
  }
  const named = value.toLowerCase().replace(/\/$/, "");
  return named === url.origin ? url.origin : null;
}

/** A web app's origin: https://, or http:// on this machine only. Null if it isn't one. */
export function siteOrigin(value: string): string | null {
  const origin = exactOrigin(value, ["https:", "http:"]);
  if (origin === null) {
    return null;
  }
  const url = new URL(origin);
  return url.protocol === "https:" || LOOPBACK_HOSTS.has(url.hostname) ? origin : null;
}

/** A relay's origin: wss://, or ws:// on this machine only. Null if it isn't one. */
export function relayOrigin(value: string): string | null {
  const origin = exactOrigin(value, ["wss:", "ws:"]);
  if (origin === null) {
    return null;
  }
  const url = new URL(origin);
  return url.protocol === "wss:" || LOOPBACK_HOSTS.has(url.hostname) ? origin : null;
}
