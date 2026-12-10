// Draws assets/sample-graph.png, a picture of the graph inside the committed
// sample store, data/billing-rewrite.rl. GitHub can't show a Relate store,
// so data/README.md shows this picture instead.
//
//   npx tsc -b packages/core && node video/sample_graph.mjs
//
// It imports the label and relationship names from @commons/core, so core
// must be built first.
//
// Nothing is drawn by hand. The script opens the store read-only with
// Relate's Node.js build, reads every node and relationship, and lays the
// ones people work with in columns by kind: decisions, tasks, and members;
// facts; GitHub and Notion items. The README's "why" chain is in clay. A
// legend counts every label and relationship type in the store, drawn or
// not. Chromium, through Playwright, lays out the text and takes the picture.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GRAPH_LABELS as L, RELATIONSHIPS as R } from "@commons/core";
import { Database } from "@relate/relate";
import { chromium } from "playwright";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const STORE = join(ROOT, "data", "billing-rewrite.rl");
const OUT = join(ROOT, "assets", "sample-graph.png");
const FONTS = join(ROOT, "node_modules", "@fontsource-variable");
const QUESTION_CHOICE = "Use Stripe invoices, not our own PDFs";
const PAGE_WIDTH = 1360;
const SCALE = 2;

// The "why" chain: the README's traversal, with what each hop rests on.
const CHAIN_CYPHER =
  `MATCH p = (d:${L.decision} {choice: $choice})-[:${R.supersedes}*0..]->(old:${L.decision}) ` +
  `OPTIONAL MATCH (old)-[:${R.basedOn}]->(why) ` +
  "RETURN length(p) AS hop, id(old) AS decision, id(why) AS why ORDER BY hop";

// The relationships the picture draws. The legend counts the rest.
const DRAWN = [
  R.supersedes,
  R.basedOn,
  R.cites,
  R.learnedWhile,
  R.claimedBy,
  R.contradicts,
  R.in,
  R.refersTo,
];
// Kinds of node the picture draws, in their columns.
const DRAWN_LABELS = [L.decision, L.task, L.member, L.fact, L.sourceItem];

const c = Database.open(STORE, { readOnly: true }).connect();
/** @param {string} cypher @param {object} [params] @returns {Record<string, unknown>[]} */
const rows = (cypher, params = {}) => c.query(cypher, params).rows;

const nodes = rows("MATCH (n) RETURN id(n) AS id, labels(n)[0] AS label, properties(n) AS p").map(
  (row) => ({ id: Number(row.id), label: String(row.label), p: /** @type {any} */ (row.p) }),
);
const rels = rows("MATCH (a)-[r]->(b) RETURN id(a) AS a, id(b) AS b, type(r) AS type").map(
  (row) => ({ a: Number(row.a), b: Number(row.b), type: String(row.type) }),
);
const sources = rows(
  `MATCH (f:${L.fact})-[:${R.sourcedFrom}]->(s:${L.source}) RETURN id(f) AS f, s.ref AS ref ORDER BY ref`,
);
const chainRows = rows(CHAIN_CYPHER, { choice: QUESTION_CHOICE });

