"""The animated parts of the Commons video, as Manim scenes (plan: video/presentation.md). The
rest of the cut is live recordings of the site and real terminal runs (video/record_site.mjs,
video/termcast.mjs), and video/assemble.py joins them and lays the narration and captions on top.

Every number and name on screen comes from the committed sample: video/facts.mjs and
video/real_graph.mjs read data/billing-rewrite.rl through Relate's Node.js build, and `facts()`
runs them again before every render. The render stops if the narration disagrees with the data.

    uv run --with manim --with networkx manim -qh --media_dir video/media video/presentation.py Scorecard RealGraph HowItWorks Future EndCard
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from look import (  # noqa: E402
    CARD, CLAY, HAIRLINE, INK, MONO, MUTED, SERIF, WASH, Voiced, arrow, bubble, card, clip, edge_label, envelope,
    mono, node, node_height, person, pill, sans, serif, server, terminal,
)
from manim import (  # noqa: E402
    DOWN, LEFT, RIGHT, UP, Circle, Create, DashedLine, Dot, FadeIn, FadeOut, LaggedStart, Line, ReplacementTransform,
    Indicate, RoundedRectangle, ShowPassingFlash, Text, VGroup, Write, linear, rate_functions,
)
from narration import text  # noqa: E402

HERE = Path(__file__).parent
SMOOTH = rate_functions.ease_in_out_sine
WORDS = {0: "none", 1: "one", 2: "two", 3: "three", 4: "four"}


def facts() -> dict:
    """Runs video/facts.mjs and video/real_graph.mjs on the committed store, then checks the
    narration against what they found."""
    # The timings are measured before the render, on a quiet machine, by `node video/facts.mjs`:
    # inside a render, Manim's own work would slow them. A missing or stale measurement is taken again.
    import datetime

    node_bin = os.environ.get("NODE", "node")
    facts_file = HERE / "facts.json"
    fresh = facts_file.exists() and (
        datetime.datetime.now(datetime.timezone.utc)
        - datetime.datetime.fromisoformat(json.loads(facts_file.read_text())["measuredAt"].replace("Z", "+00:00"))
    ) < datetime.timedelta(minutes=60)
    if not fresh:
        subprocess.run([node_bin, str(HERE / "facts.mjs")], check=True)
    subprocess.run([node_bin, str(HERE / "real_graph.mjs")], check=True)
    f = json.loads((HERE / "facts.json").read_text())
    g = json.loads((HERE / "graph.json").read_text())
    tests = json.loads((HERE / "tests.json").read_text())
    f["graph"], f["tests"] = g, tests

    issue_no = f["issue"]["ext"].rsplit("#", 1)[1]
    # The story: the sample's three people, each with an agent, and Ana's decision.
    sample = json.loads((HERE.parent / "data" / "sample-events.json").read_text())
    names = {e["body"]["member"]: e["body"]["name"].split()[0] for e in sample["events"] if e["kind"] == "MemberAdded"}
    agents = {}
    for e in sample["events"]:
        if e.get("agent"):
            agents.setdefault(e["author"], set()).add(e["agent"])
    assert list(names.values()) == ["Ana", "Bob", "Chen"] and "Ana, Bob, and Chen" in text("story", "s2"), names
    for member, agent in (("ana", "claude"), ("bob", "codex"), ("chen", "kiro")):
        assert agent in agents.get(member, set()), (member, agents)
    assert f["decisionEvent"]["author"] == "ana" and f["decisionEvent"]["agent"] == "claude", f["decisionEvent"]
    assert f["question"] == "Use Stripe invoices, not our own PDFs" and "use Stripe invoices" in text("story", "s3")
    f["names"] = names
    # The one flag check finds: Ana's decision, Changed, because the PDF request changed on Dec 10.
    flags = f["check"]["flags"]
    assert len(flags) == 1 and flags[0]["kind"] == "changed" and flags[0]["choice"] == f["question"], flags
    assert flags[0]["reason"] == f"Rests on GitHub #{issue_no}, which changed on Dec 10.", flags[0]
    assert "VAT number" in flags[0]["evidence"]["now"] and "VAT number" in text("story", "s4"), flags[0]["evidence"]
    assert "VAT number" not in flags[0]["evidence"]["used"] and "VAT number" in text("demo", "d4"), flags[0]["evidence"]
    assert "One decision needs a check" in text("demo", "d2") and "told the rule changed" in text("demo", "d6")
    assert "one query on Relate" in text("how", "h4")
    # The check time shows on screen: it must be a real measurement on a quiet machine.
    assert 0.3 <= f["check"]["medianMs"] <= 1.5, f["check"]
    assert f["issue"]["nodes"] == 1 and f["issue"]["id"] == f["issue"]["derivedId"], f["issue"]
    # The chain is three decisions; the oldest rests on nothing.
    hops = sorted({c["hop"] for c in g["chain"]})
    assert hops == [0, 1, 2] and all(c["why"] is None for c in g["chain"] if c["hop"] == 2), g["chain"]
    assert tests["failed"] == 0 and tests["passed"] > 0 and len(tests["agents"]) > 0, tests
    assert f["decisionEvent"]["id"] == f["decisionEvent"]["nodeId"], f["decisionEvent"]
    return f


def graph_layout(f: dict) -> tuple[dict, list]:
    """The slice of the sample graph the video draws, and its edges. Every title is from the store.
    Each edge is (from, to, plain word, Relate type, where its label sits or None)."""
    chain = [c["choice"] for c in f["chain"]]
    why = f["why"]
    issue_title = next(w["why"] for w in why if w["ref"] == f["issue"]["ext"])
    issue_no = f["issue"]["ext"].rsplit("#", 1)[1]
    by_decision: dict[str, list[str]] = {}
    for w in why:
        if w["kind"] == "Fact":
            by_decision.setdefault(w["decision"], []).append(w["why"])
    shared_fact = next(t for t in by_decision[chain[0]] if t in by_decision.get(chain[1], []))
    d0_only = [t for t in by_decision[chain[0]] if t != shared_fact]
    d1_only = [t for t in by_decision[chain[1]] if t != shared_fact]
    learned = f["learned"][0]
    cited = f["cited"][0]
    assert learned["fact"] in d0_only, learned
    # The fact learned in the task sits right above the task.
    d0_only.sort(key=lambda t: t != learned["fact"])

    specs = {}

    def n(kind, title, fill=CARD):
        specs[len(specs)] = (kind, title)
        return (kind, title, fill)

    nodes = {
        "d0": (n("decision", chain[0]), (-3.9, 1.85)),
        "d1": (n("decision", chain[1]), (0.55, 1.85)),
        "d2": (n("decision", chain[2]), (5.0, 1.85)),
        "issue": (n(f"GitHub · issue #{issue_no}", issue_title, WASH["github"]), (-5.85, -0.2)),
        "fa": (n("fact", clip(d0_only[0], 6)), (-3.55, -0.2)),
        "fb": (n("fact", clip(d0_only[1], 6)), (-1.25, -0.2)),
        "fs": (n("fact", clip(shared_fact, 6)), (1.05, -0.2)),
        "fd": (n("fact", clip(d1_only[0], 6)), (3.35, -0.2)),
        "task": (n("task", learned["task"], WASH["task"]), (-3.55, -2.2)),
        "page": (n(f"Notion · {cited['pageType']}", cited["page"], WASH["notion"]), (0.1, -2.2)),
        "row": (n(f"Notion · {cited['rowType']}", cited["row"], WASH["notion"]), (3.0, -2.2)),
        "fn": (n("fact", clip(cited["fact"], 6)), (5.85, -2.2)),
    }
    # One height for every card, the tallest any of them needs.
    height = max(node_height(k, t, 2.15, 19, 16) for k, t in specs.values())
    nodes = {key: (node(k, t, fill, width=2.15, chars=19, size=16, height=height), xy) for key, ((k, t, fill), xy) in nodes.items()}
    R = f["relationships"]
    edges = [
        ("d0", "d1", "replaces", R["supersedes"], UP * 0.34),
        ("d1", "d2", "replaces", R["supersedes"], UP * 0.34),
        ("d0", "issue", "based on", R["basedOn"], LEFT * 0.62 + UP * 0.1),
        ("d0", "fa", "", R["basedOn"], None),
        ("d0", "fb", "", R["basedOn"], None),
        ("d0", "fs", "", R["basedOn"], None),
        ("d1", "fs", "", R["basedOn"], None),
        ("d1", "fd", "", R["basedOn"], None),
        ("fa", "task", "learned while", R["learnedWhile"], RIGHT * 0.78),
        ("fn", "row", "cites", R["source"], UP * 0.34),
        ("row", "page", "in", R["in"], UP * 0.34),
    ]
    return nodes, edges


def connect(a: VGroup, b: VGroup) -> Line:
    """An arrow from card a to card b, between their nearest edges."""
    ra, rb = a[0][1], b[0][1]
    ca, cb = ra.get_center(), rb.get_center()
    dx, dy = cb[0] - ca[0], cb[1] - ca[1]
    if abs(dy) > 0.6:
        start = ra.get_bottom() if dy < 0 else ra.get_top()
        end = rb.get_top() if dy < 0 else rb.get_bottom()
        start = start + RIGHT * max(-0.85, min(0.85, dx * 0.2))
    else:
        start = ra.get_right() if dx > 0 else ra.get_left()
        end = rb.get_left() if dx > 0 else rb.get_right()
    return arrow(start, end, INK, 1.6, buff=0.04)


def mini_node(s: str, fill: str) -> VGroup:
    c = card(1.5, 0.5, fill, radius=0.1)
    return VGroup(c, sans(s, 14, INK).move_to(c[1]))


def mini_graph() -> VGroup:
    """The chain, small: three decisions and what the newest rests on."""
    d = [mini_node("decision", CARD) for _ in range(3)]
    VGroup(*d).arrange(RIGHT, buff=0.45)
    f1 = mini_node("issue #9", WASH["github"]).next_to(d[0], DOWN, buff=0.45)
    f2 = mini_node("fact", CARD).next_to(d[1], DOWN, buff=0.45)
    ls = [arrow(d[0][0][1].get_right(), d[1][0][1].get_left(), INK, 1.4, 0.02), arrow(d[1][0][1].get_right(), d[2][0][1].get_left(), INK, 1.4, 0.02),
          arrow(d[0][0][1].get_bottom(), f1[0][1].get_top(), INK, 1.4, 0.02), arrow(d[1][0][1].get_bottom(), f2[0][1].get_top(), INK, 1.4, 0.02)]
    return VGroup(*d, f1, f2, *ls)


# =====================================================================================================
# Part 1: the story, drawn, in plain words. Part 2: Commons in one breath.
# =====================================================================================================

def badge(faint: bool = False) -> VGroup:
    """An agent: a small terminal with the agents' wash."""
    g = VGroup(terminal(1.15, 0.78))
    if faint:
        g.set_opacity(0.35)
    return g


