// The live view of an agent's session: plan, thinking, tool calls, memory
// actions, permission cards, and the share digest. It is private to the
// person running the agent; the project keeps only facts, decisions, tasks,
// claims, and handoffs, never thinking or transcripts.

import { type FormEvent, useEffect, useReducer, useState } from "react";
import { connectDaemon, heldLiveSession, type LiveTarget, parseLiveLine } from "../agent/live";
import {
  ANSWERED_ELSEWHERE,
  answerPermission,
  EMPTY_SESSION,
  exampleSession,
  NOT_ANSWERED,
  reduceSession,
  type SessionItem,
  type SessionSource,
  type SessionState,
  type SessionUpdate,
  type ShareDigest,
  type StopReason,
  type ToolCall,
  type ToolKind,
} from "../agent/session";
import { useApi, useNow } from "../api";
import { AssistantPanel, SHARE_NOTE } from "../assistant/AssistantPanel";
import { latestAssistantSession } from "../assistant/source";
import { links } from "../router";
import { agentName, count } from "../ui/format";
import { Button, Field, inputClass, Note, Tag } from "../ui/ui";
import styles from "./agent.module.css";
import screens from "./screens.module.css";

const ICON_PATHS: Record<ToolKind | "memory" | "permission", string> = {
  read: "M4 5h10a3 3 0 0 1 3 3v11H7a3 3 0 0 1-3-3V5Zm3 11h10",
  edit: "M5 19l1-4L15 6l3 3-9 9-4 1Z",
  search: "M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14Zm5-2 4 4",
  execute: "M5 7l5 5-5 5M12 17h7",
  fetch: "M12 4v11m0 0-4-4m4 4 4-4M5 20h14",
  think: "M12 4a6 6 0 0 0-3 11v3h6v-3a6 6 0 0 0-3-11Z",
  other: "M6 12h12",
  memory: "M12 3l2.5 5.5L20 9l-4 4 1 6-5-3-5 3 1-6-4-4 5.5-.5L12 3Z",
  permission: "M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6l7-3Z",
};

