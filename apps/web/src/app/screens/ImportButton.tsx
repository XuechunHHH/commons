// Imports a project file. The file is read here and handed to the worker,
// which checks every event before it applies any.

import { type ChangeEvent, useId, useRef, useState } from "react";
import { useClient, useHello } from "../api";
import { navigate } from "../router";
import { count } from "../ui/format";
import { Button } from "../ui/ui";

/** A button that picks a project file: a sealed `.commons` to merge, or a plain `.commons.json`. */
export function ImportButton({ label = "Import" }: { label?: string }) {
  const client = useClient();
  const hello = useHello();
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file === undefined) {
      return;
    }
    const limit = hello?.limits.fileBytes;
    if (limit !== undefined && file.size > limit) {
      setMessage(`That file is larger than ${Math.round(limit / 2 ** 20)} MB.`);
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const result = await client.call("importProject", { bytes });
      setMessage(`Imported ${count(result.events, "event")}.`);
      navigate({ name: "project", project: result.id, tab: "brief" });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span style={{ display: "inline-grid", gap: 4 }}>
      <input
        ref={input}
        id={id}
        type="file"
        accept=".commons,.json,application/json"
        className="visually-hidden"
        tabIndex={-1}
        aria-label="Project file to import"
        onChange={onFile}
        data-testid="import-file"
      />
      <Button onClick={() => input.current?.click()} disabled={busy}>
        {busy ? "Importing" : label}
      </Button>
      <span
        role="status"
        aria-live="polite"
        style={{ fontSize: "var(--t-xs)", color: "var(--ink-3)" }}
      >
        {message}
      </span>
    </span>
  );
}