class Story(Voiced):
    SCRIPT = "story"

    def construct(self):
        f = facts()
        ev = f["check"]["flags"][0]["evidence"]
        names = list(f["names"].values())
        xs = (-4.6, 0.0, 4.6)
        people = [VGroup(person(0.9), sans(n, 26, INK)).arrange(DOWN, buff=0.2).move_to(RIGHT * x + DOWN * 1.3) for n, x in zip(names, xs)]
        badges = [badge().next_to(p[0], RIGHT, buff=0.35).shift(UP * 0.35) for p in people]
        tags = [sans(a, 18, MUTED).next_to(b, UP, buff=0.12) for a, b in zip(("Claude Code", "Codex", "Kiro"), badges)]
        app = VGroup(sans("an invoicing app", 22, MUTED))
        app.to_edge(UP, buff=0.6)
        with self.line("s1"):
            self.play(LaggedStart(*[Create(p[0]) for p in people], lag_ratio=0.2), FadeIn(app), run_time=1.1)
            self.play(*[FadeIn(p[1], shift=UP * 0.1) for p in people], run_time=0.4)
        with self.line("s2"):
            self.play(LaggedStart(*[FadeIn(b, shift=LEFT * 0.2) for b in badges], lag_ratio=0.2), run_time=0.7)
            self.play(LaggedStart(*[FadeIn(t, shift=DOWN * 0.1) for t in tags], lag_ratio=0.3), run_time=0.9)
        request = node("finance's request, on GitHub", "Invoices as PDFs", WASH["github"], width=3.3, chars=26, size=22).move_to(RIGHT * 2.7 + UP * 1.9)
        decision = node("Ana's agent decides", "Use Stripe invoices", CARD, width=3.3, chars=26, size=22).move_to(LEFT * 2.9 + UP * 1.9)
        based = arrow(decision[0][1].get_right(), request[0][1].get_left(), INK, 1.8)
        with self.line("s3"):
            self.play(FadeOut(app), FadeIn(request, shift=DOWN * 0.2), run_time=0.6)
            self.wait(0.8)
            self.play(ReplacementTransform(badges[0].copy(), decision), Create(based), run_time=0.9, rate_func=SMOOTH)
        changed = node("finance's request · changed", "Every PDF must show the VAT number", WASH["github"], width=3.3, chars=24, size=20).move_to(request)
        changed[0][1].set_stroke(CLAY, 2.5)
        with self.line("s4"):
            self.play(ReplacementTransform(request, changed), run_time=1.0, rate_func=SMOOTH)
        reach = arrow(badges[1].get_top() + UP * 0.05, decision[0][1].get_bottom() + RIGHT * 0.6, INK, 1.8)
        old = sans("building the old way", 17, MUTED).next_to(reach.get_center(), RIGHT, buff=0.15)
        with self.line("s5"):
            self.play(Create(reach), FadeIn(old), run_time=0.8)
        qmark = serif("?", 72, CLAY).move_to(based.get_center() + DOWN * 0.5)
        with self.line("s6", gap=0.25):
            self.play(based.animate.set_stroke(CLAY, 2.5).set_fill(CLAY), FadeIn(qmark, scale=0.7), run_time=0.7)


