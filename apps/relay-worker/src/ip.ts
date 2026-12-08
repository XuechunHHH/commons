// The key the per-IP limits count by. One IPv6 client usually holds a whole
// /64 and can pick any address in it, so IPv6 addresses count by their /64
// prefix. IPv4 addresses, and IPv4 addresses mapped into IPv6, count whole.

/** The groups of an IPv6 /64 prefix. */
const PREFIX_GROUPS = 4;
const IPV6_GROUPS = 8;
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const GROUP_PATTERN = /^[0-9a-f]{1,4}$/;

/** What the per-IP limits count `ip` as: its /64 for IPv6, itself otherwise. */
export function ipKey(ip: string): string {
  const address = ip.trim().toLowerCase();
  if (!address.includes(":")) {
    return address;
  }
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (mapped?.[1] !== undefined && IPV4_PATTERN.test(mapped[1])) {
    return mapped[1];
  }
  const halves = address.split("::");
  if (halves.length > 2) {
    return address;
  }
  const head = halves[0] === "" ? [] : (halves[0] as string).split(":");
  const tail = halves.length === 1 || halves[1] === "" ? [] : (halves[1] as string).split(":");
  const missing = IPV6_GROUPS - head.length - tail.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
    return address;
  }
  const groups = [...head, ...Array<string>(Math.max(0, missing)).fill("0"), ...tail];
  if (!groups.every((group) => GROUP_PATTERN.test(group))) {
    return address;
  }
  const prefix = groups
    .slice(0, PREFIX_GROUPS)
    .map((group) => Number.parseInt(group, 16).toString(16));
  return `${prefix.join(":")}::/64`;
}
