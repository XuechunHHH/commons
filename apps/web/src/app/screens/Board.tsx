// The board, the milestones, and the item panel (LLD-11): one view of the
// work the memory knows about, from every source. Commons tasks move here,
// by drag or from a card's menu. Items imported from GitHub and Notion are
// read, never changed: each one links to its page, where it is managed.

import type { TaskStatus } from "@commons/core";
import { BOARD_COLUMNS, type BoardColumn, ORIGINS, type Origin } from "@commons/core/sources";
import { type DragEvent, useEffect, useId, useRef, useState } from "react";
import type { BoardCardView, BoardItemDetail, BoardView, LinkedItem } from "../../shared/protocol";
import { useApi, useClient, useNow } from "../api";
import { type BoardQuery, boardHref, boardQuery, links, useLocationHash } from "../router";
import { byline, COLUMN_LABELS, count, formatDay, formatTime, STATUS_LABELS } from "../ui/format";
import { ORIGIN_NAMES, SourceMark } from "../ui/SourceMark";
import { Dialog, Empty, isSafeLink, Note, Skeleton, Tag } from "../ui/ui";
import board from "./board.module.css";
import { Fact } from "./Chain";
import chainStyles from "./chain.module.css";
import styles from "./screens.module.css";
import { TaskControls } from "./Work";

/** The status a Commons task gets when it moves to a column. Closed is for imported items only. */
export const COLUMN_STATUSES: Partial<Record<BoardColumn, TaskStatus>> = {
  todo: "todo",
  doing: "doing",
  done: "done",
};

/** How many cards a column shows before "Show more", and how many more each click shows. */
export const COLUMN_PAGE = 200;

/** Whether a card passes the board's filters. */
export function matches(card: BoardCardView, query: BoardQuery): boolean {
  return (
    (query.source === null ||
      card.origin === query.source ||
      card.linked?.origin === query.source) &&
    (query.in === null || card.container === query.in || card.linked?.container === query.in) &&
    (query.assignee === null ||
      card.assignees.includes(query.assignee) ||
      card.claims.some((claim) => claim.member.name === query.assignee)) &&
    (query.label === null || card.labels.includes(query.label))
  );
}

/** Whether any filter is set. */
function filtered(query: BoardQuery): boolean {
  return (
    query.source !== null || query.in !== null || query.assignee !== null || query.label !== null
  );
}

/** A due date such as "2026-12-18" as "Dec 18", or as given when it is in another form. */
export function formatDue(due: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(due);
  return match === null
    ? due
    : formatDay(new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime());
}

/** Every origin the cards come from, a task's linked item included. */
function cardOrigins(cards: BoardCardView[]): Set<string> {
  return new Set(
    cards.flatMap((card) =>
      card.linked === null ? [card.origin] : [card.origin, card.linked.origin],
    ),
  );
}

/** Cards and Milestones, the two views under the Board tab. */
function ViewSwitch({ project, current }: { project: string; current: "board" | "milestones" }) {
  return (
    <nav aria-label="Board views">
      <ul className={board.switch}>
        <li>
          <a
            className={board.switchLink}
            href={links.board(project)}
            aria-current={current === "board" ? "page" : undefined}
          >
            Cards
          </a>
        </li>
        <li>
          <a
            className={board.switchLink}
            href={links.milestones(project)}
            aria-current={current === "milestones" ? "page" : undefined}
          >
            Milestones
          </a>
        </li>
      </ul>
    </nav>
  );
}

/** Changes the board's address: filters replace the entry, an opened item adds one. */
function useBoardQuery(project: string) {
  const hash = useLocationHash();
  const query = boardQuery(hash);
  const set = (change: Partial<BoardQuery>, mode: "push" | "replace" = "replace") => {
    const next = boardHref(project, { ...query, ...change });
    if (mode === "push") {
      window.location.hash = next;
    } else {
      window.location.replace(next);
    }
  };
  return { query, set };
}