class Product(Voiced):
    SCRIPT = "product"

    def construct(self):
        f = facts()
        word = serif("Commons", 72, medium=True)
        with self.line("r1"):
            self.play(FadeIn(word, scale=0.96), run_time=0.7, rate_func=SMOOTH)
        mem = card(3.8, 1.35)
        mem_t = VGroup(serif("One shared memory", 36), sans("that checks itself", 16, CLAY)).arrange(DOWN, buff=0.1)
        hub = VGroup(mem, mem_t.move_to(mem[1])).move_to(UP * 0.3)
        names = list(f["names"].values())
        teams = []
        for n, a, x in zip(names, ("Claude Code", "Codex", "Kiro"), (-4.8, 0.0, 4.8)):
            b = badge()
            teams.append(VGroup(b, sans(f"{n}'s {a}", 17, INK).next_to(b, DOWN, buff=0.12)).move_to(RIGHT * x + DOWN * 2.3))
        links = [Line(t[0].get_top(), mem[1].get_bottom() + RIGHT * (x * 0.12), stroke_color=INK, stroke_width=1.6) for t, x in zip(teams, (-4.8, 0.0, 4.8))]
        with self.line("r2"):
            self.play(word.animate.scale(0.7).to_edge(UP, buff=0.4), FadeIn(hub, scale=0.95), run_time=0.7, rate_func=SMOOTH)
            self.play(LaggedStart(*[FadeIn(t, shift=UP * 0.2) for t in teams], lag_ratio=0.15), LaggedStart(*[Create(ln) for ln in links], lag_ratio=0.15), run_time=0.9)
        fact = node("a fact", "Finance: PDF needed", CARD, width=2.8, chars=24, size=18).move_to(LEFT * 4.9 + UP * 0.5)
        src = pill("source: the request on GitHub", INK, WASH["github"], 15).next_to(fact, DOWN, buff=0.12)
        dec = node("a decision", "Use Stripe invoices", CARD, width=2.8, chars=24, size=18).move_to(RIGHT * 4.9 + UP * 0.5)
        n_based = sum(1 for w in f["why"] if w["decision"] == f["question"])
        evi = pill(f"evidence: {n_based} links", INK, CARD, 15).next_to(dec, DOWN, buff=0.12)
        with self.line("r3", gap=0.3):
            self.play(FadeIn(fact, shift=RIGHT * 0.2), FadeIn(src), run_time=0.6)
            self.play(FadeIn(dec, shift=LEFT * 0.2), FadeIn(evi), run_time=0.6)


