// Canonical JSON: object keys sorted by UTF-16 code unit, no whitespace, and
// strings and numbers written as JSON.stringify writes them. For the values
// events hold (strings, integers, booleans, null, arrays, plain objects) this
// is the same text RFC 8785 produces, so another implementation can recompute
// an event ID without this code.

/** A value that canonical JSON can encode. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/** Thrown when a value has no canonical JSON form. */
export class CanonicalJsonError extends Error {
  override readonly name = "CanonicalJsonError";
}

/**
 * Encodes a value as canonical JSON. Object members whose value is
 * `undefined` are left out, as JSON.stringify does. Everything else that
 * JSON cannot hold exactly (non-finite numbers, bigint, functions, symbols,
 * class instances, `undefined` in an array) throws, so two peers can never
 * hash different text for the same event.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, "$");
}

function encode(value: unknown, path: string): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new CanonicalJsonError(`${path}: ${value} has no JSON form`);
      }
      return JSON.stringify(value);
    case "object":
      return Array.isArray(value) ? encodeArray(value, path) : encodeObject(value, path);
    default:
      throw new CanonicalJsonError(`${path}: a ${typeof value} has no JSON form`);
  }
}

function encodeArray(items: readonly unknown[], path: string): string {
  const parts = items.map((item, index) => {
    if (item === undefined) {
      throw new CanonicalJsonError(`${path}[${index}]: undefined has no JSON form`);
    }
    return encode(item, `${path}[${index}]`);
  });
  return `[${parts.join(",")}]`;
}

function encodeObject(value: object, path: string): string {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new CanonicalJsonError(`${path}: only plain objects have a JSON form`);
  }
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  // Default sort compares UTF-16 code units, which is the order RFC 8785 uses.
  for (const key of Object.keys(record).sort()) {
    const member = record[key];
    if (member !== undefined) {
      parts.push(`${JSON.stringify(key)}:${encode(member, `${path}.${key}`)}`);
    }
  }
  return `{${parts.join(",")}}`;
}
