// The page entry: takes an invite link's secret out of the address bar, asks
// the browser to keep this site's storage, connects to the worker that owns
// the stores, and renders the app.

// First: imports run in order, so this one clears an invite link's secret
// from the address bar before any other module runs.
import "./app/scrubJoinLink";
import "@fontsource-variable/newsreader/opsz.css";
import "./app/styles/global.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { connect } from "./app/client";

const client = connect({
  createWorker: () =>
    new Worker(new URL("./worker/worker.ts", import.meta.url), { type: "module", name: "commons" }),
  // `persist()` is only exposed to windows, so the owning tab asks before the
  // worker starts. A refusal is shown in the status bar.
  onOwner: async () => {
    try {
      if ((await navigator.storage?.persisted?.()) === false) {
        await navigator.storage.persist();
      }
    } catch {
      // The status bar reports whatever the worker finds.
    }
  },
});

const root = document.getElementById("root");
if (root !== null) {
  createRoot(root).render(
    <StrictMode>
      <App client={client} />
    </StrictMode>,
  );
}