function Icon({ kind, label }: { kind: keyof typeof ICON_PATHS; label: string }) {
  return (
    <svg className={styles.icon} viewBox="0 0 24 24" role="img" aria-label={label}>
      <path
        d={ICON_PATHS[kind]}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const STATUS_TEXT = {
  pending: "Pending",
  in_progress: "Running",
  completed: "Done",
  failed: "Failed",
} as const;

const REFUSED_TEXT = {
  rule: "Rejected by a rule",
  person: "Rejected",
  withdrawn: "Not run",
} as const;

/** The quiet card of a `check` call (LLD-14), linking to the first flagged decision. */
function CheckCard({
  check,
  project,
}: {
  check: NonNullable<ToolCall["check"]>;
  project: string | undefined;
}) {
  return (
    <li className={`${styles.row} ${styles.checkCard}`}>
      <div className={styles.rowHead}>
        <Icon kind="read" label="Check" />
        <span className={styles.rowTitle}>
          {check.flagged === 0
            ? `Checked ${count(check.decisions, "decision")}. All hold.`
            : `Checked ${count(check.decisions, "decision")}. ${check.flagged} to check.`}
        </span>
        {check.flagged > 0 && check.decision !== null && project !== undefined ? (
          <a href={links.check(project, check.decision)}>See why</a>
        ) : (
          <span />
        )}
      </div>
    </li>
  );
}

function Row({
  item,
  onAnswer,
  project,
}: {
  item: SessionItem;
  onAnswer: (request: string, option: string) => void;
  project?: string | undefined;
}) {
  if (item.kind === "turn") {
    return (
      <li className={styles.turn}>
        <span className={screens.muted}>You asked</span>
        <p className={styles.turnText}>{item.text}</p>
      </li>
    );
  }
  if (item.kind === "memory") {
    return (
      <li className={`${styles.row} ${styles.memory}`}>
        <div className={styles.rowHead}>
          <Icon kind="memory" label="Memory action" />
          <span className={styles.rowTitle}>{item.action.text}</span>
          {item.action.link ? <Tag tone="accent">{item.action.link.kind}</Tag> : <span />}
        </div>
      </li>
    );
  }
  if (item.kind === "notice") {
    return (
      <li className={styles.notice}>
        <span>{item.text}</span>
      </li>
    );
  }
  if (item.kind === "permission") {
    const answered =
      item.answer === null
        ? undefined
        : (item.request.options.find((option) => option.id === item.answer) ?? {
            id: item.answer,
            name:
              item.answer === NOT_ANSWERED
                ? "Not answered"
                : item.answer === ANSWERED_ELSEWHERE
                  ? "Answered elsewhere"
                  : "Closed",
          });
    return (
      // A question, such as whether to share, waits quietly: no accent, no default.
      <li className={`${styles.row} ${answered || item.request.neutral ? "" : styles.permission}`}>
        <div className={styles.rowHead}>
          <Icon
            kind="permission"
            label={item.request.neutral ? "Question" : "Permission request"}
          />
          <span className={styles.rowTitle}>{item.request.title}</span>
          {answered ? (
            <Tag>
              {item.by === "rule"
                ? "kind" in answered &&
                  (answered.kind === "reject_once" || answered.kind === "reject_always")
                  ? REFUSED_TEXT.rule
                  : `${answered.name}, by a rule`
                : answered.name}
            </Tag>
          ) : item.request.neutral ? (
            <Tag>Waiting for you</Tag>
          ) : (
            <Tag tone="accent">Needs you</Tag>
          )}
        </div>
        {item.request.detail === "" ? null : (
          <pre className={styles.terminal}>{item.request.detail}</pre>
        )}
        {answered || !item.request.truncated ? null : (
          <p className={styles.rowNote}>
            This request is longer than the page shows. Refuse it here, or read it whole in your
            terminal before you allow it there.
          </p>
        )}
        {answered ? null : (
          <fieldset className={styles.options}>
            <legend className="visually-hidden">{item.request.title}</legend>
            {(item.request.truncated
              ? // What the page can't show, it can't allow.
                item.request.options.filter(
                  (option) => option.kind !== "allow_once" && option.kind !== "allow_always",
                )
              : item.request.options
            ).map((option) => (
              <Button
                key={option.id}
                size="small"
                variant={
                  !item.request.neutral && option.kind === "allow_once" ? "primary" : "secondary"
                }
                onClick={() => onAnswer(item.request.id, option.id)}
              >
                {option.name}
              </Button>
            ))}
          </fieldset>
        )}
      </li>
    );
  }
  const { call } = item;
  if (call.check !== undefined && call.status === "completed") {
    return <CheckCard check={call.check} project={project} />;
  }
  return (
    <li className={styles.row}>
      <div className={styles.rowHead}>
        <Icon kind={call.kind} label={call.kind} />
        <span className={styles.rowTitle}>{call.title}</span>
        {call.refused !== undefined ? (
          // A refusal is the rules or the person working, not an error: a quiet tag.
          <Tag>{REFUSED_TEXT[call.refused]}</Tag>
        ) : (
          <Tag tone={call.status === "failed" ? "accent" : "neutral"}>
            {STATUS_TEXT[call.status]}
          </Tag>
        )}
      </div>
      {call.note === undefined ? null : <p className={styles.rowNote}>{call.note}</p>}
      {call.locations.map((location) => (
        <span key={`${location.path}:${location.line ?? ""}`} className={styles.location}>
          {location.path}
          {location.line === undefined ? "" : `:${location.line}`}
        </span>
      ))}
      {call.content.map((content) =>
        content.type === "terminal" ? (
          <pre key={content.command} className={styles.terminal}>
            $ {content.command}
            {"\n"}
            {content.output}
          </pre>
        ) : content.type === "diff" ? (
          <pre key={content.path} className={styles.diff}>
            {content.oldText.split("\n").map((line) => (
              <span key={`-${line}`} className={styles.removed}>
                − {line}
              </span>
            ))}
            {content.newText.split("\n").map((line) => (
              <span key={`+${line}`} className={styles.added}>
                + {line}
              </span>
            ))}
          </pre>
        ) : (
          <p key={content.text}>{content.text}</p>
        ),
      )}
    </li>
  );
}

/** The session view, for a session state. */
export function SessionView({
  state,
  running,
  live,
  onAnswer,
  onStop,
  shareNote,
  project,
}: {
  state: SessionState;
  running: boolean;
  live: boolean;
  onAnswer: (request: string, option: string) => void;
  onStop: () => void;
  /** Shown instead of the share buttons, for a session whose writes are already in the project. */
  shareNote?: string | undefined;
  /** The project the view is in, for links such as a `check` call's. */
  project?: string | undefined;
}) {
  const { digest } = state.stop ?? { digest: null };
  // A share question card says the digest and asks; the digest isn't shown again.
  // Only this turn's: an earlier turn's card never hides a later stop or error.
  const turnStart = state.items.map((item) => item.kind).lastIndexOf("turn");
  const asksToShare = state.items
    .slice(turnStart + 1)
    .some((item) => item.kind === "permission" && item.request.share);
  return (
    <div className={styles.view}>
      {state.plan.length > 0 ? (
        <section className={screens.panel} aria-labelledby="plan-title">
          <div className={screens.sectionHead}>
            <h2 id="plan-title" style={{ fontSize: "var(--t-lg)" }}>
              Plan
            </h2>
            {running ? (
              <Button size="small" onClick={onStop}>
                Stop
              </Button>
            ) : null}
          </div>
          <ol className={styles.plan}>
            {state.plan.map((entry) => (
              <li key={entry.content} className={styles.planStep} data-status={entry.status}>
                <span className={styles.check} aria-hidden="true" />
                <span className={styles.planText}>
                  {entry.content}
                  <span className="visually-hidden">, {entry.status.replace("_", " ")}</span>
                </span>
                <span className={screens.muted}>{entry.priority}</span>
              </li>
            ))}
          </ol>
        </section>
      ) : null}
      {state.thought ? (
        <details className={styles.thinking}>
          <summary>Thinking</summary>
          <p className={styles.thinkingText}>{state.thought}</p>
        </details>
      ) : null}
      <ol className={styles.timeline} aria-label="Tool calls and memory actions" aria-live="polite">
        {state.items.map((item) => (
          <Row
            key={`${item.kind}:${
              item.kind === "tool"
                ? item.call.id
                : item.kind === "memory"
                  ? item.action.id
                  : item.kind === "turn" || item.kind === "notice"
                    ? item.id
                    : item.request.id
            }`}
            item={item}
            onAnswer={onAnswer}
            project={project}
          />
        ))}
      </ol>
      {state.message ? <p className={screens.lede}>{state.message}</p> : null}
      {state.stop && digest && !asksToShare ? (
        <section className={styles.digest} aria-labelledby="digest-title">
          <p id="digest-title" className={styles.digestText}>
            {digestSentence(state.stop, digest, shareNote === undefined)}
          </p>
          {shareNote !== undefined ? (
            shareNote !== "" && digest.learned + digest.decided > 0 ? (
              <p className={screens.muted}>{shareNote}</p>
            ) : null
          ) : state.stop.reason === "end_turn" ? (
            <div className={styles.options}>
              {/* Secondary, so a card's or the assistant's button stays the one primary on the page. */}
              <Button disabled={!live}>Share with the project</Button>
              <Button disabled={!live}>Review first</Button>
            </div>
          ) : null}
          {!live ? (
            <p className={screens.muted}>
              This is a recorded example, so there is nothing to share.
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

const STOP_LEADS: Record<Exclude<StopReason, "end_turn" | "cancelled" | "error">, string> = {
  max_tokens: "The response hit the provider's length limit.",
  max_turn_requests: "Stopped at the step limit.",
  refusal: "The provider declined this request.",
};

/** What the digest says, for each way a turn can end. */
export function digestSentence(
  stop: { reason: StopReason; error?: string },
  digest: ShareDigest,
  offerShare: boolean,
): string {
  const total = digest.learned + digest.decided + digest.finished;
  const summary = `I learned ${count(digest.learned, "thing")}, made ${count(digest.decided, "decision")}, finished ${count(digest.finished, "task")}.`;
  switch (stop.reason) {
    case "end_turn":
      return `${summary}${offerShare ? " Share them with the project?" : ""}`;
    case "cancelled":
      return total === 0
        ? "Stopped before it recorded anything."
        : `Stopped. ${summary} That stays in this project.`;
    case "error":
      return `It stopped: ${stop.error ?? "something went wrong"}${total === 0 ? "" : ` ${summary}`}`;
    default:
      return `${STOP_LEADS[stop.reason]} ${summary}`;
  }
}

function useSession(source: SessionSource | null) {
  const [state, dispatch] = useReducer(
    (
      current: SessionState,
      action: { update: SessionUpdate } | { answer: [string, string] } | { set: SessionState },
    ) =>
      "set" in action
        ? action.set
        : "update" in action
          ? reduceSession(current, action.update)
          : answerPermission(current, action.answer[0], action.answer[1]),
    EMPTY_SESSION,
  );
  useEffect(() => {
    if (source === null) {
      return;
    }
    // A source that keeps its own view shows it again; the rest start empty.
    dispatch({ set: source.snapshot?.() ?? EMPTY_SESSION });
    const stop = source.start((update) => dispatch({ update }));
    for (const [request, option] of source.answers?.() ?? []) {
      dispatch({ answer: [request, option] });
    }
    return stop;
  }, [source]);
  return {
    state,
    answer: (request: string, option: string) => dispatch({ answer: [request, option] }),
  };
}

/** Connecting to `commons run` in a terminal: the person pastes the line it prints. */
function DaemonConnect({
  connect,
  onConnected,
}: {
  connect: (target: LiveTarget) => Promise<SessionSource>;
  onConnected: (source: SessionSource) => void;
}) {
  const [line, setLine] = useState("");
  const [state, setState] = useState<{ busy: boolean; error: string | null }>({
    busy: false,
    error: null,
  });
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const target = parseLiveLine(line);
    if (target === null) {
      setState({
        busy: false,
        error:
          'Paste the whole line that starts with "Live view:", with its port and pairing code.',
      });
      return;
    }
    setState({ busy: true, error: null });
    try {
      onConnected(await connect(target));
      setLine("");
      setState({ busy: false, error: null });
    } catch (error) {
      setState({ busy: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
  return (
    <section className={screens.panel} aria-labelledby="daemon-title">
      <h2 id="daemon-title" style={{ fontSize: "var(--t-lg)" }}>
        An agent in your terminal
      </h2>
      <p className={screens.muted}>
        In a terminal, run <code>commons run claude</code> (or codex). It prints a line like{" "}
        <code>Live view: ws://127.0.0.1:53124, pairing code ABCD2345</code>. Paste it here to watch
        that session and answer its questions. The page connects only to 127.0.0.1, on this
        computer.
      </p>
      <form className={screens.form} onSubmit={submit}>
        <Field label="Live view line" error={state.error}>
          {(props) => (
            <input
              {...props}
              className={inputClass}
              value={line}
              onChange={(event) => setLine(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </Field>
        <div>
          <Button type="submit" disabled={state.busy || line.trim() === ""}>
            {state.busy ? "Connecting" : "Connect"}
          </Button>
        </div>
      </form>
    </section>
  );
}

/** Says which project a terminal session works in, when it isn't the one on screen. */
function OtherProject({ project }: { project: string }) {
  // A stable now: a new one each render would make a new request each render.
  const now = useNow();
  const overview = useApi("overview", { now });
  if (overview.state !== "ready") {
    // Until the project list is read, the note can't say whether it is here.
    return <Note title="This session works in another project" />;
  }
  const known = overview.data.projects.find((candidate) => candidate.id === project);
  return (
    <Note title="This session works in another project">
      {known === undefined ? (
        "The agent writes to a project that isn't in this browser."
      ) : (
        <>
          The agent writes to {known.name}. <a href={links.tab(project, "agent")}>Watch it there</a>
          .
        </>
      )}
    </Note>
  );
}

/**
 * The agent screen. On a project it offers the built-in assistant (LLD-09),
 * a terminal agent through `commons run`, and the recorded example.
 */
export function Agent({
  project,
  makeExample = exampleSession,
  connect = connectDaemon,
}: {
  project?: string;
  makeExample?: () => SessionSource;
  connect?: (target: LiveTarget) => Promise<SessionSource>;
}) {
  // A turn still running, or finished, in this tab shows again when the
  // person comes back, and so does a terminal session.
  // A connected terminal session comes first; a stopped assistant turn
  // must not hide it.
  const [source, setSource] = useState<SessionSource | null>(() => {
    const assistant = project === undefined ? null : latestAssistantSession(project);
    // A running assistant turn stays on screen; otherwise a connected
    // terminal session comes before a stopped assistant turn.
    return assistant?.running?.() === true ? assistant : (heldLiveSession() ?? assistant);
  });
  const { state, answer } = useSession(source);
  const terminal = source?.daemon === true;
  const ended = state.session?.ended === true;
  // Before a terminal session's first prompt, nothing is running yet.
  const running =
    source !== null &&
    state.stop === null &&
    (!terminal || state.items.some((item) => item.kind === "turn"));
  const [confirming, setConfirming] = useState(false);
  // A terminal session held while another source shows: say so, and count
  // what waits for an answer there, so nothing waits unseen.
  const held = heldLiveSession();
  const [heldWaiting, setHeldWaiting] = useState(0);
  useEffect(() => {
    if (held === null || held === source) {
      return;
    }
    const count = () =>
      setHeldWaiting(
        (held.snapshot?.().items ?? []).filter(
          (item) => item.kind === "permission" && item.answer === null,
        ).length,
      );
    count();
    return held.start(count);
  }, [held, source]);
  const playExample = () => {
    if (terminal && !ended) {
      setConfirming(true);
      return;
    }
    setSource(makeExample());
  };
  const label =
    terminal && state.session !== undefined
      ? ended
        ? `${agentName(state.session.agent)} in your terminal: the connection closed.`
        : `Live: ${agentName(state.session.agent)} in your terminal.`
      : (source?.label ?? "");
  const assistant =
    project === undefined ? null : (
      <AssistantPanel
        // One key in both places it can render, so moving it keeps what was typed.
        key="assistant"
        project={project}
        running={running && source?.live === true}
        onStart={(next) => {
          setConfirming(false);
          setSource(next);
        }}
      />
    );
  const disconnect = () => {
    source?.close?.();
    setConfirming(false);
    setSource(null);
  };
  // A recorded example plays right under the button that starts it.
  const example = source !== null && source.live !== true && !terminal;
  const session =
    source === null ? null : (
      <>
        <div className={styles.banner}>
          <span>{label}</span>
          <span className={styles.bannerActions}>
            {running && source.live ? (
              <Button size="small" onClick={() => source.cancel()}>
                Stop
              </Button>
            ) : null}
            {!running && !confirming ? (
              <Button size="small" variant="quiet" onClick={playExample}>
                {source.live ? "Play a recorded example" : "Play again"}
              </Button>
            ) : null}
            {terminal && !ended ? (
              <Button size="small" onClick={disconnect}>
                Disconnect
              </Button>
            ) : null}
          </span>
        </div>
        {confirming ? (
          <Note title="Disconnect from your terminal?" announce>
            The example replaces this session on the page. The agent keeps running in your terminal,
            and you can connect again with its newest Live view line.
            <div className={styles.options}>
              <Button
                size="small"
                onClick={() => {
                  source.close?.();
                  setConfirming(false);
                  setSource(makeExample());
                }}
              >
                Disconnect and play the example
              </Button>
              <Button size="small" variant="quiet" onClick={() => setConfirming(false)}>
                Keep watching
              </Button>
            </div>
          </Note>
        ) : null}
        {terminal &&
        state.session !== undefined &&
        project !== undefined &&
        state.session.project !== project ? (
          <OtherProject project={state.session.project} />
        ) : null}
        <SessionView
          state={state}
          running={running}
          live={source.live}
          onAnswer={(request, option) => {
            // A card shows its answer only once the answer could be sent.
            if (source.respond(request, option) !== false) {
              answer(request, option);
            }
          }}
          onStop={() => source.cancel()}
          shareNote={source.shareNote ?? (source.live ? SHARE_NOTE : undefined)}
          project={project}
        />
      </>
    );
  return (
    <div className={`${screens.stack} ${screens.column}`} style={{ gap: "var(--s-6)" }}>
      <section className={screens.section} style={{ gap: "var(--s-3)" }}>
        <h2>Watch an agent work</h2>
        <p className={screens.muted}>
          The live view stays on your devices. The project keeps only what an agent records. It
          never keeps thinking or transcripts.
        </p>
        {source === null ? (
          <div>
            <Button variant="primary" onClick={() => setSource(makeExample())}>
              Play a recorded example
            </Button>
          </div>
        ) : null}
      </section>
      {example ? session : null}
      {project === undefined || (terminal && !ended) ? null : assistant}
      {held !== null && held !== source ? (
        <Note
          title={
            heldWaiting > 0
              ? `${count(heldWaiting, "question")} waiting in your terminal`
              : "Your terminal session is still connected"
          }
          announce
        >
          <Button
            size="small"
            onClick={() => {
              setConfirming(false);
              setSource(held);
            }}
          >
            Show it
          </Button>
        </Note>
      ) : null}
      {terminal && !ended ? null : (
        <DaemonConnect
          connect={connect}
          onConnected={(next) => {
            setConfirming(false);
            setSource(next);
          }}
        />
      )}
      {example ? null : session}
      {/* While a terminal session is live, it comes first and the assistant after. */}
      {terminal && !ended ? assistant : null}
    </div>
  );
}
