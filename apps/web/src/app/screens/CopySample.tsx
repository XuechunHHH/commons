// "Copy into a real project" on the sample's header: a confirm dialog, then
// the worker's copySample, then the new project's Brief with a short note.
// The note shows once, on the first Brief after this page made the copy.

import { useEffect, useState } from "react";
import { useClient } from "../api";
import { links, navigate } from "../router";
import { Button, Dialog, dialogActionsClass, Note } from "../ui/ui";
import styles from "./screens.module.css";

// The copies this page made and has not shown the note for yet.
const justCopied = new Set<string>();

/** The quiet button and its confirm dialog. */
export function CopySample() {
  const client = useClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copy = async () => {
    setBusy(true);
    setError(null);
    try {
      const { id } = await client.call("copySample", {});
      justCopied.add(id);
      setOpen(false);
      navigate({ name: "project", project: id, tab: "brief" });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div>
        <Button variant="quiet" size="small" onClick={() => setOpen(true)}>
          Copy into a real project
        </Button>
      </div>
      <Dialog open={open} title="Copy into a real project" onClose={() => setOpen(false)}>
        <p className={styles.muted}>
          Makes a project you own, with this story. You can invite teammates.
        </p>
        {error === null ? null : (
          <Note tone="error" title="The copy wasn't made">
            {error}
          </Note>
        )}
        <div className={dialogActionsClass}>
          <Button variant="quiet" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button variant="primary" onClick={copy} disabled={busy}>
            {busy ? "Copying" : "Make my copy"}
          </Button>
        </div>
      </Dialog>
    </>
  );
}

/** The note on a copy's first Brief: "This is your copy." */
export function CopiedNote({ project }: { project: string }) {
  const [shown] = useState(() => justCopied.has(project));
  useEffect(() => {
    justCopied.delete(project);
  }, [project]);
  if (!shown) {
    return null;
  }
  return (
    <Note title="This is your copy" announce>
      Invite a teammate from <a href={links.tab(project, "settings")}>Settings</a>.
    </Note>
  );
}
