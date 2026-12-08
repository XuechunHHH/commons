// What a connector does with one item before it writes it (LLD-10): scrub
// secrets from the text it copies in, cut it to the event's limits, and skip
// it when the project already has this version.

import { canonicalJson } from "../canonical.js";
import {
  type EventBody,
  MAX_EXCERPT_LENGTH,
  MAX_FIELD_VALUE_LENGTH,
  MAX_NAME_LENGTH,
  MAX_STATE_LENGTH,
  type SourceItemType,
  type SourceSystem,
} from "../events.js";
import { sha256Hex } from "../hash.js";
import { scrubSecrets } from "../tools/secrets.js";

/** The body of a `SourceItemSeen`: one version of an item. */
export type SourceItemBody = EventBody<"SourceItemSeen">;

/** Each system's name, as people read it. */
export const SOURCE_SYSTEM_NAMES = {
  github: "GitHub",
  notion: "Notion",
} as const satisfies Record<SourceSystem, string>;

/** Each kind of source item, as a sentence names it. */
export const SOURCE_TYPE_NAMES = {
  issue: "issue",
  pull: "pull request",
  milestone: "milestone",
  "project-item": "project item",
  doc: "doc",
  page: "page",
  row: "database row",
} as const satisfies Record<SourceItemType, string>;

/**
 * The `fields` names the board and brief read. A list field, such as
 * labels, holds its values joined by FIELD_LIST_SEPARATOR.
 */
export const SOURCE_FIELDS = {
  labels: "labels",
  assignees: "assignees",
  due: "due",
  iteration: "iteration",
} as const;

/** How a list field joins its values. */
export const FIELD_LIST_SEPARATOR = ", ";

/** The values of a list field, such as an item's labels. */
export function fieldList(fields: Readonly<Record<string, string>>, name: string): string[] {
  const value = fields[name];
  return value === undefined || value.trim() === ""
    ? []
    : value
        .split(FIELD_LIST_SEPARATOR)
        .map((item) => item.trim())
        .filter((item) => item !== "");
}

/**
 * `text` cut to at most `max` UTF-16 code units, never inside a surrogate
 * pair, so the result is still valid Unicode.
 */
export function cutText(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return text.slice(0, end);
}

/**
 * The item with every secret in its title, state, excerpt, and field values
 * replaced by SECRET_PLACEHOLDER (the shapes `findSecret` knows), then cut
 * to the event's limits, and how many secrets it removed. Scrub before
 * cutting the body: a secret cut in half no longer matches. A connector
 * runs this on every item before the event exists.
 */
export function scrubSourceItem(body: SourceItemBody): { body: SourceItemBody; removed: number } {
  let removed = 0;
  const scrub = (text: string, max: number): string => {
    const result = scrubSecrets(text);
    removed += result.removed;
    return cutText(result.text, max);
  };
  const fields =
    body.fields === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(body.fields).map(([name, value]) => [
            name,
            scrub(value, MAX_FIELD_VALUE_LENGTH),
          ]),
        );
  const scrubbed: SourceItemBody = {
    ...body,
    title: scrub(body.title, MAX_NAME_LENGTH),
    ...(body.state === undefined ? {} : { state: scrub(body.state, MAX_STATE_LENGTH) }),
    ...(body.excerpt === undefined ? {} : { excerpt: scrub(body.excerpt, MAX_EXCERPT_LENGTH) }),
    ...(fields === undefined ? {} : { fields }),
  };
  return { body: scrubbed, removed };
}

/**
 * The hash of a version's content: SHA-256 of the canonical JSON of the
 * body without `via`, which says where the import ran, not what it found.
 */
export function sourceContentHash(body: SourceItemBody): Promise<string> {
  const { via: _via, ...content } = body;
  return sha256Hex(canonicalJson(content));
}

/** What the project already has of an item, as `Projector.projectedSourceItem` reads it. */
export type ProjectedSourceItem =
  | { retracted: true }
  | { retracted: false; updatedAt: string; contentHash: string };

/**
 * Whether a connector should write `candidate`. Not when the item was
 * retracted (it stays out), not when it is older than the version the
 * project has (it would change nothing), and not when its `updatedAt` and
 * content match it. So a re-import, or a teammate importing the same repo,
 * costs no events.
 */
export async function needsWrite(
  projected: ProjectedSourceItem | null,
  candidate: SourceItemBody,
): Promise<boolean> {
  if (projected === null) {
    return true;
  }
  if (projected.retracted) {
    return false;
  }
  const candidateMs = Date.parse(candidate.updatedAt);
  const projectedMs = Date.parse(projected.updatedAt);
  if (candidateMs !== projectedMs) {
    return candidateMs > projectedMs;
  }
  return (await sourceContentHash(candidate)) !== projected.contentHash;
}

/** The text a source item is embedded and searched by: its title, then its excerpt. */
export function sourceItemText(title: string, excerpt: string | null | undefined): string {
  return excerpt === null || excerpt === undefined ? title : `${title}. ${excerpt}`;
}
