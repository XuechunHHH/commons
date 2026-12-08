// What an invite link opens. The link's secret was taken out of the address
// bar before anything ran (see joinLink.ts); here the person decides to join,
// and the worker fetches the invite from the relay, opens it with the secret,
// and opens the project. The secret is never shown, stored, or logged.

import { useEffect, useRef, useState } from "react";
import { useClient, useNow } from "../api";
import { forgetJoinLink, heldJoinLink, onJoinLink } from "../joinLink";
import { links, navigate } from "../router";
import { Shell } from "../Shell";
import { Button, ButtonLink, Note } from "../ui/ui";
import styles from "./screens.module.css";

/** The join screen. */
export function Join() {
  const now = useNow();
  const client = useClient();
  const [link, setLink] = useState(heldJoinLink);
  // The link on screen, and the one a running join redeems, for the listener below.
  const shown = useRef(link);
  const joining = useRef<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [state, setState] = useState<
    { state: "ready" } | { state: "joining" } | { state: "error"; message: string }
  >({ state: "ready" });
  // A second invite link opened while this screen shows replaces the first,
  // and the screen says so, since another page can change this tab's address.
  useEffect(
    () =>
      onJoinLink((next) => {
        if (joining.current !== null) {
          // A join is running: the new link waits, and shows once it settles.
          return;
        }
        if (shown.current !== null && shown.current !== next) {
          setChanged(true);
        }
        shown.current = next;
        setLink(next);
        setState({ state: "ready" });
      }),
    [],
  );
  const join = async () => {
    if (link === null) {
      return;
    }
    joining.current = link;
    setState({ state: "joining" });
    try {
      const { id } = await client.call("join", { link });
      joining.current = null;
      // Forget only the link this join used. A newer one stays held, and
      // opening #join again shows it.
      if (heldJoinLink() === link) {
        forgetJoinLink();
      }
      navigate({ name: "project", project: id, tab: "brief" });
    } catch (error) {
      joining.current = null;
      const held = heldJoinLink();
      if (held !== link && held !== null) {
        shown.current = held;
        setLink(held);
        setChanged(true);
        setState({ state: "ready" });
        return;
      }
      setState({ state: "error", message: error instanceof Error ? error.message : String(error) });
    }
  };
  return (
    <Shell now={now}>
      <div className={`${styles.stack} ${styles.column}`}>
        <section className={styles.section} style={{ gap: "var(--s-5)" }}>
          <h1>You were invited to a project</h1>
          {link === null ? (
            <Note title="Open the invite link again">
              This page no longer holds the link, so open the one your teammate sent you.
            </Note>
          ) : (
            <>
              <p className={styles.lede}>
                Joining copies the project's memory to this browser and keeps it in sync, encrypted,
                through the relay. Nobody signs up, and the relay can't read anything.
              </p>
              {changed ? (
                <Note title="This is a different invite link" announce>
                  This tab was opened again with another invite link. Join only if you expected one.
                </Note>
              ) : null}
              {state.state === "error" ? (
                <Note tone="error" title="This invite didn't work">
                  {state.message}
                </Note>
              ) : null}
              <div className={styles.formRow}>
                <Button variant="primary" onClick={join} disabled={state.state === "joining"}>
                  {state.state === "joining" ? "Joining" : "Join the project"}
                </Button>
                <ButtonLink href={links.home()} variant="quiet" onClick={forgetJoinLink}>
                  Not now
                </ButtonLink>
              </div>
              <p className={styles.muted} role="status" aria-live="polite">
                {state.state === "joining" ? "Fetching the invite from the relay." : null}
              </p>
            </>
          )}
        </section>
      </div>
    </Shell>
  );
}
