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
    node_bin = os.environ.get("NODE", "node")
    subprocess.run([node_bin, str(HERE / "facts.mjs")], check=True)
    subprocess.run([node_bin, str(HERE / "real_graph.mjs")], check=True)
    f = json.loads((HERE / "facts.json").read_text())
    g = json.loads((HERE / "graph.json").read_text())
    tests = json.loads((HERE / "tests.json").read_text())
    f["graph"], f["tests"] = g, tests

    issue_no = f["issue"]["ext"].rsplit("#", 1)[1]
    # The story: the sample's three people, each with the agent the story names, and Ana's decision.
    sample = json.loads((HERE.parent / "data" / "sample-events.json").read_text())
    names = {e["body"]["member"]: e["body"]["name"].split()[0] for e in sample["events"] if e["kind"] == "MemberAdded"}
    agents = {}
    for e in sample["events"]:
        if e.get("agent"):
            agents.setdefault(e["author"], set()).add(e["agent"])
    assert list(names.values()) == ["Ana", "Bob", "Chen"], names
    for member, agent in (("ana", "claude"), ("bob", "codex"), ("chen", "kiro")):
        assert agent in agents.get(member, set()), (member, agents)
    assert all(a in text("story", "s2") for a in ("Claude Code", "Codex", "Kiro"))
    assert f["decisionEvent"]["author"] == "ana" and f["decisionEvent"]["agent"] == "claude", f["decisionEvent"]
    assert f["question"] == "Use Stripe invoices, not our own PDFs" and "use Stripe invoices, not their own PDFs" in text("story", "s4")
    f["names"] = names
    # The one flag check finds: the Stripe decision, Changed, because #9 changed on Dec 10.
    flags = f["check"]["flags"]
    assert len(flags) == 1 and flags[0]["kind"] == "changed" and flags[0]["choice"] == f["question"], flags
    assert flags[0]["reason"] == f"Rests on GitHub #{issue_no}, which changed on Dec 10.", flags[0]
    assert f"issue #{issue_no}" in text("story", "s5") and f"December 10, finance changes #{issue_no}" in text("story", "s6")
    assert "VAT number" in flags[0]["evidence"]["now"] and "VAT number" in text("story", "s6"), flags[0]["evidence"]
    assert f"told #{issue_no} changed" in text("demo", "d3") and "one thing to check" in text("demo", "d1")
    # v4: the check call, measured on this render.
    # "About a millisecond" holds from 0.5 to 1.5 ms; a busier machine fails here, and the render
    # should run again when it is quiet.
    assert 0.5 <= f["check"]["medianMs"] <= 1.5 and "about a millisecond" in text("evidence", "v4"), f["check"]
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
# Part 1: the story, drawn. Part 2: Commons in one breath.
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
        flag = f["check"]["flags"][0]
        ev = flag["evidence"]
        names = list(f["names"].values())
        xs = (-4.6, 0.0, 4.6)
        people = [VGroup(person(0.9), sans(n, 26, INK)).arrange(DOWN, buff=0.2).move_to(RIGHT * x + DOWN * 1.2) for n, x in zip(names, xs)]
        badges = [badge().next_to(p[0], RIGHT, buff=0.35).shift(UP * 0.35) for p in people]
        tags = [sans(a, 18, MUTED).next_to(b, UP, buff=0.12) for a, b in zip(("Claude Code", "Codex", "Kiro"), badges)]
        with self.line("s1"):
            self.play(LaggedStart(*[Create(p[0]) for p in people], lag_ratio=0.25), run_time=1.3)
            self.play(*[FadeIn(p[1], shift=UP * 0.1) for p in people], run_time=0.5)
        with self.line("s2"):
            self.play(LaggedStart(*[FadeIn(b, shift=LEFT * 0.2) for b in badges], lag_ratio=0.2), run_time=0.8)
            self.play(LaggedStart(*[FadeIn(t, shift=DOWN * 0.1) for t in tags], lag_ratio=0.35), run_time=1.4)
        decision = node("decision · Dec 9", f["question"], CARD, width=3.4, chars=26, size=20).move_to(LEFT * 3.2 + UP * 2.0)
        with self.line("s4"):
            self.play(ReplacementTransform(badges[0].copy(), decision), run_time=1.0, rate_func=SMOOTH)
        issue_no = f["issue"]["ext"].rsplit("#", 1)[1]
        used = node(f"GitHub · issue #{issue_no}", clip(ev["used"], 9), WASH["github"], width=3.6, chars=30, size=17).move_to(RIGHT * 2.6 + UP * 2.0)
        based = arrow(decision[0][1].get_right(), used[0][1].get_left(), INK, 1.8)
        based_l = edge_label("based on", "BASED_ON").next_to(based, UP, buff=0.08)
        with self.line("s5"):
            self.play(FadeIn(used, shift=LEFT * 0.2), Create(based), FadeIn(based_l), run_time=0.9)
        now = node(f"GitHub · issue #{issue_no} · changed Dec 10", clip(ev["now"], 14), WASH["github"], width=3.6, chars=30, size=17).move_to(used)
        now[0][1].set_stroke(CLAY, 2.5)
        with self.line("s6"):
            self.play(ReplacementTransform(used, now), run_time=1.1, rate_func=SMOOTH)
            self.play(Indicate(now[1], color=CLAY, scale_factor=1.05), run_time=0.6)
        reach = arrow(badges[1].get_top() + UP * 0.05, decision[0][1].get_bottom() + RIGHT * 0.9, INK, 1.8)
        building = sans("building on it", 16, MUTED).next_to(reach.get_center(), RIGHT, buff=0.15)
        with self.line("s7"):
            self.play(Create(reach), FadeIn(building), run_time=0.9)
        qmark = serif("?", 72, CLAY).move_to(based.get_center() + DOWN * 0.45)
        with self.line("s8", gap=0.5):
            self.play(based.animate.set_stroke(CLAY, 2.5).set_fill(CLAY), FadeIn(qmark, scale=0.7), run_time=0.8)


