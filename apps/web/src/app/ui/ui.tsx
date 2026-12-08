// The app's own primitives. No component library: every control is a native
// element with our tokens, so keyboard use, focus, and labels come built in.

import {
  type ButtonHTMLAttributes,
  type ReactNode,
  type Ref,
  useEffect,
  useId,
  useRef,
} from "react";
import type { SourceView } from "../../shared/protocol";
import styles from "./ui.module.css";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "quiet";
  size?: "normal" | "small";
  ref?: Ref<HTMLButtonElement>;
};

/** A button. Primary is the one accent action on a screen. */
export function Button({
  variant = "secondary",
  size = "normal",
  className,
  type = "button",
  ...rest
}: ButtonProps) {
  const classes = [styles.button, styles[variant], size === "small" ? styles.small : "", className]
    .filter(Boolean)
    .join(" ");
  return <button type={type} className={classes} {...rest} />;
}

/** A link styled as a button. */
export function ButtonLink({
  href,
  children,
  variant = "secondary",
  size = "normal",
  onClick,
}: {
  href: string;
  children: ReactNode;
  variant?: "primary" | "secondary" | "quiet";
  size?: "normal" | "small";
  onClick?: () => void;
}) {
  const classes = [styles.button, styles[variant], size === "small" ? styles.small : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <a className={classes} href={href} onClick={onClick}>
      {children}
    </a>
  );
}

type FieldProps = {
  label: string;
  hint?: string | undefined;
  error?: string | null | undefined;
  children: (props: { id: string; "aria-describedby"?: string }) => ReactNode;
};

/** A labelled field. The label, hint, and error are tied to the control by id. */
export function Field({ label, hint, error, children }: FieldProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const described = [hint ? hintId : "", error ? errorId : ""].filter(Boolean).join(" ");
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={id}>
        {label}
      </label>
      {children(described ? { id, "aria-describedby": described } : { id })}
      {hint ? (
        <p id={hintId} className={styles.hint}>
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The class name for text inputs, selects, and text areas. */
export const inputClass = styles.input;

/** A short label, such as a status. */
export function Tag({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: "neutral" | "accent" | "outline";
}) {
  const toneClass =
    tone === "accent" ? styles.tagAccent : tone === "outline" ? styles.tagOutline : "";
  return <span className={`${styles.tag} ${toneClass}`}>{children}</span>;
}

/** A calm note, for an explanation or a state that is not an error. */
export function Note({
  title,
  children,
  tone = "neutral",
  announce = false,
}: {
  title?: string;
  children?: ReactNode;
  tone?: "neutral" | "error";
  /** Announces a note that appears without a page change, as a polite status. */
  announce?: boolean;
}) {
  return (
    <div
      className={`${styles.note} ${tone === "error" ? styles.errorNote : ""}`}
      role={tone === "error" ? "alert" : announce ? "status" : undefined}
    >
      {title ? <p className={styles.noteTitle}>{title}</p> : null}
      {children ? <div>{children}</div> : null}
    </div>
  );
}

/** What a screen shows when it has nothing yet. */
export function Empty({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className={styles.empty}>
      <p className={styles.emptyTitle}>{title}</p>
      {children ? <p>{children}</p> : null}
      {action}
    </div>
  );
}

/** A loading placeholder in the shape of text. Never a blank screen. */
export function Skeleton({ lines = 4, label = "Loading" }: { lines?: number; label?: string }) {
  return (
    <div className={styles.skeleton} role="status" aria-live="polite" data-loading="">
      <span className="visually-hidden">{label}</span>
      {Array.from({ length: lines }, (_, index) => (
        <div
          // The lines are identical placeholders, so their index is their identity.
          // biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
          key={index}
          className={styles.skeletonLine}
          style={{ width: `${92 - ((index * 17) % 40)}%` }}
        />
      ))}
    </div>
  );
}

/**
 * A modal dialog on the native <dialog> element, which traps focus and
 * closes on Escape. The side placement is a panel along the right edge,
 * such as the board's item panel.
 */
export function Dialog({
  open,
  title,
  onClose,
  children,
  placement = "center",
  eyebrow,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  placement?: "center" | "side";
  /** A short line above the title, such as where the item comes from. */
  eyebrow?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) {
      return;
    }
    if (open && !dialog.open) {
      dialog.showModal?.();
      if (!dialog.open) {
        dialog.setAttribute("open", "");
      }
      // The browser focuses the first control, the Close button. A field
      // marked data-autofocus is where typing should start instead.
      dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    } else if (!open && dialog.open) {
      dialog.close?.();
      dialog.removeAttribute("open");
    }
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={`${styles.dialog} ${placement === "side" ? styles.side : ""}`}
      aria-labelledby={titleId}
      // A `close` event can arrive after the dialog was opened again (Escape,
      // then a quick `#/new`): only a dialog that is really closed reports it.
      onClose={() => {
        if (ref.current?.open !== true) {
          onClose();
        }
      }}
      onCancel={onClose}
    >
      {open ? (
        <div className={styles.dialogBody}>
          <div className={styles.dialogHead}>
            <div className={styles.dialogTitle}>
              {eyebrow}
              <h2 id={titleId}>{title}</h2>
            </div>
            <Button variant="quiet" size="small" onClick={onClose} aria-label="Close">
              Close
            </Button>
          </div>
          {children}
        </div>
      ) : null}
    </dialog>
  );
}

/** The class name for a dialog's row of actions. */
export const dialogActionsClass = styles.dialogActions;

// Sentence-case labels. A source of kind "other" is already a sentence, such
// as "Said by finance in the Nov 27 billing review", so it gets no label.
const SOURCE_KIND_LABELS: Record<string, string> = {
  file: "File",
  url: "Link",
  command: "Command",
};

/**
 * Whether a source ref is safe to render as a link: http or https, with no
 * user name or password, which can make a link look like another site's.
 */
export function isSafeLink(ref: string): boolean {
  try {
    const url = new URL(ref);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

/** How a link reads: its host and path, and "not secure" for plain http. */
export function linkText(ref: string): string {
  const url = new URL(ref);
  const path = `${url.pathname === "/" ? "" : url.pathname}${url.search}${url.hash}`;
  return `${url.host}${path}${url.protocol === "http:" ? " (not secure)" : ""}`;
}

/** A fact's sources. Only http and https links are clickable; commands read as code. */
export function Sources({ sources }: { sources: SourceView[] }) {
  return (
    <ul className={styles.sources} aria-label="Sources">
      {sources.map((source) => {
        const label = SOURCE_KIND_LABELS[source.kind];
        return (
          <li key={`${source.kind}:${source.ref}`} className={styles.source}>
            {label ? <span className={styles.sourceKind}>{label}</span> : null}
            {source.kind === "url" && isSafeLink(source.ref) ? (
              <a
                className={styles.sourceRef}
                href={source.ref}
                target="_blank"
                rel="noopener noreferrer"
              >
                {linkText(source.ref)}
              </a>
            ) : source.kind === "command" ? (
              <code className={styles.sourceCode}>{source.ref}</code>
            ) : (
              <span className={styles.sourceRef}>{source.ref}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
