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

// A UTF-16 surrogate without its pair. Such a string is not valid Unicode,
// I-JSON (which RFC 8785 requires) forbids it, and the Relate builds disagree
// on it: Node.js stores U+FFFD, WebAssembly rejects the statement.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Whether a string is well-formed UTF-16, with no lone surrogate. */
export function isWellFormedString(value: string): boolean {
  return !LONE_SURROGATE.test(value);
}

/**
 * Compares two strings by UTF-16 code unit, the order canonical JSON sorts
 * keys in and the order of clock strings and event IDs. Returns a negative
 * number, zero, or a positive number.
 */
export function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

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
      return encodeString(value, path);
    case "number":
      if (!Number.isFinite(value)) {
        throw new CanonicalJsonError(`${path}: ${value} has no JSON form`);
      }
      return JSON.stringify(value);
    case "object":
      return Array.isArray(value) ? encodeArray(value, path) : encodeObject(value, path);
    default:
      throw new CanonicalJsonError(
        `${path}: ${value === undefined ? "undefined" : `a ${typeof value}`} has no JSON form`,
      );
  }
}

function encodeString(value: string, path: string): string {
  if (!isWellFormedString(value)) {
    throw new CanonicalJsonError(`${path}: a string with a lone surrogate has no canonical form`);
  }
  return JSON.stringify(value);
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
  // UTF-16 code unit order is the order RFC 8785 uses.
  for (const key of Object.keys(record).sort(compareCodeUnits)) {
    const member = record[key];
    if (member !== undefined) {
      parts.push(`${encodeString(key, path)}:${encode(member, `${path}.${key}`)}`);
    }
  }
  return `{${parts.join(",")}}`;
}