function FilterSelect({
  label,
  value,
  all,
  options,
  onChange,
}: {
  label: string;
  value: string | null;
  all: string;
  options: { value: string; label: string }[];
  onChange: (value: string | null) => void;
}) {
  const id = useId();
  // A value from the address that no card has still shows, so the filter says what it hides.
  const shown =
    value !== null && !options.some((option) => option.value === value)
      ? [...options, { value, label: value }]
      : options;
  return (
    <div className={board.filter}>
      <label className={board.filterLabel} htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className={board.filterSelect}
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value === "" ? null : event.target.value)}
      >
        <option value="">{all}</option>
        {shown.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function Filters({
  view,
  query,
  set,
}: {
  view: BoardView;
  query: BoardQuery;
  set: (change: Partial<BoardQuery>) => void;
}) {
  const sorted = (values: Iterable<string>) =>
    [...new Set(values)]
      .sort((a, b) => a.localeCompare(b))
      .map((value) => ({ value, label: value }));
  const origins = cardOrigins(view.cards);
  return (
    <fieldset className={board.filters}>
      <legend className="visually-hidden">Filter the board</legend>
      <FilterSelect
        label="Source"
        value={query.source}
        all="Every source"
        options={ORIGINS.filter((origin) => origins.has(origin)).map((origin) => ({
          value: origin,
          label: ORIGIN_NAMES[origin],
        }))}
        onChange={(source) => set({ source })}
      />
      <FilterSelect
        label="Milestone or work item"
        value={query.in}
        all="All of them"
        options={view.containers.map((container) => ({
          value: container.id,
          label: `${container.title} (${ORIGIN_NAMES[container.origin]})`,
        }))}
        onChange={(value) => set({ in: value })}
      />
      <FilterSelect
        label="Assignee"
        value={query.assignee}
        all="Anyone"
        options={sorted(
          view.cards.flatMap((card) => [
            ...card.assignees,
            ...card.claims.map((claim) => claim.member.name),
          ]),
        )}
        onChange={(assignee) => set({ assignee })}
      />
      <FilterSelect
        label="Label"
        value={query.label}
        all="Any label"
        options={sorted(view.cards.flatMap((card) => card.labels))}
        onChange={(label) => set({ label })}
      />
    </fieldset>
  );
}

/** A card's menu: where a task can move, or where an imported item is changed. */
function CardMenu({
  card,
  column,
  onMove,
}: {
  card: BoardCardView;
  column: BoardColumn;
  onMove: (to: BoardColumn) => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const menuId = useId();
  useEffect(() => {
    if (!open) {
      return;
    }
    list.current?.querySelector<HTMLElement>("a, button")?.focus();
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!list.current?.contains(target) && !button.current?.contains(target)) {
        setOpen(false);
      }
    };
    // Escape closes the menu and puts focus back on its button.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const system = card.origin === "commons" ? null : ORIGIN_NAMES[card.origin];
  const linkedUrl =
    card.linked !== null && card.linked.url !== null && isSafeLink(card.linked.url)
      ? card.linked.url
      : null;
  if (card.status === null && (card.url === null || !isSafeLink(card.url))) {
    return null;
  }
  return (
    <div className={board.menu}>
      <button
        ref={button}
        data-card-menu={card.id}
        type="button"
        className={board.menuButton}
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={`Actions for ${card.title}`}
        onClick={() => setOpen(!open)}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" className={board.menuIcon}>
          <circle cx="3.5" cy="8" r="1.25" fill="currentColor" />
          <circle cx="8" cy="8" r="1.25" fill="currentColor" />
          <circle cx="12.5" cy="8" r="1.25" fill="currentColor" />
        </svg>
      </button>
      {open ? (
        <ul ref={list} id={menuId} className={board.menuList}>
          {card.status !== null ? (
            <>
              {BOARD_COLUMNS.filter((to) => to !== column && COLUMN_STATUSES[to] !== undefined).map(
                (to) => (
                  <li key={to}>
                    <button
                      type="button"
                      className={board.menuItem}
                      onClick={() => {
                        close();
                        onMove(to);
                      }}
                    >
                      Move to {COLUMN_LABELS[to]}
                    </button>
                  </li>
                ),
              )}
              {linkedUrl !== null && card.linked !== null ? (
                <li>
                  <a
                    className={board.menuItem}
                    href={linkedUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => setOpen(false)}
                  >
                    Change it on {ORIGIN_NAMES[card.linked.origin]}
                  </a>
                </li>
              ) : null}
            </>
          ) : card.url !== null && isSafeLink(card.url) ? (
            <li>
              <a
                className={board.menuItem}
                href={card.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setOpen(false)}
              >
                Change it on {system}
              </a>
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}

/** The mark on a card that an open proposed update targets (LLD-12). */
const UPDATE_PROPOSED = "Update proposed";

// The source's own word for an item's state, when it says more than the column does.
const PLAIN_STATES = new Set(["open", "closed", "done"]);

/** "merged" as "Merged", so states from every source read alike. */
function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const AND_LIST = new Intl.ListFormat("en", { type: "conjunction" });

function telling(card: BoardCardView, column: BoardColumn): boolean {
  if (card.origin === "commons" || card.state === null) {
    return false;
  }
  const state = card.state.toLowerCase();
  return !PLAIN_STATES.has(state) && state !== COLUMN_LABELS[column].toLowerCase();
}

// Source states that agree with a finished column.
const FINISHED_STATES = new Set(["closed", "done", "merged", "complete", "completed"]);

/**
 * What a task's linked item says, when it disagrees with the task's column,
 * such as "Open on GitHub" for a done task. Null when the two agree.
 */
export function linkedStateNote(card: BoardCardView): string | null {
  const state = card.linked?.state?.trim();
  if (card.linked === null || state === undefined || state === "") {
    return null;
  }
  const word = state.toLowerCase();
  const finished = card.column === "done" || card.column === "closed";
  if (word === COLUMN_LABELS[card.column].toLowerCase() || finished === FINISHED_STATES.has(word)) {
    return null;
  }
  return `${sentenceCase(state)} on ${ORIGIN_NAMES[card.linked.origin]}`;
}

function CardMeta({ card }: { card: BoardCardView }) {
  const people = [
    ...card.claims.map((claim) => byline(claim.member, claim.agent)),
    ...card.assignees,
  ];
  const memory = [
    card.decisions > 0 ? count(card.decisions, "decision") : "",
    card.facts > 0 ? count(card.facts, "fact") : "",
  ].filter(Boolean);
  if (people.length === 0 && memory.length === 0) {
    return null;
  }
  return (
    <span className={board.cardMeta}>
      {people.length > 0 ? <span>{people.join(", ")}</span> : null}
      {memory.length > 0 ? <span className={board.memory}>{memory.join(", ")}</span> : null}
    </span>
  );
}

/** A card's source chips: its own, then the item a task links to, if any. */
function CardMarks({ card }: { card: BoardCardView }) {
  if (card.linked === null) {
    return <SourceMark origin={card.origin} type={card.type} number={card.number} />;
  }
  return (
    <span className={board.marks}>
      <SourceMark origin={card.origin} type={card.type} number={card.number} />
      <SourceMark origin={card.linked.origin} type={card.linked.type} number={card.linked.number} />
    </span>
  );
}

function Card({
  project,
  card,
  column,
  query,
  onMove,
  onDrag,
}: {
  project: string;
  card: BoardCardView;
  column: BoardColumn;
  query: BoardQuery;
  onMove: (card: BoardCardView, to: BoardColumn) => void;
  onDrag: (card: BoardCardView | null) => void;
}) {
  const movable = card.status !== null;
  return (
    <li
      className={board.card}
      draggable={movable}
      data-movable={movable ? "" : undefined}
      onDragStart={
        movable
          ? (event: DragEvent) => {
              event.dataTransfer.setData("text/plain", card.id);
              event.dataTransfer.effectAllowed = "move";
              onDrag(card);
            }
          : undefined
      }
      onDragEnd={movable ? () => onDrag(null) : undefined}
    >
      <div className={board.cardHead}>
        <CardMarks card={card} />
        <CardMenu card={card} column={column} onMove={(to) => onMove(card, to)} />
      </div>
      <a className={board.cardTitle} href={boardHref(project, { ...query, item: card.id })}>
        {card.title}
      </a>
      {telling(card, column) ? (
        <span className={board.state}>{sentenceCase(card.state ?? "")}</span>
      ) : card.state === "blocked" ? (
        <span className={board.state}>{STATUS_LABELS.blocked}</span>
      ) : null}
      {linkedStateNote(card) !== null ? (
        <span className={board.state}>{linkedStateNote(card)}</span>
      ) : null}
      {card.proposed ? <span className={board.proposed}>{UPDATE_PROPOSED}</span> : null}
      {card.labels.length > 0 ? (
        <span className={board.labels}>
          {card.labels.map((label) => (
            <Tag key={label} tone="outline">
              {label}
            </Tag>
          ))}
        </span>
      ) : null}
      <CardMeta card={card} />
    </li>
  );
}

function Column({
  project,
  phoneHidden,
  column,
  cards,
  query,
  dragging,
  onMove,
  onDrag,
}: {
  project: string;
  /** Whether a phone, which shows one column at a time, hides this one. */
  phoneHidden: boolean;
  column: BoardColumn;
  cards: BoardCardView[];
  query: BoardQuery;
  dragging: BoardCardView | null;
  onMove: (card: BoardCardView, to: BoardColumn) => void;
  onDrag: (card: BoardCardView | null) => void;
}) {
  const [limit, setLimit] = useState(COLUMN_PAGE);
  const [folded, setFolded] = useState(column === "closed");
  const [over, setOver] = useState(false);
  const titleId = useId();
  const accepts = dragging !== null && COLUMN_STATUSES[column] !== undefined;
  return (
    <section
      className={board.column}
      aria-labelledby={titleId}
      data-phone-hidden={phoneHidden ? "" : undefined}
      data-over={over && accepts ? "" : undefined}
      onDragOver={(event) => {
        if (accepts) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setOver(true);
        }
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setOver(false);
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        setOver(false);
        if (accepts && dragging !== null) {
          onMove(dragging, column);
        }
        onDrag(null);
      }}
    >
      <div className={board.columnHead}>
        <h2 id={titleId} className={board.columnTitle}>
          {COLUMN_LABELS[column]}
        </h2>
        <span className={board.columnCount}>{cards.length}</span>
      </div>
      {folded ? (
        <button
          type="button"
          className={board.unfold}
          aria-expanded={false}
          onClick={() => setFolded(false)}
        >
          {cards.length === 0 ? "Nothing closed" : `Show ${count(cards.length, "closed item")}`}
        </button>
      ) : (
        <>
          {cards.length === 0 ? <p className={board.none}>Nothing here.</p> : null}
          <ul className={board.cards} aria-labelledby={titleId}>
            {cards.slice(0, limit).map((card) => (
              <Card
                key={card.id}
                project={project}
                card={card}
                column={column}
                query={query}
                onMove={onMove}
                onDrag={onDrag}
              />
            ))}
          </ul>
          {cards.length > limit ? (
            <button
              type="button"
              className={board.unfold}
              onClick={() => setLimit(limit + COLUMN_PAGE)}
            >
              Show more ({cards.length - limit} left)
            </button>
          ) : null}
          {column === "closed" ? (
            <button
              type="button"
              className={board.fold}
              aria-expanded={true}
              onClick={() => setFolded(true)}
            >
              Hide closed items
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}

/** The board's content, for a loaded board. */
export function BoardScreen({ project, view }: { project: string; view: BoardView }) {
  const client = useClient();
  const { query, set } = useBoardQuery(project);
  const [dragging, setDragging] = useState<BoardCardView | null>(null);
  // A move shows at once, until the board reloads with it.
  const [moved, setMoved] = useState<Record<string, BoardColumn>>({});
  const [said, setSaid] = useState("");
  // A moved card mounts again in its new column, so focus goes back to its menu button there.
  const [refocus, setRefocus] = useState<string | null>(null);
  // On a phone the board shows one column at a time.
  const [phoneColumn, setPhoneColumn] = useState<BoardColumn>(BOARD_COLUMNS[0]);
  const [error, setError] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new board replaces the moves it now shows
  useEffect(() => setMoved({}), [view]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs after each move re-renders the board
  useEffect(() => {
    if (refocus === null) {
      return;
    }
    const target = [...document.querySelectorAll<HTMLElement>("[data-card-menu]")].find(
      (element) => element.dataset.cardMenu === refocus,
    );
    target?.focus();
    setRefocus(null);
  }, [refocus, moved]);
  const move = async (card: BoardCardView, to: BoardColumn) => {
    const status = COLUMN_STATUSES[to];
    const from = moved[card.id] ?? card.column;
    if (card.status === null || status === undefined || from === to) {
      return;
    }
    setError(null);
    setMoved((current) => ({ ...current, [card.id]: to }));
    setRefocus(card.id);
    setPhoneColumn(to);
    try {
      await client.call("setTaskStatus", { project, task: card.id, status, note: null });
      setSaid(`Moved ${card.title} to ${COLUMN_LABELS[to]}.`);
    } catch (failure) {
      setMoved((current) => ({ ...current, [card.id]: from }));
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  const shown = view.cards
    .filter((card) => matches(card, query))
    .map((card) => {
      const column = moved[card.id];
      return column === undefined ? card : { ...card, column };
    });
  const origins = cardOrigins(view.cards);
  return (
    <div className={board.page}>
      {/* One toolbar: the view switch, the filters, and the count on the right. */}
      <div className={board.toolbar}>
        <ViewSwitch project={project} current="board" />
        {view.cards.length === 0 ? null : (
          <>
            <Filters view={view} query={query} set={set} />
            {filtered(query) ? (
              <button
                type="button"
                className={board.clear}
                onClick={() => set({ source: null, in: null, assignee: null, label: null })}
              >
                Clear filters
              </button>
            ) : null}
          </>
        )}
        <p className={board.count}>
          {count(shown.length, "card")}
          {filtered(query) ? ` of ${view.cards.length}` : ""}, from{" "}
          {AND_LIST.format(
            ORIGINS.filter((origin) => origins.has(origin)).map((origin) => ORIGIN_NAMES[origin]),
          ) || "no source yet"}
        </p>
      </div>
      {view.cards.length === 0 ? (
        <Empty title="Nothing on the board yet">Tasks and imported issues show here.</Empty>
      ) : (
        <>
          <p className="visually-hidden" role="status">
            {said}
          </p>
          {error !== null ? <Note tone="error">{error}</Note> : null}
          {shown.length === 0 ? (
            <p className={styles.muted}>No cards match these filters.</p>
          ) : null}
          <fieldset className={board.phoneSwitch}>
            <legend className="visually-hidden">Column to show</legend>
            {BOARD_COLUMNS.map((column) => (
              <button
                key={column}
                type="button"
                className={board.phoneSegment}
                aria-pressed={phoneColumn === column}
                onClick={() => setPhoneColumn(column)}
              >
                {COLUMN_LABELS[column]}{" "}
                <span className={board.phoneCount}>
                  {shown.filter((card) => card.column === column).length}
                </span>
              </button>
            ))}
          </fieldset>
          <div className={board.columns}>
            {BOARD_COLUMNS.map((column) => (
              <Column
                key={column}
                project={project}
                phoneHidden={column !== phoneColumn}
                column={column}
                cards={shown.filter((card) => card.column === column)}
                query={query}
                dragging={dragging}
                onMove={move}
                onDrag={setDragging}
              />
            ))}
          </div>
        </>
      )}
      <ItemPanel
        project={project}
        id={query.item}
        onClose={() => set({ item: null })}
        hrefOf={(id) => boardHref(project, { ...query, item: id })}
      />
    </div>
  );
}

function LinkedList({
  title,
  items,
  hrefOf,
}: {
  title: string;
  items: LinkedItem[];
  hrefOf: (id: string) => string;
}) {
  if (items.length === 0) {
    return null;
  }
  return (
    <section className={board.knows} aria-label={title}>
      <h4 className={board.knowsTitle}>{title}</h4>
      <ul className={board.linked}>
        {items.map((item) => (
          <li key={item.id} className={board.linkedItem}>
            <SourceMark origin={item.origin} type={item.type} number={item.number} />
            <a href={hrefOf(item.id)}>{item.title}</a>
            <span className={board.linkedColumn}>{COLUMN_LABELS[item.column]}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** "What the memory knows": what links to this item, in the memory and between sources. */
function MemoryKnows({
  project,
  detail,
  hrefOf,
}: {
  project: string;
  detail: BoardItemDetail;
  hrefOf: (id: string) => string;
}) {
  const task = detail.task !== null;
  const titleId = useId();
  const empty =
    detail.decisions.length === 0 &&
    detail.facts.length === 0 &&
    detail.claims.length === 0 &&
    detail.handoffs.length === 0 &&
    detail.links.length === 0 &&
    detail.referredBy.length === 0;
  return (
    <section className={board.memorySection} aria-labelledby={titleId}>
      <h3 id={titleId} className={board.memoryTitle}>
        What the memory knows
      </h3>
      {empty ? <p className={styles.muted}>Nothing cites it yet.</p> : null}
      {detail.decisions.length > 0 ? (
        <section className={board.knows} aria-label="Decisions based on it">
          <h4 className={board.knowsTitle}>Decisions based on it</h4>
          <ul className={board.decisions}>
            {detail.decisions.map((decision) => (
              <li key={decision.id} className={board.decision}>
                <a className={board.decisionChoice} href={links.decision(project, decision.id)}>
                  {decision.choice}
                </a>
                <span className={styles.muted}>
                  {byline(decision.author, decision.agent)} · {formatDay(decision.at)}
                  {decision.current ? "" : " · Replaced"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {detail.facts.length > 0 ? (
        <section
          className={board.knows}
          aria-label={task ? "Facts learned while doing it" : "Facts that cite it"}
        >
          <h4 className={board.knowsTitle}>
            {task ? "Facts learned while doing it" : "Facts that cite it"}
          </h4>
          <ul className={chainStyles.facts}>
            {detail.facts.map((fact) => (
              <Fact key={fact.id} fact={fact} />
            ))}
          </ul>
        </section>
      ) : null}
      {detail.claims.length > 0 ? (
        <section className={board.knows} aria-label="Claims">
          <h4 className={board.knowsTitle}>Claims</h4>
          <ul className={styles.list}>
            {detail.claims.map((claim) => (
              <li key={claim.id} className={styles.row}>
                <span>{byline(claim.member, claim.agent)}</span>
                <span className={styles.muted}>
                  {claim.live
                    ? `Until ${formatTime(claim.until)}`
                    : `Ended, ${formatDay(claim.at)}`}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {detail.handoffs.length > 0 ? (
        <section className={board.knows} aria-label="Handoffs">
          <h4 className={board.knowsTitle}>Handoffs</h4>
          <ul className={board.handoffs}>
            {detail.handoffs.map((handoff) => (
              <li key={handoff.id} className={board.handoff}>
                <span className={styles.muted}>
                  {byline(handoff.author, handoff.agent)} · {formatDay(handoff.at)}
                </span>
                <span>Done: {handoff.done}</span>
                <span>Left: {handoff.remaining}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <LinkedList title="Refers to" items={detail.links} hrefOf={hrefOf} />
      <LinkedList title="Referred to by" items={detail.referredBy} hrefOf={hrefOf} />
    </section>
  );
}

/** The link to change an item in its own system: quiet, gray, and in a new tab. */
function ChangeLink({ origin, url }: { origin: Origin; url: string | null }) {
  if (origin === "commons" || url === null || !isSafeLink(url)) {
    return null;
  }
  return (
    <a className={board.changeLink} href={url} target="_blank" rel="noopener noreferrer">
      Change it on {ORIGIN_NAMES[origin]}
      <span className="visually-hidden"> (opens in a new tab)</span>
    </a>
  );
}

function ItemBody({
  project,
  detail,
  hrefOf,
}: {
  project: string;
  detail: BoardItemDetail;
  hrefOf: (id: string) => string;
}) {
  const { card } = detail;
  const facts = [
    COLUMN_LABELS[card.column],
    telling(card, card.column) ? sentenceCase(card.state ?? "") : "",
    linkedStateNote(card) ?? "",
    detail.containerTitle !== null ? `In ${detail.containerTitle}` : "",
    ...card.assignees,
    detail.updatedAt !== null && !Number.isNaN(Date.parse(detail.updatedAt))
      ? `Updated ${formatDay(Date.parse(detail.updatedAt))}`
      : "",
  ].filter(Boolean);
  return (
    <>
      <p className={board.panelMeta}>
        <span>{facts.join(" · ")}</span>
        {card.linked !== null ? (
          <ChangeLink origin={card.linked.origin} url={card.linked.url} />
        ) : (
          <ChangeLink origin={card.origin} url={card.url} />
        )}
      </p>
      {card.labels.length > 0 ? (
        <span className={board.labels}>
          {card.labels.map((label) => (
            <Tag key={label} tone="outline">
              {label}
            </Tag>
          ))}
        </span>
      ) : null}
      {card.proposed ? (
        <p className={board.external}>
          <span className={board.proposed}>{UPDATE_PROPOSED}</span>
          <a href={links.tab(project, "updates")}>Review it in Updates</a>
        </p>
      ) : null}
      {detail.excerpt !== null && detail.excerpt !== "" ? (
        <p className={board.excerpt}>{detail.excerpt}</p>
      ) : null}
      {detail.task !== null ? (
        <TaskControls
          project={project}
          task={detail.task}
          closedIn={detail.closedIn ?? undefined}
        />
      ) : null}
      <MemoryKnows project={project} detail={detail} hrefOf={hrefOf} />
    </>
  );
}

/** The item panel: one card, and what the memory knows about it. */
export function ItemPanel({
  project,
  id,
  onClose,
  hrefOf,
}: {
  project: string;
  id: string | null;
  onClose: () => void;
  hrefOf: (id: string) => string;
}) {
  const now = useNow();
  const detail = useApi("boardItem", id === null ? null : { project, id, now });
  const title =
    detail.state === "ready"
      ? detail.data.card.title
      : detail.state === "error"
        ? "This item couldn't be opened"
        : "Opening the item";
  return (
    <Dialog
      open={id !== null}
      title={title}
      onClose={onClose}
      placement="side"
      eyebrow={detail.state === "ready" ? <CardMarks card={detail.data.card} /> : undefined}
    >
      {detail.state === "loading" ? (
        <Skeleton lines={5} label="Opening the item" />
      ) : detail.state === "error" ? (
        <Note tone="error">{detail.error.message}</Note>
      ) : (
        <ItemBody project={project} detail={detail.data} hrefOf={hrefOf} />
      )}
    </Dialog>
  );
}

/** The board screen. */
export function Board({ project }: { project: string }) {
  const now = useNow();
  const view = useApi("board", { project, now });
  if (view.state === "loading") {
    return <Skeleton lines={8} label="Loading the board" />;
  }
  if (view.state === "error") {
    return (
      <Note tone="error" title="The board couldn't be loaded">
        {view.error.message}
      </Note>
    );
  }
  return <BoardScreen project={project} view={view.data} />;
}

/** How many open items each milestone lists before it links to the board. */
export const MILESTONE_OPEN_SHOWN = 5;

/** The milestones screen. */
export function Milestones({ project }: { project: string }) {
  const rows = useApi("milestones", { project });
  return (
    <div className={board.page}>
      <div className={board.toolbar}>
        <ViewSwitch project={project} current="milestones" />
        {rows.state === "ready" ? (
          <p className={board.count}>
            {count(rows.data.filter((row) => row.status === "open").length, "open milestone")},{" "}
            {rows.data.filter((row) => row.status === "closed").length} closed
          </p>
        ) : null}
      </div>
      {rows.state === "loading" ? (
        <Skeleton lines={6} label="Loading the milestones" />
      ) : rows.state === "error" ? (
        <Note tone="error" title="The milestones couldn't be loaded">
          {rows.error.message}
        </Note>
      ) : rows.data.length === 0 ? (
        <Empty title="No milestones yet">Work items and GitHub milestones show here.</Empty>
      ) : (
        <ul className={board.milestones}>
          {rows.data.map((row) => {
            const percent = row.total === 0 ? 0 : Math.round((row.done / row.total) * 100);
            return (
              <li key={row.id} className={board.milestone}>
                <div className={board.milestoneHead}>
                  <div className={board.milestoneName}>
                    <SourceMark
                      origin={row.origin}
                      type={row.origin === "commons" ? "work-item" : "milestone"}
                    />
                    <h2 className={board.milestoneTitle}>{row.title}</h2>
                  </div>
                  <span className={board.milestoneDue}>
                    {row.status === "closed" ? <Tag>Closed</Tag> : null}
                    {row.due === null ? "No due date" : `Due ${formatDue(row.due)}`}
                  </span>
                </div>
                <div className={board.progress}>
                  <div className={board.bar} aria-hidden="true">
                    <div className={board.barFill} style={{ width: `${percent}%` }} />
                  </div>
                  <span className={board.progressText}>
                    {row.total === 0
                      ? "Nothing in it yet"
                      : `${row.done} of ${row.total} done, ${percent}%`}
                  </span>
                </div>
                {row.open.length > 0 ? (
                  <ul className={board.openItems} aria-label={`Open in ${row.title}`}>
                    {row.open.slice(0, MILESTONE_OPEN_SHOWN).map((item) => (
                      <li key={item.id} className={board.openItem}>
                        <a href={links.board(project, { item: item.id })}>{item.title}</a>
                        <span className={board.linkedColumn}>{COLUMN_LABELS[item.column]}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <p className={board.milestoneLinks}>
                  <a href={links.board(project, { in: row.id })}>
                    {row.open.length > MILESTONE_OPEN_SHOWN
                      ? `See all ${row.open.length} open on the board`
                      : "See it on the board"}
                  </a>
                  {row.url !== null && isSafeLink(row.url) ? (
                    <a href={row.url} target="_blank" rel="noopener noreferrer">
                      Open on {ORIGIN_NAMES[row.origin]}
                    </a>
                  ) : null}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