# =====================================================================================================
# How it works: the question, the real graph, then the chain in plain labels.
# =====================================================================================================

# Dot colours by label, in the palette's deeper tints. Every label is also in the legend, in text.
LABEL_COLOR = {
    "Decision": INK, "Fact": "#8b8579", "Task": "#7fa37a", "WorkItem": "#5f8a5a", "Handoff": "#9cbc96",
    "Member": "#6c95bd", "Source": "#b7b0a3", "Entity": "#cfc9bd", "Event": "#dcd7cd", "SourceVersion": "#e1ddd4",
    "TitleClaim": "#e1ddd4", "NameClaim": "#e1ddd4", "Project": INK, "Move": "#9cbc96",
}
SOURCE_COLOR = {"github": "#a39d91", "notion": "#d9b443"}


def dot_color(n: dict) -> str:
    if n["label"] == "SourceItem":
        return SOURCE_COLOR.get(n["system"] or "", "#a39d91")
    return LABEL_COLOR.get(n["label"], "#cfc9bd")


class RealGraph(Voiced):
    """How it works, part one: the question, then the real graph in the sample's .rl file."""

    SCRIPT = "how"

    def construct(self):
        import networkx as nx

        f = facts()
        g = f["graph"]
        nodes = {n["id"]: n for n in g["nodes"]}
        G = nx.Graph()
        G.add_nodes_from(nodes)
        G.add_edges_from((r["a"], r["b"]) for r in g["rels"])
        import math

        # Each connected part gets its own seeded force layout: the largest fills the middle, the
        # small ones sit beside it. Nodes with no relationship go on a ring around them.
        parts = sorted((c for c in nx.connected_components(G) if len(c) > 1), key=len, reverse=True)
        alone = [i for i in nodes if G.degree(i) == 0]
        center = LEFT * 1.9 + DOWN * 0.1
        at = {}
        for k, part in enumerate(parts):
            pos = nx.spring_layout(G.subgraph(part), seed=7, iterations=400)
            xs = [p[0] for p in pos.values()]
            ys = [p[1] for p in pos.values()]
            cx, cy = (max(xs) + min(xs)) / 2, (max(ys) + min(ys)) / 2
            span = max(max(xs) - min(xs), max(ys) - min(ys)) or 1.0
            size = 4.6 if k == 0 else 0.7
            origin = center if k == 0 else center + RIGHT * 2.25 + DOWN * (2.0 - 0.9 * (k - 1))
            for i, p in pos.items():
                at[i] = origin + RIGHT * (p[0] - cx) * size / span + UP * (p[1] - cy) * size / span
        alone.sort(key=lambda i: (nodes[i]["label"], i))
        for k, i in enumerate(alone):
            a = 2 * math.pi * k / len(alone)
            at[i] = center + RIGHT * 3.3 * math.cos(a) + UP * 3.3 * math.sin(a)
        dots = {i: Dot(at[i], radius=0.05 if G.degree(i) > 0 else 0.035, color=dot_color(nodes[i])) for i in nodes}
        edges = VGroup(*[Line(at[r["a"]], at[r["b"]], stroke_color="#d6d1c7", stroke_width=0.9) for r in g["rels"]])
        cloud = VGroup(edges, *dots.values())

        title = VGroup(mono(g["store"], 22, INK), sans("opened by Relate, Node.js build", 16, MUTED)).arrange(DOWN, buff=0.06, aligned_edge=LEFT)
        title.to_corner(UP + LEFT, buff=0.4)
        counts = g["labels"]
        order = sorted(counts, key=lambda k: -counts[k])
        legend_rows = []
        for lab in order:
            if lab == "SourceItem":
                for sys_, name in (("github", "GitHub item"), ("notion", "Notion item")):
                    n = sum(1 for x in g["nodes"] if x["label"] == lab and x["system"] == sys_)
                    legend_rows.append((SOURCE_COLOR[sys_], f"{name}  {n}"))
            else:
                legend_rows.append((LABEL_COLOR.get(lab, "#cfc9bd"), f"{lab}  {counts[lab]}"))
        legend = VGroup(*[VGroup(Dot(radius=0.07, color=c), sans(t, 15, INK)).arrange(RIGHT, buff=0.14) for c, t in legend_rows])
        legend.arrange(DOWN, buff=0.09, aligned_edge=LEFT).move_to(RIGHT * 4.6 + DOWN * 1.0, aligned_edge=LEFT)
        legend.shift(LEFT * (legend.get_left()[0] - 3.2))
        totals = sans(f"{len(nodes)} nodes · {len(g['rels'])} relationships", 16, MUTED).next_to(legend, UP, buff=0.25, aligned_edge=LEFT)

        q = serif(text("how", "h1"), 56)
        with self.line("h1"):
            self.play(FadeIn(q, shift=UP * 0.1), run_time=0.6)
        with self.line("h2", gap=0.3):
            self.play(q.animate.scale(0.55).to_edge(UP, buff=0.35).shift(RIGHT * 2.2), FadeIn(title), run_time=0.5)
            self.play(LaggedStart(*[FadeIn(d, scale=0.4) for d in dots.values()], lag_ratio=0.004), Create(edges, lag_ratio=0.01),
                      FadeIn(legend), FadeIn(totals), run_time=2.0)