class Product(Voiced):
    SCRIPT = "product"

    def construct(self):
        f = facts()
        word = serif("Commons", 56, medium=True).to_edge(UP, buff=0.4)
        mem = card(3.6, 1.35)
        mem_t = VGroup(serif("Shared memory", 38), sans("checked", 16, CLAY)).arrange(DOWN, buff=0.1)
        hub = VGroup(mem, mem_t.move_to(mem[1])).move_to(UP * 0.3)
        names = list(f["names"].values())
        teams = []
        for n, a, x in zip(names, ("Claude Code", "Codex", "Kiro"), (-4.8, 0.0, 4.8)):
            b = badge()
            teams.append(VGroup(b, sans(f"{n}'s {a}", 17, INK).next_to(b, DOWN, buff=0.12)).move_to(RIGHT * x + DOWN * 2.3))
        links = [Line(t[0].get_top(), mem[1].get_bottom() + RIGHT * (x * 0.12), stroke_color=INK, stroke_width=1.6) for t, x in zip(teams, (-4.8, 0.0, 4.8))]
        with self.line("r1"):
            self.play(FadeIn(word), FadeIn(hub, scale=0.95), LaggedStart(*[FadeIn(t, shift=UP * 0.2) for t in teams], lag_ratio=0.15), run_time=0.9)
            self.play(LaggedStart(*[Create(ln) for ln in links], lag_ratio=0.15), run_time=0.7)
        fact = node("fact", "Finance needs a PDF attached to each invoice", CARD, width=3.0, chars=26, size=16).move_to(LEFT * 4.9 + UP * 0.6)
        src = pill(f"source: GitHub #{f['issue']['ext'].rsplit('#', 1)[1]}", INK, WASH["github"], 15).next_to(fact, DOWN, buff=0.12)
        dec = node("decision", f["question"], CARD, width=3.0, chars=26, size=16).move_to(RIGHT * 4.9 + UP * 0.6)
        n_based = sum(1 for w in f["why"] if w["decision"] == f["question"])
        evi = pill(f"evidence: {n_based} links", INK, CARD, 15).next_to(dec, DOWN, buff=0.12)
        with self.line("r2"):
            self.play(FadeIn(fact, shift=DOWN * 0.2), FadeIn(src), run_time=0.7)
            self.play(FadeIn(dec, shift=DOWN * 0.2), FadeIn(evi), run_time=0.7)
        g = mini_graph().scale(0.7).move_to(hub)
        relate = sans("Relate · graph database", 16, MUTED).next_to(hub, UP, buff=0.2)
        with self.line("r3", gap=0.4):
            self.play(FadeOut(mem_t), ReplacementTransform(mem, VGroup(card(4.6, 2.0)).move_to(hub)), run_time=0.6)
            self.play(FadeIn(g, scale=0.9), FadeIn(relate), run_time=0.8)


