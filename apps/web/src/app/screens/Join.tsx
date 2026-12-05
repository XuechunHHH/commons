// What an invite link opens. Joining needs the relay, which this build does
// not have, so the screen says so instead of pretending to join. The secret
// in the link's fragment is never read here, sent anywhere, or logged.

import { useEffect } from "react";
import { useNow } from "../api";
import { links } from "../router";
import { Shell } from "../Shell";
import { ButtonLink, Note } from "../ui/ui";
import styles from "./screens.module.css";

/** The join screen. */
export function Join() {
  const now = useNow();
  // Take the invite fragment out of the address bar and this history entry
  // at once, so the secret it will carry (LLD-04) never lingers in history.
  useEffect(() => {
    history.replaceState(null, "", `${location.pathname}${location.search}#join`);
  }, []);
  return (
    <Shell now={now}>
      <div className={`${styles.stack} ${styles.column}`}>
        <section className={styles.section} style={{ gap: "var(--s-4)" }}>
          <h1>You were invited to a project</h1>
          <Note title="Joining isn't available in this build">
            Invites need the relay that carries encrypted changes between teammates, and this build
            doesn't include it yet. Ask your teammate to export the project and send you the file.
          </Note>
          <div>
            <ButtonLink href={links.home()} variant="primary">
              Go to your projects
            </ButtonLink>
          </div>
        </section>
      </div>
    </Shell>
  );
}
