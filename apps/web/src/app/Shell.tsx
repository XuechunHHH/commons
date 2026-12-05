// The frame every screen sits in: the top bar, the content, and the status bar.

import type { ReactNode } from "react";
import type { Persistence, SyncStatus } from "../shared/protocol";
import { useHello } from "./api";
import styles from "./layout.module.css";
import { links } from "./router";
import { formatAgo } from "./ui/format";

/** Where the built site lists every bundled component and its license. */
export const LICENSES_PATH = "/licenses/index.html";

/** The Commons mark: two overlapping circles, two minds on one memory. */
export function Mark() {
  return (
    <svg className={styles.mark} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="9" cy="12" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="15" cy="12" r="6.5" fill="none" stroke="var(--accent)" strokeWidth="1.6" />
    </svg>
  );
}

function syncText(status: SyncStatus | undefined): { on: boolean; text: string } {
  switch (status?.state) {
    case "synced":
      return {
        on: true,
        text:
          status.lastSyncMs === null
            ? "Synced"
            : `Synced, last change in ${(status.lastSyncMs / 1000).toFixed(1)} s`,
      };
    case "paused":
      return { on: false, text: "Sync paused" };
    case "connecting":
      return { on: false, text: "Connecting" };
    case "offline":
      return { on: false, text: `Offline, ${status.pending} to send` };
    default:
      return { on: false, text: "Sync off: this build has no relay yet" };
  }
}

function storageText(persistence: Persistence | undefined): string {
  switch (persistence) {
    case "persisted":
      return "Saved in this browser";
    case "refused":
      return "Saved in this browser, which may clear it if space runs low";
    default:
      return "Saved in this browser";
  }
}

/** The status bar: where data lives, sync state, and the last change. */
export function StatusBar({ lastChange, now }: { lastChange?: number | null; now: number }) {
  const hello = useHello();
  const sync = syncText(hello?.sync);
  return (
    <footer className={styles.statusbar}>
      <div className={styles.statusInner}>
        <span className={styles.statusItem}>
          <span className={`${styles.dot} ${styles.dotOn}`} aria-hidden="true" />
          {storageText(hello?.persistence)}
        </span>
        <span className={styles.statusItem}>
          <span className={`${styles.dot} ${sync.on ? styles.dotOn : ""}`} aria-hidden="true" />
          {sync.text}
        </span>
        <span className={styles.statusSpacer} />
        {lastChange ? (
          <span className={styles.statusItem}>Last change {formatAgo(lastChange, now)}</span>
        ) : null}
        <a className={styles.statusLink} href={LICENSES_PATH}>
          Licenses
        </a>
      </div>
    </footer>
  );
}

/** The page frame. */
export function Shell({
  crumb,
  actions,
  children,
  lastChange,
  now,
}: {
  crumb?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  lastChange?: number | null;
  now: number;
}) {
  return (
    <div className={styles.shell}>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className={styles.topbar}>
        <div className={styles.topbarInner}>
          <nav aria-label="Commons" style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <a className={styles.wordmark} href={links.home()}>
              <Mark />
              Commons
            </a>
            {crumb ? <span className={styles.crumb}>{crumb}</span> : null}
          </nav>
          {actions}
        </div>
      </header>
      <main id="main" className={styles.main} tabIndex={-1}>
        {children}
      </main>
      <StatusBar lastChange={lastChange ?? null} now={now} />
    </div>
  );
}
