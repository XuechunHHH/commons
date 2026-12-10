// The site's 404 page: a calm note and the way back. The host serves it for
// any path the site doesn't have, instead of the landing page.

import "@fontsource-variable/newsreader/opsz.css";
import "../app/styles/global.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Mark } from "../app/ui/Mark";
import { APP_PATH } from "../shared/routes";
import styles from "./landing.module.css";
import { linkTarget } from "./links";

/** The 404 page. */
export function NotFound() {
  return (
    <div className={styles.page}>
      <header className={styles.top}>
        <a className={styles.wordmark} href="/" {...linkTarget("/")}>
          <Mark />
          Commons
        </a>
      </header>
      <main className={styles.hero}>
        <h1 className={styles.heading}>Nothing is at this address.</h1>
        <p className={styles.lede}>
          The link may be old, or cut short. Your projects are in the app, in this browser.
        </p>
        <div className={styles.actions}>
          <a className={styles.button} href={APP_PATH} {...linkTarget(APP_PATH)}>
            Open the app
          </a>
          <a className={styles.quiet} href="/" {...linkTarget("/")}>
            The Commons home page
          </a>
        </div>
      </main>
    </div>
  );
}

const root = document.getElementById("root");
if (root !== null) {
  createRoot(root).render(
    <StrictMode>
      <NotFound />
    </StrictMode>,
  );
}