def short(label: str, text: str, fill: str = CARD, width: float = 2.6) -> VGroup:
    """A node with a 2 to 4 word label, and its kind small above it."""
    return node(label, text, fill, width=width, chars=22, size=22)


class Chain(Voiced):
    """How it works, part two: one decision, what it replaced, and the two facts that matter."""

    SCRIPT = "how"

    def construct(self):
        f = facts()
        chain = [c["choice"] for c in f["chain"]]
        # The short labels name the real nodes; the render checks each against the store.
        assert chain == ["Use Stripe invoices, not our own PDFs", "Render invoice PDFs ourselves with headless Chromium",
                         "Email invoices as HTML, with no PDF"], chain
        whys = [w["why"] for w in f["why"] if w["decision"] == chain[0]]
        assert any("about 4 more days" in w for w in whys) and any(w.startswith("Finance needs a PDF") for w in whys), whys
        d = [short("decision", "Stripe invoices").move_to(LEFT * 4.3 + UP * 1.4),
             short("it replaced", "Render PDFs ourselves").move_to(UP * 1.4),
             short("which replaced", "HTML email").move_to(RIGHT * 4.3 + UP * 1.4)]
        facts_ = [short("the request on GitHub", "Finance: PDF needed", WASH["github"], 2.9).move_to(LEFT * 5.0 + DOWN * 1.1),
                  short("a fact", "4 more days", CARD).move_to(LEFT * 1.9 + DOWN * 1.1)]
        extra = VGroup(*[Dot(radius=0.06, color="#cfc9bd").move_to(p) for p in (LEFT * 0.2 + DOWN * 1.1, RIGHT * 0.5 + DOWN * 1.1, RIGHT * 1.2 + DOWN * 1.1)])
        sup = [arrow(d[0][0][1].get_right(), d[1][0][1].get_left(), INK, 1.8), arrow(d[1][0][1].get_right(), d[2][0][1].get_left(), INK, 1.8)]
        replaced = sans("replaced", 13, MUTED).next_to(sup[0], UP, buff=0.06)
        base = [arrow(d[0][0][1].get_bottom() + LEFT * 0.5, facts_[0][0][1].get_top(), INK, 1.6),
                arrow(d[0][0][1].get_bottom() + RIGHT * 0.4, facts_[1][0][1].get_top(), INK, 1.6)]
        dots_l = [Line(d[0][0][1].get_bottom() + RIGHT * 0.9, e.get_center(), stroke_color="#d6d1c7", stroke_width=1) for e in extra]
        with self.line("h3"):
            self.play(FadeIn(d[0], scale=0.95), run_time=0.4)
            self.play(Create(sup[0]), FadeIn(d[1]), FadeIn(replaced), run_time=0.6)
            self.play(Create(sup[1]), FadeIn(d[2]), run_time=0.5)
            self.play(*[Create(b) for b in base], FadeIn(facts_[0]), FadeIn(facts_[1]), *[Create(x) for x in dots_l], FadeIn(extra), run_time=0.8)

        def light(n):
            return n[0][1].animate.set_stroke(CLAY, 3)

        def hop(ln):
            return [ShowPassingFlash(ln.copy().set_stroke(CLAY, 6), time_width=0.6), ln.animate.set_stroke(CLAY, 2.6).set_fill(CLAY)]

        tim = f["traversal"]
        chk = f["check"]
        stats = VGroup(sans(f"why: {tim['medianMs']:.2f} ms", 22, INK, bold=True), sans(f"check: {chk['medianMs']:.2f} ms", 22, INK, bold=True),
                       sans(f"on Relate, the median of {tim['runs']} runs", 15, MUTED)).arrange(DOWN, buff=0.08, aligned_edge=LEFT).to_corner(DOWN + RIGHT, buff=0.7).shift(UP * 1.0)
        changed = sans("changed", 15, CLAY).next_to(facts_[0], DOWN, buff=0.1)
        with self.line("h4", gap=0.4):
            self.play(light(d[0]), run_time=0.3)
            self.play(*hop(sup[0]), light(d[1]), run_time=0.45)
            self.play(*hop(sup[1]), light(d[2]), run_time=0.45)
            self.play(*[a for b in base for a in hop(b)], light(facts_[0]), light(facts_[1]), run_time=0.6)
            self.play(FadeIn(changed), FadeIn(stats, shift=UP * 0.1), run_time=0.4)


