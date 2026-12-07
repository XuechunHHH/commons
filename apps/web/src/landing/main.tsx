// The landing page's entry. Its first import sends an old app address or an
// invite link on to /app/ before any other module runs.

// First: imports run in order, and this side-effect import must come first.
import "./redirectFirst";
import "@fontsource-variable/newsreader/opsz.css";
import "../app/styles/global.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Landing } from "./Landing";
import { isLeaving } from "./redirect";

const root = document.getElementById("root");
if (!isLeaving() && root !== null) {
  createRoot(root).render(
    <StrictMode>
      <Landing />
    </StrictMode>,
  );
}