# =====================================================================================================
# Evidence: the real graph in data/billing-rewrite.rl.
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
    SCRIPT = "evidence"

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

        chk = f["check"]
        card_t = VGroup(sans(f"{chk['medianMs']:.2f} ms", 34, INK, bold=True),
                        sans(f"check: {chk['decisions']} current decisions, {len(chk['flags'])} flag · median of {chk['runs']} runs", 16, MUTED),
                        sans(f"Relate 1.5.0, Node.js build", 15, MUTED)).arrange(DOWN, buff=0.06, aligned_edge=LEFT)
        card_b = RoundedRectangle(corner_radius=0.12, width=card_t.width + 0.6, height=card_t.height + 0.5, stroke_color=HAIRLINE,
                                  stroke_width=1.2, fill_color=CARD, fill_opacity=0.97)
        timing = VGroup(card_b, card_t.move_to(card_b)).to_corner(UP + RIGHT, buff=0.45)
        with self.line("v4"):
            self.play(FadeIn(title), FadeIn(timing, shift=UP * 0.1), run_time=0.5)
            self.play(LaggedStart(*[FadeIn(d, scale=0.4) for d in dots.values()], lag_ratio=0.004), Create(edges, lag_ratio=0.01),
                      FadeIn(legend), FadeIn(totals), run_time=2.2)

        # The flagged decision and the issue that changed under it, lit in the real graph.
        chain = g["chain"]
        flagged_d = next(c["decision"] for c in chain if c["hop"] == 0)
        issue_n = next(c["why"] for c in chain if c["hop"] == 0 and c["ref"] == f["issue"]["ext"])
        focus = VGroup(dots[flagged_d], dots[issue_n])
        link = Line(at[flagged_d], at[issue_n], stroke_color=CLAY, stroke_width=4)
        tag_d = VGroup(sans("decision", 13, MUTED), sans(clip(f["question"], 5), 16, INK)).arrange(DOWN, buff=0.03, aligned_edge=LEFT)
        tag_i = VGroup(sans(f"GitHub #{f['issue']['ext'].rsplit('#', 1)[1]} · Changed", 13, CLAY), sans(clip(f["issue"]["title"], 5), 16, INK)).arrange(DOWN, buff=0.03, aligned_edge=LEFT)
        with self.line("v5", gap=0.5):
            self.play(LaggedStart(*[FadeIn(d, scale=0.4) for d in dots.values()], lag_ratio=0.004), Create(edges, lag_ratio=0.01),
                      FadeIn(legend), FadeIn(totals), run_time=1.8)
            self.play(cloud.animate.set_opacity(0.4), Create(link), dots[flagged_d].animate.set_color(CLAY).set_opacity(1).scale(2.2),
                      dots[issue_n].animate.set_color(CLAY).set_opacity(1).scale(2.2), run_time=0.7)
            tag_d.to_corner(UP + LEFT, buff=0.5).shift(DOWN * 1.2)
            tag_i.to_corner(DOWN + LEFT, buff=0.5).shift(UP * 1.2)
            leads = VGroup(Line(tag_d.get_right() + RIGHT * 0.1, dots[flagged_d].get_center(), stroke_color=MUTED, stroke_width=1),
                           Line(tag_i.get_right() + RIGHT * 0.1, dots[issue_n].get_center(), stroke_color=MUTED, stroke_width=1))
            self.play(FadeIn(tag_d), FadeIn(tag_i), Create(leads), run_time=0.4)


# =====================================================================================================
# How it works: events, a graph, one traversal, a union.
# =====================================================================================================