/** @param {string} key @returns {Record<string, number>} */
const count = (key) => {
  /** @type {Record<string, number>} */
  const out = {};
  for (const x of key === "label" ? nodes : rels) {
    const k = key === "label" ? /** @type {any} */ (x).label : /** @type {any} */ (x).type;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};
const labelCounts = count("label");
const relCounts = count("type");

const byId = new Map(nodes.map((n) => [n.id, n]));
const memberName = new Map(
  nodes.filter((n) => n.label === L.member).map((n) => [n.p.key, String(n.p.name)]),
);
const first = (/** @type {string} */ key) => (memberName.get(key) ?? key).split(" ")[0];
const day = (/** @type {number} */ ms) =>
  new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

const chainDecisions = new Set(chainRows.map((r) => Number(r.decision)));
const chainEdges = new Set(
  chainRows.filter((r) => r.why !== null).map((r) => `${r.decision}>${r.why}`),
);
for (const r of rels) {
  if (r.type === R.supersedes && chainDecisions.has(r.a) && chainDecisions.has(r.b)) {
    chainEdges.add(`${r.a}>${r.b}`);
  }
}
const chainTargets = new Set(chainRows.filter((r) => r.why !== null).map((r) => Number(r.why)));

/** @param {number} id */
const out = (id, /** @type {string} */ type) =>
  rels.filter((r) => r.a === id && r.type === type).map((r) => r.b);

// The order inside each column keeps the edges short: the chain first, newest
// first; each decision's facts in the order of the decisions; items under the
// milestone or page they are IN.
const decisions = nodes
  .filter((n) => n.label === L.decision)
  .sort(
    (x, y) =>
      Number(chainDecisions.has(y.id)) - Number(chainDecisions.has(x.id)) || y.p.at - x.p.at,
  );
/** @type {number[]} */
const factOrder = [];
for (const d of decisions) {
  for (const id of out(d.id, R.basedOn)) {
    if (byId.get(id)?.label === L.fact && !factOrder.includes(id)) factOrder.push(id);
  }
}
const facts = nodes.filter((n) => n.label === L.fact);
const contradicting = rels.filter((r) => r.type === R.contradicts).flatMap((r) => [r.a, r.b]);
const rank = (/** @type {{id: number, p: any}} */ f) => {
  const i = factOrder.indexOf(f.id);
  if (i >= 0) return i;
  if (out(f.id, R.cites).length > 0) return 100;
  if (contradicting.includes(f.id)) return 200 + contradicting.indexOf(f.id);
  if (out(f.id, R.learnedWhile).length > 0) return 300;
  return 50;
};
facts.sort((x, y) => rank(x) - rank(y) || x.p.at - y.p.at);
const tasks = nodes.filter((n) => n.label === L.task).sort((x, y) => x.p.at - y.p.at);
const members = nodes.filter((n) => n.label === L.member);
const items = nodes.filter((n) => n.label === L.sourceItem);
const parents = items.filter((i) => rels.some((r) => r.type === R.in && r.b === i.id));
const ref = (/** @type {any} */ p) =>
  String(p.externalId).includes("#") ? `#${String(p.externalId).split("#")[1]}` : null;
const groups = parents.map((parent) => ({
  parent,
  children: items
    .filter((i) => out(i.id, R.in).includes(parent.id))
    .sort(
      (x, y) =>
        (parseInt(ref(x.p)?.slice(1) ?? "0", 10) || 0) -
        (parseInt(ref(y.p)?.slice(1) ?? "0", 10) || 0),
    ),
}));
groups.sort(
  (x, y) => (x.parent.p.system === "github" ? -1 : 1) - (y.parent.p.system === "github" ? -1 : 1),
);

/** @param {{id: number, label: string, p: any}} n */
const card = (n) => {
  const p = n.p;
  const chain = chainDecisions.has(n.id) || chainTargets.has(n.id);
  /** @type {string} */
  let meta;
  /** @type {string} */
  let text;
  /** @type {string} */
  let foot = "";
  if (n.label === L.decision) {
    meta = `decision · ${day(p.at)} · ${first(p.author)}`;
    text = p.choice;
  } else if (n.label === L.fact) {
    meta = `fact · ${first(p.author)}`;
    text = p.text;
    foot = sources
      .filter((s) => Number(s.f) === n.id)
      .map((s) => String(s.ref))
      .join(" · ");
  } else if (n.label === L.task) {
    meta = `task · ${p.status}`;
    text = p.title;
  } else if (n.label === L.member) {
    meta = "member";
    text = p.name;
  } else {
    const kind = p.system === "github" ? p.type : `${p.type}${p.state ? ` · ${p.state}` : ""}`;
    meta = [ref(p), kind, p.system === "github" ? (p.state ?? p.status) : null]
      .filter(Boolean)
      .join(" · ");
    text = p.title;
  }
  return { id: n.id, kind: n.label === L.sourceItem ? p.system : n.label, meta, text, foot, chain };
};

const drawnRels = rels
  .filter((r) => DRAWN.includes(r.type) && r.type !== R.in)
  .filter(
    (r) =>
      DRAWN_LABELS.includes(byId.get(r.a)?.label ?? "") &&
      DRAWN_LABELS.includes(byId.get(r.b)?.label ?? ""),
  )
  .map((r) => ({ ...r, chain: chainEdges.has(`${r.a}>${r.b}`) }));

const model = {
  title: "The real graph inside data/billing-rewrite.rl",
  subtitle: `${nodes.length} nodes and ${rels.length} relationships, read with Relate's Node.js build. The picture draws the ${
    decisions.length + tasks.length + members.length + facts.length + items.length
  } nodes people work with. The "why" chain is in clay.`,
  columns: [
    [
      { heading: "Decisions", cards: decisions.map(card) },
      { heading: "Tasks", cards: tasks.map(card) },
      { heading: "Members", cards: members.map(card) },
    ],
    [{ heading: "Facts", cards: facts.map(card) }],
    groups.map((g) => ({
      heading: g.parent.p.system === "github" ? "GitHub" : "Notion",
      group: card(g.parent),
      cards: g.children.map(card),
    })),
  ],
  rels: drawnRels,
  labelCounts,
  relCounts,
  drawnLabels: DRAWN_LABELS,
  drawnRels: DRAWN,
};

const font = (/** @param {string} file */ file) => pathToFileURL(join(FONTS, file)).href;
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face { font-family: "Inter"; src: url("${font("inter/files/inter-latin-wght-normal.woff2")}"); font-weight: 100 900; }
@font-face { font-family: "Newsreader"; src: url("${font("newsreader/files/newsreader-latin-opsz-normal.woff2")}"); font-weight: 200 800; }
:root { --paper: #faf9f6; --ink: #1d1c1a; --ink-2: #4a4743; --ink-3: #6b6661; --ink-4: #9b958d;
  --line: #e6e2da; --edge: #c9c2b6; --clay: #a3482a; --clay-tint: #fbf3ef; }
* { box-sizing: border-box; margin: 0; }
body { width: ${PAGE_WIDTH}px; background: var(--paper); color: var(--ink); font: 13px/1.4 Inter, sans-serif; padding: 56px 64px 48px; }
h1 { font: 460 32px/1.2 Newsreader, serif; letter-spacing: -0.01em; margin-left: 34px; }
.sub { color: var(--ink-3); margin: 8px 0 0 34px; max-width: 760px; font-size: 14px; }
.board { position: relative; display: grid; grid-template-columns: 290px 336px 300px; column-gap: 128px; margin: 44px 0 0 34px; align-items: start; }
.col { display: flex; flex-direction: column; gap: 30px; position: relative; z-index: 1; }
.section { display: flex; flex-direction: column; gap: 10px; }
.section.s-Decision { gap: 26px; } .section.s-Decision h2 { margin-bottom: -14px; }
h2 { font: 460 19px/1.2 Newsreader, serif; display: flex; gap: 8px; align-items: baseline; margin-bottom: 2px; }
h2 span { font: 500 12px Inter, sans-serif; color: var(--ink-4); }
.card { background: #fff; border: 1.5px solid var(--line); border-radius: 12px; padding: 10px 14px 11px;
  box-shadow: 0 1px 2px rgba(29,28,26,.04), 0 4px 12px rgba(29,28,26,.035); }
.meta { font-size: 11px; color: var(--ink-3); margin-bottom: 2px; }
.text { font-size: 13px; color: var(--ink); }
.foot { font-size: 11px; color: var(--ink-4); margin-top: 4px; overflow-wrap: anywhere; }
.Fact { background: #eef2f6; } .Task { background: #edf3ec; } .Member { background: #f3eff7; }
.github { background: #f1efea; } .notion { background: #fbf3db; }
.Decision .text { font-weight: 500; }
.chain { border-color: var(--clay); }
.Decision.chain { background: var(--clay-tint); }
.group { border-radius: 14px; border: 1.5px solid var(--line); padding: 12px 12px 12px; background: rgba(255,255,255,.55); display: flex; flex-direction: column; gap: 8px; }
.group > .gmeta { padding: 0 4px 2px; }
.group .card { box-shadow: none; }
svg { position: absolute; inset: 0; overflow: visible; z-index: 0; }
.legend { margin-top: 48px; padding-top: 22px; border-top: 1.5px solid var(--line); display: grid; grid-template-columns: 1fr 1fr; gap: 40px; }
.legend h3 { font: 460 16px Newsreader, serif; margin-bottom: 10px; }
.counts { display: grid; grid-template-columns: repeat(3, auto); gap: 4px 22px; justify-content: start; font-size: 12px; color: var(--ink-2); }
.counts .off { color: var(--ink-4); }
.counts b { font-weight: 600; color: var(--ink); margin-left: 6px; }
.counts .off b { color: var(--ink-4); font-weight: 500; }
.note { grid-column: 1 / -1; font-size: 12px; color: var(--ink-3); }
</style></head><body>
<h1></h1><p class="sub"></p>
<div class="board"><svg></svg></div>
<div class="legend"></div>
<script>
const model = ${JSON.stringify(model).replace(/</g, "\\u003c")};
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
document.querySelector("h1").textContent = model.title;
document.querySelector(".sub").textContent = model.subtitle;
const board = document.querySelector(".board");
const cardEl = (c) => {
  const e = el("div", "card " + c.kind + (c.chain ? " chain" : ""));
  e.dataset.id = c.id;
  e.append(el("div", "meta", c.meta), el("div", "text", c.text));
  if (c.foot) e.append(el("div", "foot", "source: " + c.foot));
  return e;
};
for (const col of model.columns) {
  const ce = el("div", "col");
  for (const s of col) {
    const se = el("div", "section s-" + (s.cards[0]?.kind ?? ""));
    const h = el("h2", null, s.heading);
    h.append(el("span", null, String(s.cards.length + (s.group ? 1 : 0))));
    se.append(h);
    if (s.group) {
      const g = el("div", "group " + s.group.kind);
      g.dataset.id = s.group.id;
      const gm = el("div", "gmeta");
      gm.append(el("div", "meta", s.group.meta + " · " + s.cards.length + " items in it"), el("div", "text", s.group.text));
      g.append(gm);
      for (const c of s.cards) g.append(cardEl(c));
      se.append(g);
    } else for (const c of s.cards) se.append(cardEl(c));
    ce.append(se);
  }
  board.append(ce);
}
const legend = document.querySelector(".legend");
const counts = (title, data, drawn) => {
  const box = el("div");
  box.append(el("h3", null, title));
  const grid = el("div", "counts");
  for (const [k, n] of Object.entries(data).sort((a, b) => b[1] - a[1])) {
    const item = el("div", drawn.includes(k) ? "" : "off", k);
    item.append(el("b", null, String(n)));
    grid.append(item);
  }
  grid.append(el("div", "note", "Dark: drawn above. Gray: in the store, counted here only."));
  box.append(grid);
  return box;
};
legend.append(counts("Nodes by label", model.labelCounts, model.drawnLabels), counts("Relationships by type", model.relCounts, model.drawnRels));
document.fonts.ready.then(() => {
  const svg = document.querySelector("svg");
  const base = board.getBoundingClientRect();
  const box = (id) => { const r = document.querySelector('[data-id="' + id + '"]').getBoundingClientRect(); return { l: r.left - base.left, r: r.right - base.left, t: r.top - base.top, b: r.bottom - base.top, y: (r.top + r.bottom) / 2 - base.top }; };
  const col = (id) => [...board.querySelectorAll(".col")].findIndex((c) => c.querySelector('[data-id="' + id + '"]'));
  const NS = "http://www.w3.org/2000/svg";
  const path = (d, color, width, dash, label, lx, ly) => {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d); p.setAttribute("fill", "none"); p.setAttribute("stroke", color);
    p.setAttribute("stroke-width", width); p.setAttribute("stroke-linecap", "round");
    if (dash) p.setAttribute("stroke-dasharray", dash);
    svg.append(p);
    if (label) {
      const t = document.createElementNS(NS, "text");
      t.setAttribute("x", lx); t.setAttribute("y", ly); t.setAttribute("font-size", "11");
      t.setAttribute("fill", color === "#a3482a" ? "#a3482a" : "#6b6661"); t.setAttribute("font-family", "Inter");
      t.textContent = label; svg.append(t);
    }
  };
  // Ports: edges that share a card side spread out along it.
  const ports = new Map();
  const port = (id, side, n, i) => { const b = box(id); const span = Math.min(b.b - b.t - 16, 12 * (n - 1)); return b.y - span / 2 + (n > 1 ? (span * i) / (n - 1) : 0); };
  const sideUse = (key) => { ports.set(key, (ports.get(key) ?? 0) + 1); return ports.get(key) - 1; };
  const across = model.rels.filter((r) => col(r.a) !== col(r.b) && r.type !== "${R.claimedBy}");
  const total = (key) => across.filter((r) => key === r.a + (col(r.a) < col(r.b) ? "R" : "L") || key === r.b + (col(r.a) < col(r.b) ? "L" : "R")).length;
  const gap = 128;
  across.sort((x, y) => Number(x.chain) - Number(y.chain));
  for (const r of across) {
    const ca = col(r.a), cb = col(r.b);
    const color = r.chain ? "#a3482a" : "#c9c2b6", w = r.chain ? 1.8 : 1.3;
    const dash = r.type === "${R.learnedWhile}" ? "4 4" : null;
    const forward = ca < cb;
    const ka = r.a + (forward ? "R" : "L"), kb = r.b + (forward ? "L" : "R");
    const ya = port(r.a, null, total(ka), sideUse(ka)), yb = port(r.b, null, total(kb), sideUse(kb));
    const A = box(r.a), B = box(r.b);
    if (Math.abs(ca - cb) === 1) {
      const xa = forward ? A.r : A.l, xb = forward ? B.l : B.r;
      const mx = (xa + xb) / 2;
      path("M" + xa + "," + ya + " C" + mx + "," + ya + " " + mx + "," + yb + " " + xb + "," + yb, color, w, dash);
    } else {
      // Over the column in between, through a lane above the board.
      const lane = -18;
      const x1 = A.r + 26, x2 = B.l - 26, k = 14;
      path("M" + A.r + "," + ya + " H" + (x1 - k) + " Q" + x1 + "," + ya + " " + x1 + "," + (ya - k) + " V" + (lane + k) + " Q" + x1 + "," + lane + " " + (x1 + k) + "," + lane + " H" + (x2 - k) + " Q" + x2 + "," + lane + " " + x2 + "," + (lane + k) + " V" + (yb - k) + " Q" + x2 + "," + yb + " " + (x2 + k) + "," + yb + " H" + B.l, color, w, dash);
    }
  }
  // Edges inside one column, as arcs beside it.
  const within = model.rels.filter((r) => col(r.a) === col(r.b) || r.type === "${R.claimedBy}");
  const labels = { ${R.supersedes}: "replaced", ${R.contradicts}: "contradicts", ${R.refersTo}: "refers to", ${R.claimedBy}: "claimed by" };
  let depth = new Map();
  for (const r of within) {
    const A = box(r.a), B = box(r.b);
    const chain = r.chain;
    const color = chain ? "#a3482a" : "#9b958d";
    if (r.type === "${R.supersedes}") {
      const x = A.l + 28;
      path("M" + x + "," + A.b + " V" + B.t, color, 1.8, null, labels[r.type], x + 8, (A.b + B.t) / 2 + 4);
      path("M" + (x - 3.5) + "," + (B.t - 5) + " L" + x + "," + B.t + " L" + (x + 3.5) + "," + (B.t - 5), color, 1.8);
      continue;
    }
    const left = r.type === "${R.claimedBy}";
    const side = left ? Math.min(A.l, B.l) : Math.max(A.r, B.r);
    const key = (left ? "L" : "R") + col(r.a);
    const d = (depth.get(key) ?? 0); depth.set(key, d + 1);
    const out = (left ? -1 : 1) * (14 + 10 * d);
    const x = side + out;
    path("M" + (left ? A.l : A.r) + "," + A.y + " C" + x + "," + A.y + " " + x + "," + B.y + " " + (left ? B.l : B.r) + "," + B.y, color, 1.3, r.type === "${R.contradicts}" ? "3 3" : null, labels[r.type], left ? x - 62 : x + 4, (A.y + B.y) / 2 + 4);
  }
  // Gutter labels for the edges between columns.
  const cols = [...board.querySelectorAll(".col")].map((c) => c.getBoundingClientRect());
  const tag = (x, y, t) => { const e = document.createElementNS(NS, "text"); e.setAttribute("x", x); e.setAttribute("y", y); e.setAttribute("font-size", "11"); e.setAttribute("fill", "#6b6661"); e.setAttribute("font-family", "Inter"); e.setAttribute("text-anchor", "middle"); e.textContent = t; svg.append(e); };
  tag((cols[0].right + cols[1].left) / 2 - base.left, 12, "based on");
  tag((cols[1].right + cols[2].left) / 2 - base.left, 12, "source");
  document.body.dataset.done = "1";
});
</script></body></html>`;

const dir = mkdtempSync(join(tmpdir(), "commons-sample-graph-"));
try {
  const page = join(dir, "graph.html");
  writeFileSync(page, html);
  const browser = await chromium.launch();
  try {
    const tab = await browser.newPage({
      viewport: { width: PAGE_WIDTH, height: 800 },
      deviceScaleFactor: SCALE,
    });
    await tab.goto(pathToFileURL(page).href);
    await tab.waitForSelector("body[data-done]");
    await tab.screenshot({ path: OUT, fullPage: true });
  } finally {
    await browser.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`Wrote ${OUT}`);
