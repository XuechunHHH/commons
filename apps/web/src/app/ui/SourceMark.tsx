// Where a card comes from, in words and with an icon: "GitHub issue #12",
// "Notion row", "Folder doc", or "Commons task". The words carry the meaning;
// the icon is decorative, and no source is told apart by color alone.

import type { SourceItemType } from "@commons/core";
import { type Origin, SOURCE_SYSTEM_NAMES, SOURCE_TYPE_NAMES } from "@commons/core/sources";
import styles from "./sourceMark.module.css";

/** Each origin's name, as the screens print it. */
export const ORIGIN_NAMES = {
  commons: "Commons",
  ...SOURCE_SYSTEM_NAMES,
} as const satisfies Record<Origin, string>;

/** What a mark names: a Commons task or work item, or a source item's type. */
export type MarkType = "task" | "work-item" | SourceItemType;

/** Each kind of source item, short enough for a card's mark. */
const SHORT_TYPE_NAMES = {
  ...SOURCE_TYPE_NAMES,
  pull: "PR",
  row: "row",
} as const satisfies Record<SourceItemType, string>;

/** How a card's source reads: "GitHub issue #12", or "Commons task". */
export function sourceText(origin: Origin, type: MarkType, number: string | null = null): string {
  const kind =
    type === "task" ? "task" : type === "work-item" ? "work item" : SHORT_TYPE_NAMES[type];
  return `${ORIGIN_NAMES[origin]} ${kind}${number === null ? "" : ` ${number}`}`;
}

function Icon({ origin }: { origin: Origin }) {
  switch (origin) {
    case "commons":
      // The Commons mark's two circles, in one ink.
      return (
        <svg className={styles.icon} viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="6" cy="8" r="4.25" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <circle cx="10" cy="8" r="4.25" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case "github":
      // Angle brackets: code.
      return (
        <svg className={styles.icon} viewBox="0 0 16 16" aria-hidden="true">
          <path
            d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "notion":
      // A page with a folded corner.
      return (
        <svg className={styles.icon} viewBox="0 0 16 16" aria-hidden="true">
          <path
            d="M4 2.5h5.5L12 5v8.5H4zM9.5 2.5V5H12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "folder":
      // A folder with a tab.
      return (
        <svg className={styles.icon} viewBox="0 0 16 16" aria-hidden="true">
          <path
            d="M2 4.5h4l1.5 1.5H14v6.5H2z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}

/** The source mark: an icon, then the words. */
export function SourceMark({
  origin,
  type,
  number = null,
}: {
  origin: Origin;
  type: MarkType;
  number?: string | null;
}) {
  return (
    <span className={styles.mark} data-origin={origin}>
      <Icon origin={origin} />
      <span className={styles.text}>{sourceText(origin, type, number)}</span>
    </span>
  );
}