class HowItWorks(Voiced):
    SCRIPT = "how"

    def construct(self):
        f = facts()
        nodes, edges = graph_layout(f)
        for _, (n, (x, y)) in nodes.items():
            n.move_to(RIGHT * x + UP * y)
        lines, labels, label_of = {}, VGroup(), {}
        for a, b, word, relate, where in edges:
            ln = connect(nodes[a][0], nodes[b][0])
            lines[(a, b)] = ln
            if where is not None:
                lb = edge_label(word, relate).move_to(ln.get_center() + where)
                labels.add(lb)
                label_of[(a, b)] = lb
        path_keys = ["d0", "d1", "d2", "issue", "fa", "fb", "fs", "fd"]
        on_path = VGroup(*[nodes[k][0] for k in path_keys], *[ln for (a, b), ln in lines.items() if a in path_keys[:3]],
                         *[lb for (a, b), lb in label_of.items() if a in path_keys[:3]])
        on_path.shift(DOWN * 0.3)
        q = VGroup(mono("why", 26, INK), sans("and", 20, MUTED), mono("check", 26, CLAY)).arrange(RIGHT, buff=0.25).to_edge(UP, buff=0.4)
        across = sans("graph queries on Relate, across every agent, GitHub, and Notion", 17, MUTED).next_to(q, DOWN, buff=0.14)

        def light(n):
            return n[0][1].animate.set_stroke(CLAY, 3)

        def hop(ln):
            return [ShowPassingFlash(ln.copy().set_stroke(CLAY, 6), time_width=0.6), ln.animate.set_stroke(CLAY, 2.6).set_fill(CLAY)]

        basis = [("d0", "issue"), ("d0", "fa"), ("d0", "fb"), ("d0", "fs"), ("d1", "fs"), ("d1", "fd")]
        changed = sans("Changed", 14, CLAY).next_to(nodes["issue"][0], DOWN, buff=0.08)
        with self.line("f1", gap=0.6):
            self.play(FadeIn(q, shift=DOWN * 0.1), FadeIn(across), LaggedStart(*[FadeIn(nodes[k][0], scale=0.95) for k in path_keys], lag_ratio=0.05),
                      run_time=0.9)
            self.play(LaggedStart(*[Create(ln) for (a, b), ln in lines.items() if a in path_keys[:3]], lag_ratio=0.06),
                      FadeIn(VGroup(*[lb for (a, b), lb in label_of.items() if a in path_keys[:3]])), run_time=0.8)
            self.play(light(nodes["d0"][0]), run_time=0.3)
            self.play(*hop(lines[("d0", "d1")]), light(nodes["d1"][0]), run_time=0.5)
            self.play(*hop(lines[("d1", "d2")]), light(nodes["d2"][0]), run_time=0.5)
            self.play(*[a for e in basis for a in hop(lines[e])], *[light(nodes[k][0]) for k in ("issue", "fa", "fb", "fs", "fd")], run_time=0.8)
            self.play(FadeIn(changed, shift=UP * 0.1), nodes["issue"][0][0][1].animate.set_stroke(CLAY, 4), run_time=0.4)


# =====================================================================================================
# What comes next, and the end card.
# =====================================================================================================

class Judge(Voiced):
    SCRIPT = "judge"

    def construct(self):
        a = serif(text("judge", "j1"), 44)
        b = Text(text("judge", "j2"), font=SERIF, font_size=36, color=INK, t2c={"stopped being true": CLAY})
        VGroup(a, b).arrange(DOWN, buff=0.6)
        with self.line("j1"):
            self.play(FadeIn(a, shift=UP * 0.1), run_time=0.7)
        with self.line("j2", gap=0.6):
            self.play(FadeIn(b, shift=UP * 0.1), run_time=0.8)


class Future(Voiced):
    SCRIPT = "future"

    def construct(self):
        title = serif("Next", 44).to_corner(UP + LEFT, buff=0.6)
        names = ("Google Docs", "Obsidian", "Linear", "Jira", "Slack")
        sources = VGroup(*[pill(n, INK, CARD, 22) for n in names]).arrange(RIGHT, buff=0.3).move_to(UP * 1.0)
        src_l = sans("more sources", 18, MUTED).next_to(sources, UP, buff=0.25, aligned_edge=LEFT)
        host = VGroup(server(0.9), sans("a hosted platform for teams", 24, INK)).arrange(RIGHT, buff=0.4).move_to(DOWN * 1.2)
        with self.line("g1", gap=0.3):
            self.play(FadeIn(title), FadeIn(src_l), LaggedStart(*[FadeIn(s, shift=UP * 0.15) for s in sources], lag_ratio=0.1), run_time=0.9)
            self.play(FadeIn(host, shift=UP * 0.15), run_time=0.5)


class EndCard(Voiced):
    SCRIPT = "end"

    def construct(self):
        word = serif("Commons", 110, medium=True)
        head = serif(text("end", "z1"), 46, INK)
        sub = sans("Your agents remember. Commons checks it's still true.", 22, MUTED)
        links = VGroup(mono("commons-memory.pages.dev", 24, CLAY), mono("github.com/XuechunHHH/commons", 20, INK)).arrange(DOWN, buff=0.14)
        VGroup(word, head, sub, links).arrange(DOWN, buff=0.3).shift(UP * 0.2)
        with self.line("z1", gap=1.2):
            self.play(FadeIn(word, shift=UP * 0.15), FadeIn(head), run_time=0.6, rate_func=SMOOTH)
            self.play(FadeIn(sub), FadeIn(links, shift=UP * 0.1), run_time=0.5)
