// The Commons mark: two overlapping circles, two minds on one memory. Shared
// by the app's header, the landing page, and the 404 page.

import styles from "./mark.module.css";

/** The mark, decorative: it always sits next to the word "Commons". */
export function Mark() {
  return (
    <svg className={styles.mark} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="9" cy="12" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="15" cy="12" r="6.5" fill="none" stroke="var(--accent)" strokeWidth="1.6" />
    </svg>
  );
}