# =====================================================================================================
# The line to remember, what's coming, and the end card.
# =====================================================================================================

class Judge(Voiced):
    SCRIPT = "judge"

    def construct(self):
        a = serif(text("judge", "j1"), 44)
        b = Text(text("judge", "j2"), font=SERIF, font_size=36, color=INK, t2c={"stopped being true": CLAY})
        VGroup(a, b).arrange(DOWN, buff=0.6)
        with self.line("j1"):
            self.play(FadeIn(a, shift=UP * 0.1), run_time=0.6)
        with self.line("j2", gap=0.2):
            self.play(FadeIn(b, shift=UP * 0.1), run_time=0.7)


class Future(Voiced):
    SCRIPT = "future"

    def construct(self):
        title = serif("Coming soon", 52).move_to(UP * 2.0)
        names = ("Google Docs", "Linear", "Jira", "Slack")
        chips = VGroup(*[pill(n, INK, CARD, 26) for n in names]).arrange(RIGHT, buff=0.4).move_to(UP * 0.2)
        host = VGroup(server(0.9), sans("A hosted Commons for teams", 26, INK)).arrange(RIGHT, buff=0.4).move_to(DOWN * 1.8)
        with self.line("g1"):
            self.play(FadeIn(title, shift=UP * 0.1), run_time=0.6)
        with self.line("g2", gap=0.3):
            for c in chips:
                self.play(FadeIn(c, shift=UP * 0.15), run_time=0.35)
            self.play(FadeIn(host, shift=UP * 0.15), run_time=0.5)


class EndCard(Voiced):
    SCRIPT = "end"

    def construct(self):
        word = serif("Commons", 110, medium=True)
        head = serif("Context your agents can trust.", 46, INK)
        links = VGroup(mono("commons-memory.pages.dev", 24, CLAY), mono("github.com/XuechunHHH/commons", 20, INK)).arrange(DOWN, buff=0.14)
        VGroup(word, head, links).arrange(DOWN, buff=0.35).shift(UP * 0.2)
        with self.line("z1", gap=0.6):
            self.play(FadeIn(word, shift=UP * 0.15), FadeIn(head), run_time=0.6, rate_func=SMOOTH)
            self.play(FadeIn(links, shift=UP * 0.1), run_time=0.5)
