// The landing page's entry. An old app address (a screen or an invite link
// at `/`) goes on to /app/ before anything renders, and so does one that
// arrives later as a fragment change (a pasted or clicked link), which the
// browser applies without reloading the page.

import "@fontsource-variable/newsreader/opsz.css";
import "../app/styles/global.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Landing } from "./Landing";
import { redirectOldRoute } from "./redirect";

window.addEventListener("hashchange", () => redirectOldRoute(window.location));

const root = document.getElementById("root");
if (!redirectOldRoute(window.location) && root !== null) {
  createRoot(root).render(
    <StrictMode>
      <Landing />
    </StrictMode>,
  );
}
