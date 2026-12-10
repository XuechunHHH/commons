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
    CARD, CLAY, HAIRLINE, INK, MONO, MUTED, WASH, Voiced, arrow, bubble, card, clip, edge_label, envelope,
    mono, node, node_height, person, pill, sans, serif, server, terminal,
)
from manim import (  # noqa: E402
    DOWN, LEFT, RIGHT, UP, Circle, Create, DashedLine, Dot, FadeIn, FadeOut, LaggedStart, Line, ReplacementTransform,
    RoundedRectangle, ShowPassingFlash, Text, VGroup, Write, linear, rate_functions,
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
    assert "Claude Code" in text("story", "s3") and "Codex" in text("story", "s3") and "Kiro" in text("story", "s3")
    assert f["decisionEvent"]["author"] == "ana" and f["decisionEvent"]["agent"] == "claude", f["decisionEvent"]
    assert f["question"] == "Use Stripe invoices, not our own PDFs" and "use Stripe invoices, not their own PDFs" in text("story", "s5")
    f["names"] = names
    # d2 names issue #9, which is one node with its derived ID.
    assert f"Issue #{issue_no}" in text("demo", "d2"), issue_no
    assert f["issue"]["nodes"] == 1 and f["issue"]["id"] == f["issue"]["derivedId"], f["issue"]
    # p2 and e1: the before-and-after counts.
    qs = ba["questions"]
    without, with_ = sum(q["without"]["counts"] for q in qs), sum(q["with"]["counts"] for q in qs)
    assert f"answered {WORDS[without]} of our {WORDS[len(qs)]}" in text("before", "p2"), (without, len(qs))
    assert f"{WORDS[with_]} of the {WORDS[len(qs)]}" in text("evidence", "e1"), (with_, len(qs))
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
# Part 1: the story, drawn. Part 2: Commons in one breath.
# =====================================================================================================

def badge(name: str | None = None, faint: bool = False) -> VGroup:
    """An agent: a small terminal with the agents' wash, and its name under it once it has one."""
    t = terminal(1.15, 0.78)
    g = VGroup(t)
    if faint:
        g.set_opacity(0.35)
    return g


class Story(Voiced):
    SCRIPT = "story"

    def construct(self):
        f = facts()
        names = list(f["names"].values())
        xs = (-4.6, 0.0, 4.6)
        people = [VGroup(person(0.9), sans(n, 26, INK)).arrange(DOWN, buff=0.2).move_to(RIGHT * x + DOWN * 0.6) for n, x in zip(names, xs)]
        with self.line("s1"):
            self.play(LaggedStart(*[Create(p[0]) for p in people], lag_ratio=0.25), run_time=1.4)
            self.play(*[FadeIn(p[1], shift=UP * 0.1) for p in people], run_time=0.5)
        badges = [badge().next_to(p[0], RIGHT, buff=0.35).shift(UP * 0.35) for p in people]
        with self.line("s2"):
            self.play(LaggedStart(*[FadeIn(b, shift=LEFT * 0.2) for b in badges], lag_ratio=0.2), run_time=1.0)
        agent_names = ("Claude Code", "Codex", "Kiro")
        tags = [sans(a, 18, MUTED).next_to(b, UP, buff=0.12) for a, b in zip(agent_names, badges)]
        other = VGroup(badge(faint=True), sans("Gemini, and others", 16, MUTED)).arrange(DOWN, buff=0.12).to_corner(UP + RIGHT, buff=0.6)
        other[1].set_opacity(0.6)
        with self.line("s3"):
            for t in tags:
                self.play(FadeIn(t, shift=DOWN * 0.1), run_time=0.45)
                self.wait(0.35)
            self.play(FadeIn(other), run_time=0.5)
        # Ana and her agent talk for an hour: a chat bubble that keeps growing.
        ana, bob, chen = people
        chat_lines = VGroup(*[Line(LEFT * 0.9, RIGHT * 0.9, stroke_color=INK, stroke_width=2) for _ in range(5)]).arrange(DOWN, buff=0.16)
        chat = VGroup(bubble(2.4, 1.5, CARD), chat_lines).move_to(ana[0].get_top() + UP * 1.5 + RIGHT * 0.5)
        chat_lines.move_to(chat[0][0])
        hour = sans("an hour of chat", 16, MUTED).next_to(chat, UP, buff=0.12)
        with self.line("s4"):
            self.play(Create(chat[0][0]), FadeIn(chat[0][1:]), run_time=0.6)
            self.play(LaggedStart(*[Create(ln) for ln in chat_lines], lag_ratio=0.35), FadeIn(hour), run_time=1.8)
        decision = node("decision", f["question"], CARD, width=3.3, chars=26, size=20).move_to(UP * 1.6 + LEFT * 0.4)
        with self.line("s5"):
            self.play(ReplacementTransform(VGroup(chat, hour), decision), run_time=0.9, rate_func=SMOOTH)
            self.play(decision[0][1].animate.set_stroke(INK, 2), run_time=0.3)
        # The decision never reaches Bob's agent: a dashed line that stops short.
        reach = DashedLine(decision[0][1].get_right(), badges[1].get_top() + UP * 0.25 + LEFT * 0.05, stroke_color=MUTED, stroke_width=2, dash_length=0.12)
        gap = Line(reach.get_end(), badges[1].get_top() + UP * 0.02, stroke_width=0)
        reach.put_start_and_end_on(decision[0][1].get_bottom() + RIGHT * 0.6, badges[1].get_top() + UP * 0.55)
        with self.line("s6"):
            self.play(Create(reach), run_time=1.0)
            self.play(badges[1].animate.set_stroke(opacity=0.3), run_time=0.4)
        redo = node("Bob's agent, the next day", "Render invoice PDFs", CARD, width=2.8, chars=24, size=20)
        redo.next_to(badges[1], RIGHT, buff=0.3).shift(UP * 0.9)
        redo[0][1].set_stroke(CLAY, 2.5)
        redo[2].set_color(CLAY)
        with self.line("s7"):
            self.play(badges[1].animate.set_stroke(opacity=1), FadeIn(redo, shift=UP * 0.2), run_time=0.7)
        ask = VGroup(bubble(2.9, 0.75, CARD), sans("why did we switch?", 20, INK))
        ask[1].move_to(ask[0][0])
        ask.next_to(chen[0], UP, buff=0.5).shift(LEFT * 0.4)
        qmark = serif("?", 72, CLAY).next_to(ask, LEFT, buff=0.3)
        with self.line("s8"):
            self.play(FadeOut(other), FadeOut(redo), FadeOut(reach), FadeIn(ask, shift=UP * 0.15), run_time=0.6)
            self.play(FadeIn(qmark, scale=0.7), run_time=0.5)
        # Where the answer is: a chat, an issue, a Notion page, scattered and fading.
        scattered = VGroup(
            VGroup(bubble(2.4, 0.7, CARD), sans("so, PDFs or not?", 17, INK)),
            node(f"GitHub · issue #{f['issue']['ext'].rsplit('#', 1)[1]}", clip(f["issue"]["title"], 6), WASH["github"], width=2.9, chars=26, size=17),
            node("Notion · row", "Tell finance about Stripe invoice PDFs", WASH["notion"], width=2.9, chars=26, size=17),
        )
        scattered[0][1].move_to(scattered[0][0][0])
        for m, (x, y) in zip(scattered, ((-4.4, 2.6), (0.6, 2.9), (4.6, 2.45))):
            m.move_to(RIGHT * x + UP * y)
        with self.line("s9", gap=0.5):
            self.play(FadeOut(decision), LaggedStart(*[FadeIn(m, shift=DOWN * 0.2) for m in scattered], lag_ratio=0.3), run_time=1.2)
            self.play(scattered.animate.set_opacity(0.2), run_time=1.4, rate_func=linear)


class Product(Voiced):
    SCRIPT = "product"

    def construct(self):
        f = facts()
        word = serif("Commons", 110, medium=True)
        with self.line("r1"):
            self.play(FadeIn(word, scale=0.96), run_time=0.8, rate_func=SMOOTH)
        mem = card(3.4, 1.35)
        mem_t = VGroup(serif("One memory", 40), sans("under every agent", 16, MUTED)).arrange(DOWN, buff=0.1)
        hub = VGroup(mem, mem_t.move_to(mem[1])).move_to(DOWN * 0.2)
        names = list(f["names"].values())
        agents = ("Claude Code", "Codex", "Kiro")
        xs = (-4.8, 0.0, 4.8)
        teams = []
        for n, a, x in zip(names, agents, xs):
            b = badge()
            g = VGroup(b, sans(f"{n}'s {a}", 17, INK).next_to(b, DOWN, buff=0.12)).move_to(RIGHT * x + DOWN * 2.35)
            teams.append(g)
        links = [Line(t[0].get_top(), mem[1].get_bottom() + RIGHT * (x * 0.12), stroke_color=INK, stroke_width=1.6) for t, x in zip(teams, xs)]
        with self.line("r2"):
            self.play(word.animate.scale(0.34).to_corner(UP + LEFT, buff=0.45), FadeIn(hub, scale=0.95), run_time=0.8, rate_func=SMOOTH)
            self.play(LaggedStart(*[FadeIn(t, shift=UP * 0.2) for t in teams], lag_ratio=0.15), run_time=0.8)
            self.play(LaggedStart(*[Create(ln) for ln in links], lag_ratio=0.15), mem[1].animate.set_stroke(CLAY, 2.5), run_time=0.8)
        gh = node(f"GitHub · issue #{f['issue']['ext'].rsplit('#', 1)[1]}", clip(f["issue"]["title"], 6), WASH["github"], width=2.9, chars=26, size=17).move_to(LEFT * 4.3 + UP * 1.7)
        nt = node("Notion · row", "Tell finance about Stripe invoice PDFs", WASH["notion"], width=2.9, chars=26, size=17).move_to(RIGHT * 4.3 + UP * 1.7)
        with self.line("r3"):
            self.play(FadeIn(gh, shift=DOWN * 0.2), FadeIn(nt, shift=DOWN * 0.2), run_time=0.5)
            self.play(gh.animate.scale(0.45).move_to(mem[1].get_left() + RIGHT * 0.55 + UP * 0.25).set_opacity(0.0),
                      nt.animate.scale(0.45).move_to(mem[1].get_right() + LEFT * 0.55 + UP * 0.25).set_opacity(0.0), run_time=1.0, rate_func=SMOOTH)
            sources = sans("+ GitHub and Notion", 16, MUTED).next_to(hub, UP, buff=0.2)
            self.play(FadeIn(sources), run_time=0.4)
        keep = sans("your agents stay the same", 18, MUTED).next_to(VGroup(*teams), UP, buff=0.15)
        with self.line("r4", gap=0.4):
            self.play(*[t[0][0][1].animate.set_fill(WASH["agent"], 1) for t in teams], run_time=0.4)
            self.play(FadeIn(keep), run_time=0.4)


# =====================================================================================================
# Evidence: the same questions, scored.
# =====================================================================================================

class Scorecard(Voiced):
    SCRIPT = "evidence"

    def construct(self):
        f = facts()
        ba = f["before_after"]
        qs = ba["questions"]
        head = VGroup(sans("An agent, no memory", 20, MUTED), sans("Commons' memory", 20, INK, bold=True))
        rows = VGroup()
        for q in qs:
            marks = VGroup(*[sans("✓" if side["counts"] else "✗", 34, INK if side["counts"] else MUTED) for side in (q["without"], q["with"])])
            rows.add(VGroup(sans(q["question"], 24, INK), marks))
        x_q, x_a, x_b = -6.0, 2.2, 5.2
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

        with self.line("q3"):
            self.play(FadeIn(title), run_time=0.4)
            self.play(LaggedStart(*[FadeIn(d, scale=0.4) for d in dots.values()], lag_ratio=0.004), Create(edges, lag_ratio=0.01),
                      FadeIn(legend), FadeIn(totals), run_time=2.2)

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
            self.play(cloud.animate.set_opacity(0.35), FadeOut(legend), run_time=0.4)
            zoom = min(2.0, 4.5 / max(focus.width, focus.height, 0.5))
            shift = (LEFT * 0.6 + DOWN * 0.2) - focus.get_center()
            self.play(cloud.animate.scale(zoom, about_point=focus.get_center()).shift(shift), run_time=1.1, rate_func=SMOOTH)
            supers = [Line(dots[a].get_center(), dots[b].get_center(), stroke_color=CLAY, stroke_width=4) for (_, a), (_, b) in zip(decisions, decisions[1:])]
            basis = [Line(dots[c["decision"]].get_center(), dots[c["why"]].get_center(), stroke_color=CLAY, stroke_width=2.5) for c in chain if c["why"] is not None]
            for k, (_, d) in enumerate(decisions):
                self.play(dots[d].animate.set_color(CLAY).set_opacity(1).scale(1.3), *([Create(supers[k - 1])] if k > 0 else []), run_time=0.3)
            self.play(LaggedStart(*[Create(b) for b in basis], lag_ratio=0.15),
                      *[dots[c["why"]].animate.set_color(CLAY).set_opacity(1).scale(1.15) for c in chain if c["why"] is not None], run_time=0.7)
            VGroup(clock, proof).arrange(DOWN, buff=0.2, aligned_edge=LEFT).to_corner(DOWN + RIGHT, buff=0.7).shift(UP * 1.1)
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
        q = serif("Why did we switch to Stripe invoices?", 40).to_edge(UP, buff=0.3)
        across = sans("one traversal, across every agent, GitHub, and Notion", 17, MUTED).next_to(q, DOWN, buff=0.12)

        def light(n):
            return n[0][1].animate.set_stroke(CLAY, 3)

        def hop(ln):
            return [ShowPassingFlash(ln.copy().set_stroke(CLAY, 6), time_width=0.6), ln.animate.set_stroke(CLAY, 2.6).set_fill(CLAY)]

        basis = [("d0", "issue"), ("d0", "fa"), ("d0", "fb"), ("d0", "fs"), ("d1", "fs"), ("d1", "fd")]
        with self.line("f3", gap=1.0):
            self.play(FadeIn(q, shift=DOWN * 0.1), FadeIn(across), LaggedStart(*[FadeIn(nodes[k][0], scale=0.95) for k in path_keys], lag_ratio=0.05),
                      run_time=0.9)
            self.play(LaggedStart(*[Create(ln) for (a, b), ln in lines.items() if a in path_keys[:3]], lag_ratio=0.06),
                      FadeIn(VGroup(*[lb for (a, b), lb in label_of.items() if a in path_keys[:3]])), run_time=0.8)
            self.play(light(nodes["d0"][0]), run_time=0.3)
            self.play(*hop(lines[("d0", "d1")]), light(nodes["d1"][0]), run_time=0.5)
            self.play(*hop(lines[("d1", "d2")]), light(nodes["d2"][0]), run_time=0.5)
            self.play(*[a for e in basis for a in hop(lines[e])], *[light(nodes[k][0]) for k in ("issue", "fa", "fb", "fs", "fd")], run_time=0.8)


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
        host = VGroup(server(0.9), sans("a hosted platform for teams", 24, INK)).arrange(RIGHT, buff=0.4).move_to(DOWN * 1.0)
        later = sans("later", 18, MUTED).next_to(host, UP, buff=0.2, aligned_edge=LEFT)
        with self.line("g1"):
            self.play(FadeIn(title), FadeIn(src_l), LaggedStart(*[FadeIn(s, shift=UP * 0.15) for s in sources], lag_ratio=0.12), run_time=1.0)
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
