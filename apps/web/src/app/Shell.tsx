// The frame every screen sits in: the top bar, the content, and the status bar.

import type { ReactNode } from "react";
import type { Persistence, ProjectSyncView, SyncSettings } from "../shared/protocol";
import { RELAY_BLOCKED_MESSAGE } from "../shared/relay";
import { LICENSES_PATH } from "../shared/site";
import { useHello } from "./api";
import styles from "./layout.module.css";
import { links } from "./router";
import { count, formatAgo } from "./ui/format";

/** Where the built site lists every bundled component and its license. */
export { LICENSES_PATH } from "../shared/site";

/** The Commons mark: two overlapping circles, two minds on one memory. */
export function Mark() {
  return (
    <svg className={styles.mark} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="9" cy="12" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="15" cy="12" r="6.5" fill="none" stroke="var(--accent)" strokeWidth="1.6" />
    </svg>
  );
}

/** How the status bar says one project's sync state. `on` lights the dot. */
export function syncText(
  sync: ProjectSyncView | null | undefined,
  settings: SyncSettings | undefined,
  now: number,
): { on: boolean; text: string } {
  if (sync === undefined) {
    // Not on a project's screen: the device's setting.
    return settings?.paused === true
      ? { on: false, text: "Sync paused on this device" }
      : { on: true, text: "Sync on" };
  }
  if (sync === null) {
    return { on: false, text: "This project stays in this browser" };
  }
  const waiting = count(sync.outbox, "change");
  switch (sync.state) {
    case "live":
      return {
        on: true,
        text:
          sync.outbox > 0
            ? `Syncing, ${waiting} to send`
            : sync.syncedAt === null
              ? "Synced"
              : `Synced ${formatAgo(sync.syncedAt, now)}`,
      };
    case "connecting":
      return { on: false, text: "Connecting to the relay" };
    case "relay-blocked":
      return { on: false, text: RELAY_BLOCKED_MESSAGE };
    case "stopped":
      return {
        on: false,
        text: "Sync couldn't start, so changes can't be saved. Reload to try again",
      };
    case "paused":
      return {
        on: false,
        text: sync.outbox > 0 ? `Sync paused, ${waiting} waiting` : "Sync paused",
      };
    case "offline":
      return {
        on: false,
        text: sync.outbox > 0 ? `Offline, ${waiting} waiting to be sent` : "Offline",
      };
    case "joining":
      return { on: false, text: "Sending your request to join" };
    case "waiting":
      return { on: false, text: "Waiting for an admin to open the project and let this device in" };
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
export function StatusBar({
  lastChange,
  now,
  sync: projectSync,
}: {
  lastChange?: number | null;
  now: number;
  sync?: ProjectSyncView | null | undefined;
}) {
  const hello = useHello();
  const sync = syncText(projectSync, hello?.sync, now);
  return (
    <footer className={styles.statusbar}>
      <div className={styles.statusInner}>
        <span className={styles.statusItem}>
          <span className={`${styles.dot} ${styles.dotOn}`} aria-hidden="true" />
          {storageText(hello?.persistence)}
        </span>
        <span className={styles.statusItem}>
          <span className={`${styles.dot} ${sync.on ? styles.dotOn : ""}`} aria-hidden="true" />
          <span role="status" aria-live="polite" data-testid="sync-status">
            {sync.text}
          </span>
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
  sync,
}: {
  crumb?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  lastChange?: number | null;
  now: number;
  /** The project's sync on a project's screens; undefined elsewhere. */
  sync?: ProjectSyncView | null | undefined;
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
      <StatusBar lastChange={lastChange ?? null} now={now} sync={sync} />
    </div>
  );
}
