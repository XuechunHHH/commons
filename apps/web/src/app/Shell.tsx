// The frame every screen sits in: the top bar, the content, and the status bar.

import type { ReactNode } from "react";
import type { Persistence, ProjectSyncView, SyncSettings } from "../shared/protocol";
import { RELAY_BLOCKED_MESSAGE } from "../shared/relay";
import { LICENSES_PATH } from "../shared/site";
import { useHello } from "./api";
import styles from "./layout.module.css";
import { links } from "./router";
import { count, formatAgo } from "./ui/format";
import { Mark } from "./ui/Mark";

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

/** What the status bar says on the sample project, in place of storage and sync. */
export const SAMPLE_STATUS = "Sample project. Changes stay in this browser.";

/** Where a real project's data lives, and the warning when the browser may clear it. */
function storageText(persistence: Persistence | undefined): { warn: boolean; text: string } {
  return persistence === "refused"
    ? { warn: true, text: "Saved in this browser, which may clear it if space runs low" }
    : { warn: false, text: "Saved in this browser" };
}

/** The status bar: where data lives, sync state, and the last change. */
export function StatusBar({
  lastChange,
  now,
  sync: projectSync,
  sample = false,
}: {
  lastChange?: number | null;
  now: number;
  sync?: ProjectSyncView | null | undefined;
  /** On the sample project, one calm line replaces storage and sync. */
  sample?: boolean;
}) {
  const hello = useHello();
  const sync = syncText(projectSync, hello?.sync, now);
  const storage = storageText(hello?.persistence);
  return (
    <footer className={styles.statusbar}>
      <div className={styles.statusInner}>
        {sample ? (
          <span className={styles.statusItem}>
            <span className={styles.dot} aria-hidden="true" />
            {SAMPLE_STATUS}
          </span>
        ) : (
          <>
            <span className={styles.statusItem}>
              <span
                className={`${styles.dot} ${storage.warn ? styles.dotOn : ""}`}
                aria-hidden="true"
              />
              {storage.text}
            </span>
            <span className={styles.statusItem}>
              <span className={`${styles.dot} ${sync.on ? styles.dotOn : ""}`} aria-hidden="true" />
              <span role="status" aria-live="polite" data-testid="sync-status">
                {sync.text}
              </span>
            </span>
          </>
        )}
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
  sample = false,
}: {
  crumb?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  lastChange?: number | null;
  now: number;
  /** The project's sync on a project's screens; undefined elsewhere. */
  sync?: ProjectSyncView | null | undefined;
  /** Whether this is the sample project's screen. */
  sample?: boolean;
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
      <StatusBar lastChange={lastChange ?? null} now={now} sync={sync} sample={sample} />
    </div>
  );
}
