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
    CARD, CLAY, HAIRLINE, INK, MONO, MUTED, WASH, Voiced, arrow, card, clip, edge_label, envelope,
    mono, node, node_height, pill, sans, serif, server,
)
from manim import (  # noqa: E402
    DOWN, LEFT, RIGHT, UP, Circle, Create, Dot, FadeIn, FadeOut, LaggedStart, Line, ReplacementTransform,
    RoundedRectangle, ShowPassingFlash, Text, VGroup, Write, rate_functions,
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
    ba = json.loads((HERE / "before_after.json").read_text())
    f["graph"], f["tests"], f["before_after"] = g, tests, ba

    issue_no = f["issue"]["ext"].rsplit("#", 1)[1]
    # The cold open asks the question the chain starts from.
    assert f["question"].startswith("Use Stripe invoices") and "Stripe invoices" in text("cold", "o1"), f["question"]
    # d2 and e3 name issue #9, which is one node with its derived ID.
    assert f"issue #{issue_no}" in text("demo", "d2") and f"Issue #{issue_no}" in text("evidence", "e3"), issue_no
    assert f["issue"]["nodes"] == 1 and f["issue"]["id"] == f["issue"]["derivedId"], f["issue"]
    # p2 and e1: the before-and-after counts.
    qs = ba["questions"]
    without, with_ = sum(q["without"]["counts"] for q in qs), sum(q["with"]["counts"] for q in qs)
    assert f"answered {WORDS[without]} of our {WORDS[len(qs)]}" in text("before", "p2"), (without, len(qs))
    assert f"{WORDS[with_]} of the {WORDS[len(qs)]}" in text("evidence", "e1"), (with_, len(qs))
    # e3: what points at issue #9, across sources.
    impact = g["impact"]
    decisions = [i for i in impact if i["label"] == "Decision"]
    closed = [i for i in impact if i["label"] == "SourceItem" and i["state"] == "closed"]
    open_ = [i for i in impact if i["label"] == "SourceItem" and i["state"] == "open"]
    assert (len(decisions), len(closed), len(open_)) == (1, 1, 1) and len(impact) == 3, impact
    assert "one decision, a closed PR, and an open issue" in text("evidence", "e3"), impact
    # e4: the traversal, measured on this render.
    assert f["traversal"]["medianMs"] < 1.0 and "under a millisecond" in text("evidence", "e4"), f["traversal"]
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
# Evidence: the same questions, scored.
# =====================================================================================================

class Scorecard(Voiced):
    SCRIPT = "evidence"

    def construct(self):
        f = facts()
        ba = f["before_after"]
        qs = ba["questions"]
        head = VGroup(sans("Agent, no memory", 22, MUTED), sans("Commons", 22, INK, bold=True))
        rows = VGroup()
        for q in qs:
            marks = VGroup(*[sans("✓" if side["counts"] else "✗", 34, INK if side["counts"] else MUTED) for side in (q["without"], q["with"])])
            rows.add(VGroup(sans(q["question"], 24, INK), marks))
        x_q, x_a, x_b = -6.0, 2.6, 5.1
        head[0].move_to(RIGHT * x_a + UP * 2.2)
        head[1].move_to(RIGHT * x_b + UP * 2.2)
        for i, r in enumerate(rows):
            y = 1.2 - i * 1.0
            r[0].move_to(RIGHT * x_q + UP * y, aligned_edge=LEFT)
            r[1][0].move_to(RIGHT * x_a + UP * y)
            r[1][1].move_to(RIGHT * x_b + UP * y)
        rule = Line(LEFT * 6.2, RIGHT * 6.2, stroke_color=HAIRLINE, stroke_width=1.5).move_to(DOWN * 1.55)
        without = sum(q["without"]["counts"] for q in qs)
        with_ = sum(q["with"]["counts"] for q in qs)
        totals = VGroup(sans(f"{without} of {len(qs)}", 36, MUTED, bold=True).move_to(RIGHT * x_a + DOWN * 2.2),
                        sans(f"{with_} of {len(qs)}", 36, CLAY, bold=True).move_to(RIGHT * x_b + DOWN * 2.2))
        note = sans("correct, with a source", 18, MUTED).move_to(RIGHT * x_q + DOWN * 2.2, aligned_edge=LEFT)
        title = serif("The same three questions", 40).to_edge(UP, buff=0.45)
        with self.line("e1", gap=0.9):
            self.play(FadeIn(title), FadeIn(head), LaggedStart(*[FadeIn(r[0], shift=RIGHT * 0.2) for r in rows], lag_ratio=0.15), run_time=0.8)
            self.play(LaggedStart(*[FadeIn(r[1][0]) for r in rows], lag_ratio=0.12), run_time=0.5)
            self.play(LaggedStart(*[FadeIn(r[1][1], scale=1.2) for r in rows], lag_ratio=0.15), Create(rule), run_time=0.7)
            self.play(FadeIn(note), FadeIn(totals[0]), FadeIn(totals[1], scale=1.1), run_time=0.6)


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
        legend.arrange(DOWN, buff=0.11, aligned_edge=LEFT).move_to(RIGHT * 4.6 + DOWN * 0.2, aligned_edge=LEFT)
        legend.shift(LEFT * (legend.get_left()[0] - 3.2))
        totals = sans(f"{len(nodes)} nodes · {len(g['rels'])} relationships", 16, MUTED).next_to(legend, UP, buff=0.25, aligned_edge=LEFT)

        with self.line("e2"):
            self.play(FadeIn(title), run_time=0.4)
            self.play(LaggedStart(*[FadeIn(d, scale=0.4) for d in dots.values()], lag_ratio=0.004), Create(edges, lag_ratio=0.01),
                      FadeIn(legend), FadeIn(totals), run_time=2.2)

        # Issue #9 across sources: what points at it.
        issue = g["impact"][0]["issue"]
        imp = g["impact"]
        ring = Circle(radius=0.16, stroke_color=CLAY, stroke_width=3).move_to(at[issue])
        tags = VGroup()
        hits = VGroup()
        for i, h in enumerate(imp):
            kind = "decision" if h["label"] == "Decision" else ("PR, closed" if h["state"] == "closed" else "issue, open")
            t = VGroup(sans(kind, 13, MUTED), sans(clip(h["name"], 5), 16, INK)).arrange(DOWN, buff=0.03, aligned_edge=LEFT)
            hits.add(Line(at[issue], at[h["node"]], stroke_color=CLAY, stroke_width=3))
            tags.add(t)
        issue_tag = VGroup(sans(f"GitHub issue #{f['issue']['ext'].rsplit('#', 1)[1]}", 13, MUTED), sans(clip(f["issue"]["title"], 6), 16, INK)).arrange(DOWN, buff=0.03, aligned_edge=LEFT)
        # Tags in a column where the legend was, each joined to its node by a hairline.
        column = VGroup(issue_tag, *tags).arrange(DOWN, buff=0.32, aligned_edge=LEFT).move_to(legend, aligned_edge=UP + LEFT)
        leaders = VGroup(*[Line(t.get_left() + LEFT * 0.08, at[n], stroke_color=MUTED, stroke_width=1) for t, n in
                           zip(column, [issue, *[h["node"] for h in imp]])])
        with self.line("e3"):
            self.play(cloud.animate.set_opacity(0.35), FadeOut(legend), Create(ring), dots[issue].animate.set_color(CLAY).scale(1.6), run_time=0.7)
            self.play(LaggedStart(*[Create(h) for h in hits], lag_ratio=0.25), *[dots[h["node"]].animate.set_color(CLAY).scale(1.5) for h in imp], run_time=0.9)
            self.play(FadeIn(column), Create(leaders), run_time=0.7)

        # The why chain: zoom in on it, then light it back along SUPERSEDES, then BASED_ON.
        chain = g["chain"]
        decisions = sorted({(c["hop"], c["decision"]) for c in chain})
        on_chain = {d for _, d in decisions} | {c["why"] for c in chain if c["why"] is not None}
        focus = VGroup(*[dots[i] for i in on_chain])
        tim = f["traversal"]
        clock = VGroup(sans(f"{tim['medianMs']:.2f} ms", 30, INK, bold=True),
                       sans(f"the why chain, median of {tim['runs']} runs", 15, MUTED)).arrange(DOWN, buff=0.05, aligned_edge=LEFT)
        t = f["tests"]
        proof = sans(f"{t['passed']:,} tests pass · {len(t['agents'])} terminal agents can join", 16, MUTED)
        with self.line("e4", gap=0.5):
            self.play(FadeOut(column), FadeOut(leaders), FadeOut(hits), FadeOut(ring),
                      *[dots[h["node"]].animate.set_color(dot_color(nodes[h["node"]])).scale(1 / 1.5) for h in imp],
                      dots[issue].animate.scale(1 / 1.6), run_time=0.4)
            zoom = min(2.0, 4.5 / max(focus.width, focus.height, 0.5))
            shift = (LEFT * 0.6 + DOWN * 0.2) - focus.get_center()
            self.play(cloud.animate.scale(zoom, about_point=focus.get_center()).shift(shift), run_time=1.1, rate_func=SMOOTH)
            supers = [Line(dots[a].get_center(), dots[b].get_center(), stroke_color=CLAY, stroke_width=4) for (_, a), (_, b) in zip(decisions, decisions[1:])]
            basis = [Line(dots[c["decision"]].get_center(), dots[c["why"]].get_center(), stroke_color=CLAY, stroke_width=2.5) for c in chain if c["why"] is not None]
            for k, (_, d) in enumerate(decisions):
                self.play(dots[d].animate.set_color(CLAY).set_opacity(1).scale(1.3), *([Create(supers[k - 1])] if k > 0 else []), run_time=0.3)
            self.play(LaggedStart(*[Create(b) for b in basis], lag_ratio=0.15),
                      *[dots[c["why"]].animate.set_color(CLAY).set_opacity(1).scale(1.15) for c in chain if c["why"] is not None], run_time=0.7)
            clock.to_corner(DOWN + RIGHT, buff=0.6).shift(UP * 0.5)
            proof.next_to(clock, DOWN, buff=0.2, aligned_edge=LEFT)
            backing = RoundedRectangle(corner_radius=0.12, width=max(clock.width, proof.width) + 0.5, height=clock.height + proof.height + 0.6,
                                       stroke_color=HAIRLINE, stroke_width=1.2, fill_color=CARD, fill_opacity=0.96).move_to(VGroup(clock, proof))
            self.add(backing.set_opacity(0))
            self.play(backing.animate.set_fill(CARD, 0.96).set_stroke(HAIRLINE, 1.2, 1), run_time=0.2)
            self.play(FadeIn(clock, shift=UP * 0.1), FadeIn(proof), run_time=0.4)


# =====================================================================================================
# How it works: events, a graph, one traversal, a union.
# =====================================================================================================

class HowItWorks(Voiced):
    SCRIPT = "how"

    def construct(self):
        f = facts()
        line = self.line
        ev = f["decisionEvent"]
        dec = node("decision", f["question"], CARD, width=4.6, chars=40, size=26).move_to(UP * 0.4)
        fields = (("kind", ev["kind"]), ("author", ev["author"]), ("agent", ev["agent"]), ("hlc", ev["hlc"]),
                  ("id", f"sha256(event) = {ev['id'][:12]}…"))
        pad = max(len(k) for k, _ in fields) + 2
        chip_rows = VGroup(*[Text(f"{k:<{pad}}{v}", font=MONO, font_size=18, color=INK, t2c={k: MUTED}) for k, v in fields])
        chip_rows.arrange(DOWN, buff=0.12, aligned_edge=LEFT)
        chip = VGroup(card(chip_rows.width + 0.6, chip_rows.height + 0.5, WASH["agent"]), chip_rows)
        chip_rows.move_to(chip[0][1])
        chip.move_to(UP * 0.4)
        env = envelope(1.1).next_to(chip, RIGHT, buff=0.9)
        env_l = sans("signed, encrypted envelope", 17, MUTED).next_to(env, DOWN, buff=0.18)
        with line("f1"):
            self.play(FadeIn(dec, shift=UP * 0.2), run_time=0.6)
            self.play(ReplacementTransform(dec, chip), run_time=1.0, rate_func=SMOOTH)
            self.play(FadeIn(env, shift=LEFT * 0.3), FadeIn(env_l), run_time=0.6)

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
        graph = VGroup(*[n for n, _ in nodes.values()], *lines.values(), labels)
        graph.shift(DOWN * 0.35)
        with line("f2"):
            self.play(FadeOut(env), FadeOut(env_l), ReplacementTransform(chip, nodes["d0"][0]), run_time=0.8, rate_func=SMOOTH)
            self.play(LaggedStart(*[FadeIn(n, scale=0.9) for k, (n, _) in nodes.items() if k != "d0"], lag_ratio=0.05), run_time=0.9)
            self.play(LaggedStart(*[Create(lines[(a, b)]) for a, b, *_ in edges], lag_ratio=0.06), FadeIn(labels), run_time=1.0)

        q = serif("Why did we switch to Stripe invoices?", 40).to_edge(UP, buff=0.3)
        across = sans("across every agent, GitHub, and Notion", 17, MUTED).next_to(q, DOWN, buff=0.12)
        path_keys = ["d0", "d1", "d2", "issue", "fa", "fb", "fs", "fd"]

        def light(n):
            return n[0][1].animate.set_stroke(CLAY, 3)

        def hop(ln):
            return [ShowPassingFlash(ln.copy().set_stroke(CLAY, 6), time_width=0.6), ln.animate.set_stroke(CLAY, 2.6).set_fill(CLAY)]

        off = VGroup(*[nodes[k][0] for k in nodes if k not in path_keys],
                     *[ln for (a, b), ln in lines.items() if a not in path_keys[:3]],
                     *[lb for (a, b), lb in label_of.items() if a not in path_keys[:3]])
        with line("f3", gap=1.0):
            self.play(FadeIn(q, shift=DOWN * 0.1), FadeIn(across), FadeOut(off), run_time=0.6)
            self.play(light(nodes["d0"][0]), run_time=0.3)
            self.play(*hop(lines[("d0", "d1")]), light(nodes["d1"][0]), run_time=0.6)
            self.play(*hop(lines[("d1", "d2")]), light(nodes["d2"][0]), run_time=0.6)
            basis = [("d0", "issue"), ("d0", "fa"), ("d0", "fb"), ("d0", "fs"), ("d1", "fs"), ("d1", "fd")]
            self.play(*[a for e in basis for a in hop(lines[e])], *[light(nodes[k][0]) for k in ("issue", "fa", "fb", "fs", "fd")], run_time=0.9)

        a_g = mini_graph().scale(1.1).move_to(LEFT * 3.4 + UP * 0.5)
        b_g = mini_graph().scale(1.1).move_to(RIGHT * 3.4 + UP * 0.5)
        new_a = mini_node("new fact", CARD).scale(1.1).next_to(a_g[4], DOWN, buff=0.4)
        new_b = mini_node("new task", WASH["task"]).scale(1.1).next_to(b_g[2], DOWN, buff=0.4).align_to(new_a, UP)
        link_a = arrow(a_g[4][0][1].get_bottom(), new_a[0][1].get_top(), INK, 1.4, 0.02)
        link_b = arrow(b_g[2][0][1].get_bottom(), new_b[0][1].get_top(), INK, 1.4, 0.02)
        sets = mono("A ∪ B  =  B ∪ A", 30, INK).move_to(DOWN * 2.3)
        prop = sans("property-tested: any merge order, same graph", 17, CLAY).next_to(sets, UP, buff=0.2)
        with line("f4", gap=0.3):
            self.play(FadeOut(VGroup(*[m for m in graph if m not in off], q, across)), FadeIn(a_g), FadeIn(b_g), FadeIn(new_a), FadeIn(new_b), FadeIn(link_a), FadeIn(link_b), run_time=0.6)
            self.play(Write(sets), run_time=0.6)
            left, right = VGroup(a_g, new_a, link_a), VGroup(b_g, new_b, link_b)
            self.play(left.animate.shift(RIGHT * 3.4), right.animate.shift(LEFT * 3.4), run_time=1.1, rate_func=SMOOTH)
            self.play(FadeIn(prop), run_time=0.4)


# =====================================================================================================
# What comes next, and the end card.
# =====================================================================================================

class Future(Voiced):
    SCRIPT = "future"

    def construct(self):
        title = serif("Next", 44).to_corner(UP + LEFT, buff=0.6)
        names = ("Google Docs", "Obsidian", "Linear", "Jira", "Slack")
        sources = VGroup(*[pill(n, INK, CARD, 22) for n in names]).arrange(RIGHT, buff=0.3).move_to(UP * 1.4)
        src_l = sans("more sources", 18, MUTED).next_to(sources, UP, buff=0.25, aligned_edge=LEFT)
        upd = VGroup(pill("Close issue #9?", INK, WASH["github"], 22), sans("→", 26, MUTED), pill("Approve", CLAY, CARD, 22)).arrange(RIGHT, buff=0.3)
        upd.move_to(DOWN * 0.35)
        upd_l = sans("updates back to GitHub and Notion, approved by a person", 18, MUTED).next_to(upd, UP, buff=0.25)
        host = VGroup(server(0.9), sans("a hosted platform for teams", 24, INK)).arrange(RIGHT, buff=0.4).move_to(DOWN * 2.2)
        later = sans("later", 18, MUTED).next_to(host, UP, buff=0.2, aligned_edge=LEFT)
        with self.line("g1"):
            self.play(FadeIn(title), FadeIn(src_l), LaggedStart(*[FadeIn(s, shift=UP * 0.15) for s in sources], lag_ratio=0.12), run_time=1.0)
        with self.line("g2"):
            self.play(FadeIn(upd_l), FadeIn(upd[0]), run_time=0.5)
            self.play(FadeIn(upd[1]), FadeIn(upd[2], scale=1.1), run_time=0.5)
        with self.line("g3", gap=0.3):
            self.play(FadeIn(later), FadeIn(host, shift=UP * 0.15), run_time=0.6)


class EndCard(Voiced):
    SCRIPT = "end"

    def construct(self):
        word = serif("Commons", 120, medium=True)
        on = sans("on Relate", 24, INK)
        head = serif(text("end", "z1"), 40, MUTED)
        links = VGroup(mono("commons-memory.pages.dev", 24, CLAY), mono("github.com/XuechunHHH/commons", 20, INK)).arrange(DOWN, buff=0.14)
        VGroup(word, on, head, links).arrange(DOWN, buff=0.3).shift(UP * 0.2)
        with self.line("z1", gap=0.9):
            self.play(FadeIn(word, shift=UP * 0.15), run_time=0.6, rate_func=SMOOTH)
            self.play(FadeIn(on), FadeIn(head), FadeIn(links, shift=UP * 0.1), run_time=0.6)
