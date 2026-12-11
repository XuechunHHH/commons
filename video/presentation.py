"""The animated parts of the Commons video, as Manim scenes (plan: video/presentation.md). The
rest of the cut is live recordings of the site (video/record_site.mjs), and video/assemble.py
joins them and lays the narration and captions on top.

Every number and name on screen comes from the committed sample: video/facts.mjs and
video/real_graph.mjs read data/billing-rewrite.rl through Relate's Node.js build, video/grow_graph.mjs
replays the sample's events into a fresh store, and `facts()` runs them again before every render.
The render stops if the narration disagrees with the data.

    uv run --with manim --with networkx manim -qh --media_dir video/media video/presentation.py Story Product GrowGraph Chain Check Terminals Proof EndCard
"""

from __future__ import annotations

import json
import os
import textwrap
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from look import (  # noqa: E402
    CARD, CLAY, HAIRLINE, INK, MONO, MUTED, PAPER, SERIF, WASH, Voiced, arrow, bubble, card, clip, edge_label, envelope,
    mono, node, node_height, person, pill, sans, serif, server, terminal,
)
from manim import (  # noqa: E402
    DOWN, LEFT, RIGHT, UP, Circle, Create, DashedLine, Dot, FadeIn, FadeOut, LaggedStart, Line, ReplacementTransform,
    Indicate, RoundedRectangle, ShowPassingFlash, Text, VGroup, Write, linear, rate_functions,
)
from narration import text  # noqa: E402

HERE = Path(__file__).parent
SMOOTH = rate_functions.ease_in_out_sine
# How long the first line's voice plays over the cover, before the story's first frame.
LEAD = 0.45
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
    subprocess.run([node_bin, str(HERE / "grow_graph.mjs")], check=True)
    f = json.loads((HERE / "facts.json").read_text())
    g = json.loads((HERE / "graph.json").read_text())
    tests = json.loads((HERE / "tests.json").read_text())
    grow = json.loads((HERE / "grow.json").read_text())
    f["graph"], f["tests"], f["grow"] = g, tests, grow

    issue_no = f["issue"]["ext"].rsplit("#", 1)[1]
    # The story: the sample's three people, each with an agent, and Ana's decision.
    sample = json.loads((HERE.parent / "data" / "sample-events.json").read_text())
    names = {e["body"]["member"]: e["body"]["name"].split()[0] for e in sample["events"] if e["kind"] == "MemberAdded"}
    agents = {}
    for e in sample["events"]:
        if e.get("agent"):
            agents.setdefault(e["author"], set()).add(e["agent"])
    assert list(names.values()) == ["Ana", "Bob", "Chen"] and "Ana, Bob, and Chen" in text("story", "s2"), names
    # The finance team is always "the finance team", never bare "finance".
    assert all("finance team" in text("story", k) for k in ("s3", "s4")), (text("story", "s3"), text("story", "s4"))
    for member, agent in (("ana", "claude"), ("bob", "codex"), ("chen", "kiro")):
        assert agent in agents.get(member, set()), (member, agents)
    assert f["decisionEvent"]["author"] == "ana" and f["decisionEvent"]["agent"] == "claude", f["decisionEvent"]
    assert f["question"] == "Use Stripe invoices, not our own PDFs" and "chose Stripe invoices" in text("story", "s3b")
    f["names"] = names
    # The one flag check finds: Ana's decision, Changed, because the PDF request changed on Dec 10.
    flags = f["check"]["flags"]
    assert len(flags) == 1 and flags[0]["kind"] == "changed" and flags[0]["choice"] == f["question"], flags
    assert flags[0]["reason"] == f"Rests on GitHub #{issue_no}, which changed on Dec 10.", flags[0]
    assert "VAT number" in flags[0]["evidence"]["now"] and "VAT number" in text("story", "s4"), flags[0]["evidence"]
    assert "VAT number" not in flags[0]["evidence"]["used"] and "VAT number" in text("demo", "d4"), flags[0]["evidence"]
    assert "One decision needs a check" in text("demo", "d2") and "told the rule changed" in text("demo", "d6")
    assert "one query on Relate" in text("chain", "h4")
    # The replay: every event of the sample, in order, ending at the committed file's counts, and the
    # committed file opened read-only gives the same answer.
    last = grow["steps"][-1]["totals"]
    assert last["events"] == len(sample["events"]) and f"{last['events']} events" in text("grow", "p1"), last
    assert last["nodes"] == len(g["nodes"]) and last["rels"] == len(g["rels"]), (last, len(g["nodes"]), len(g["rels"]))
    assert grow["opened"] == [{"n": last["nodes"]}] and grow["store"] == g["store"], grow["opened"]
    assert "one Relate file" in text("grow", "p3")
    # The terminal agents on the card are ones `commons run` knows, and the line is the README's.
    for name in ("claude", "codex", "kiro", "gemini", "qwen"):
        assert name in tests["agents"], (name, tests["agents"])
    assert "npx @commons-memory/cli run claude" in (HERE.parent / "README.md").read_text()
    # The check time shows on screen: it must be a real measurement on a quiet machine.
    assert 0.3 <= f["check"]["medianMs"] <= 1.5, f["check"]
    assert f["issue"]["nodes"] == 1 and f["issue"]["id"] == f["issue"]["derivedId"], f["issue"]
    # The chain is three decisions; the oldest rests on nothing.
    hops = sorted({c["hop"] for c in g["chain"]})
    assert hops == [0, 1, 2] and all(c["why"] is None for c in g["chain"] if c["hop"] == 2), g["chain"]
    assert tests["failed"] == 0 and tests["passed"] > 0 and len(tests["agents"]) > 0, tests
    # The check beat shows the committed query, timed on the sample, and its four flags.
    q = f["checkQuery"]
    assert q["sameAsBuilt"] and q["decisions"] == f["check"]["decisions"] == 2, q
    assert 0.2 <= q["medianMs"] <= 1.5, q
    assert "one graph query over every current decision" in text("check", "c1")
    assert "changed, contradicted, no evidence, or agent-only" in text("check", "c2")
    # The proof beat: the test count it says is a floor of the count `npm run check` passed.
    assert tests["passed"] >= 1500 and "over 1,500 tests" in text("proof", "m3"), tests
    assert "same core on Relate" in text("proof", "m2") or "one core on Relate" in text("proof", "m2")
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
        with self.line("s2", lead=LEAD):
            self.play(LaggedStart(*[Create(p[0]) for p in people], lag_ratio=0.2), FadeIn(app), run_time=0.9)
            self.play(*[FadeIn(p[1], shift=UP * 0.1) for p in people], run_time=0.3)
            self.play(LaggedStart(*[FadeIn(b, shift=LEFT * 0.2) for b in badges], lag_ratio=0.2), run_time=0.7)
            self.play(LaggedStart(*[FadeIn(t, shift=DOWN * 0.1) for t in tags], lag_ratio=0.3), run_time=0.9)
        request = node("the finance team's request, on GitHub", "Invoices as PDFs", WASH["github"], width=3.6, chars=26, size=22).move_to(RIGHT * 2.9 + UP * 1.9)
        decision = node("Ana's agent decides", "Use Stripe invoices", CARD, width=3.3, chars=26, size=22).move_to(LEFT * 2.9 + UP * 1.9)
        based = arrow(decision[0][1].get_right(), request[0][1].get_left(), INK, 1.8)
        with self.line("s3"):
            self.play(FadeOut(app), FadeIn(request, shift=DOWN * 0.2), run_time=0.6)
            self.play(Indicate(request[2], color=CLAY, scale_factor=1.04), run_time=0.9)
        with self.line("s3b"):
            self.play(ReplacementTransform(badges[0].copy(), decision), Create(based), run_time=0.9, rate_func=SMOOTH)
        changed = node("the finance team's request · changed", "Every PDF must show the VAT number", WASH["github"], width=3.6, chars=24, size=20).move_to(request)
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
            # The wordmark keeps growing a little while the line plays, so the frame isn't still.
            self.play(word.animate.scale(1.05), run_time=1.3, rate_func=linear)
        mem_t = VGroup(serif("One shared memory", 36), sans("that checks itself", 16, CLAY)).arrange(DOWN, buff=0.1)
        # The card fits its text, with padding on every side.
        mem = card(mem_t.width + 0.9, mem_t.height + 0.6)
        hub = VGroup(mem, mem_t.move_to(mem[1])).move_to(UP * 0.3)
        names = list(f["names"].values())
        teams = []
        for n, a, x in zip(names, ("Claude Code", "Codex", "Kiro"), (-4.8, 0.0, 4.8)):
            b = badge()
            teams.append(VGroup(b, sans(f"{n}'s {a}", 17, INK).next_to(b, DOWN, buff=0.12)).move_to(RIGHT * x + DOWN * 2.3))
        links = [Line(t[0].get_top(), mem[1].get_bottom() + RIGHT * (x * 0.12), stroke_color=INK, stroke_width=1.6) for t, x in zip(teams, (-4.8, 0.0, 4.8))]
        with self.line("r2", gap=0.3):
            self.play(word.animate.scale(0.7).to_edge(UP, buff=0.4), FadeIn(hub, scale=0.95), run_time=0.7, rate_func=SMOOTH)
            self.play(LaggedStart(*[FadeIn(t, shift=UP * 0.2) for t in teams], lag_ratio=0.15), LaggedStart(*[Create(ln) for ln in links], lag_ratio=0.15), run_time=0.9)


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


class GrowGraph(Voiced):
    """How it works, part one: the question, then the proof. The sample's 56 events replay in order
    into a fresh store, each adding its nodes and relationships, from video/grow.json. It ends on
    the committed file opened the way data/README.md shows, with the query's real answer."""

    SCRIPT = "grow"

    def construct(self):
        import math

        import networkx as nx

        f = facts()
        grow = f["grow"]
        steps = grow["steps"]
        labels = {n["id"]: n for s in steps for n in s["nodes"]}
        rels = [r for s in steps for r in s["rels"]]
        G = nx.Graph()
        G.add_nodes_from(labels)
        G.add_edges_from((r["a"], r["b"]) for r in rels)
        # Each connected part gets its own seeded force layout: the largest fills the middle, the
        # small ones sit beside it. Nodes with no relationship go on a ring around them.
        parts = sorted((c for c in nx.connected_components(G) if len(c) > 1), key=len, reverse=True)
        alone = sorted((i for i in labels if G.degree(i) == 0), key=lambda i: (labels[i]["label"], i))
        center = LEFT * 2.2 + DOWN * 0.35
        at = {}
        for k, part in enumerate(parts):
            pos = nx.spring_layout(G.subgraph(part), seed=7, iterations=400)
            xs = [p[0] for p in pos.values()]
            ys = [p[1] for p in pos.values()]
            cx, cy = (max(xs) + min(xs)) / 2, (max(ys) + min(ys)) / 2
            span = max(max(xs) - min(xs), max(ys) - min(ys)) or 1.0
            size = 4.4 if k == 0 else 0.7
            origin = center if k == 0 else center + RIGHT * 2.2 + DOWN * (2.0 - 0.9 * (k - 1))
            for i, p in pos.items():
                at[i] = origin + RIGHT * (p[0] - cx) * size / span + UP * (p[1] - cy) * size / span
        for k, i in enumerate(alone):
            a = 2 * math.pi * k / len(alone)
            at[i] = center + RIGHT * 3.1 * math.cos(a) + UP * 3.1 * math.sin(a)
        # Each node is coloured by where it came from: an agent's memory, GitHub, Notion, or a person.
        actor = {n["id"]: st["actor"] for st in steps for n in st["nodes"]}
        agents = {"claude", "codex", "kiro"}

        def kind(n):
            if n["system"] in ("github", "notion"):
                return n["system"]
            if n["label"] in ("Decision", "Fact", "Task", "Member", "WorkItem", "Handoff"):
                return "agent" if actor[n["id"]] in agents else "person"
            return "other"

        colors = {"agent": "#4f7fb0", "github": "#8b8579", "notion": "#d9a21b", "person": "#6f9a68", "other": "#d6d1c7"}
        dot = {i: Dot(at[i], radius=0.07 if kind(n) != "other" else 0.04, color=colors[kind(n)]) for i, n in labels.items()}

        def edge(r):
            return Line(at[r["a"]], at[r["b"]], stroke_color="#cfc9bd", stroke_width=1.0)

        title = VGroup(mono(grow["store"], 26, INK), sans(f"the sample's {len(steps) - 1} events, replayed by where they came from", 18, MUTED))
        title.arrange(DOWN, buff=0.08, aligned_edge=LEFT).to_corner(UP + LEFT, buff=0.45)
        X = 1.75  # the left edge of the panel on the right

        def counter(t):
            rows = [(t["events"], "events"), (t["nodes"], "nodes"), (t["rels"], "relationships")]
            g = VGroup(*[VGroup(serif(str(v), 50), sans(w, 17, MUTED)).arrange(DOWN, buff=0.02, aligned_edge=LEFT) for v, w in rows])
            g.arrange(RIGHT, buff=0.55, aligned_edge=DOWN)
            return g.move_to(RIGHT * X + UP * 2.55, aligned_edge=LEFT)

        def term(word, plain, small):
            return VGroup(sans(word, 19, INK, bold=True), sans(plain, 16, INK), mono(small, 12, MUTED)).arrange(DOWN, buff=0.05, aligned_edge=LEFT)

        # What the three words mean. Every relationship type named is one the replay adds.
        types = {r["type"] for r in rels}
        named = ["SUPERSEDES", "BASED_ON", "SOURCE", "CONTRADICTS"]
        assert set(named) <= types, types
        first_agent_fact = next(st for st in steps if st["kind"] == "FactAdded" and st["actor"] in agents)
        assert first_agent_fact["actor"] == "claude" and f["names"]["ana"] == "Ana", first_agent_fact
        terms = VGroup(term("An event", "one signed write, like Ana's agent saving a fact", "FactAdded, by ana, with claude"),
                       term("A node", "a decision, fact, task, member, or source item", ":Decision  :Fact  :Task  :Member  :SourceItem"),
                       term("A relationship", "a link between two nodes", "  ".join(named))).arrange(DOWN, buff=0.22, aligned_edge=LEFT)
        terms.move_to(RIGHT * X + UP * 0.75, aligned_edge=LEFT)

        def key(c, words):
            return VGroup(Dot(radius=0.08, color=colors[c]), sans(words, 16, INK)).arrange(RIGHT, buff=0.15)

        keys = {"agent": key("agent", "agent memories: Claude Code, Codex, Kiro"), "github": key("github", "GitHub issues and pull requests"),
                "notion": key("notion", "Notion pages and rows"), "person": key("person", "people, and what they wrote"),
                "other": key("other", "events, sources, and versions")}
        legend = VGroup(*[keys[k] for k in ("person", "agent", "github", "notion", "other")]).arrange(DOWN, buff=0.12, aligned_edge=LEFT)
        legend.move_to(RIGHT * X + DOWN * 1.75, aligned_edge=LEFT)

        count = counter(steps[0]["totals"])
        # The question, tied to the demo: the decision, the request it rests on, now changed.
        ev = f["check"]["flags"][0]["evidence"]
        dec = node("Ana's decision", "Use Stripe invoices", CARD, width=3.2, chars=24, size=21).move_to(LEFT * 3.0 + UP * 0.4)
        req = node("the finance team's request · changed", "Every PDF must show the VAT number", WASH["github"], width=3.6, chars=24, size=19)
        req.move_to(RIGHT * 3.0 + UP * 0.4)
        req[0][1].set_stroke(CLAY, 2.5)
        link = arrow(dec[0][1].get_right(), req[0][1].get_left(), INK, 1.8)
        qm = serif("?", 64, CLAY).next_to(link, DOWN, buff=0.15)
        assert "VAT number" in ev["now"], ev
        with self.line("h1", gap=0.15):
            self.play(FadeIn(dec, shift=RIGHT * 0.1), FadeIn(req, shift=LEFT * 0.1), Create(link), run_time=0.7)
            self.play(FadeIn(qm, scale=0.7), run_time=0.4)

        # The events, grouped by where they came from, as sources plug in: the team's own writes,
        # then the agents' memories, then GitHub, then Notion. Each group keeps the events' order.
        # A relationship is drawn once both its ends are, so the counts are always the drawn graph's,
        # and they end at the committed file's.
        events = json.loads((HERE.parent / "data" / "sample-events.json").read_text())["events"]
        assert [st["kind"] for st in steps[1:]] == [e["kind"] for e in events], "grow.json and the sample disagree"

        def origin(e):
            return e["body"].get("system") or ("agent" if e.get("agent") else "person")

        phases = [("person", "the team: people, tasks, decisions"), ("agent", "agent memories plug in"),
                  ("github", "GitHub plugs in"), ("notion", "Notion plugs in")]
        groups = {k: [st for st, e in zip(steps[1:], events) if origin(e) == k] for k, _ in phases}
        assert sum(len(g) for g in groups.values()) == len(events), {k: len(g) for k, g in groups.items()}
        seen = {n["id"] for n in steps[0]["nodes"]}
        drawn: set[int] = set()
        totals = {"events": 0, "nodes": len(seen), "rels": 0}
        stage = None

        def replay(chunk):
            nonlocal count
            for st in chunk:
                seen.update(n["id"] for n in st["nodes"])
                ready = [i for i, r in enumerate(rels) if i not in drawn and r["a"] in seen and r["b"] in seen]
                drawn.update(ready)
                totals.update(events=totals["events"] + 1, nodes=len(seen), rels=len(drawn))
                new = counter(totals)
                # The numbers change at once, like a counter, not by morphing one glyph into another.
                self.remove(count)
                self.add(new)
                count = new
                anims = [FadeIn(dot[n["id"]], scale=0.3) for n in st["nodes"]] + [Create(edge(rels[i])) for i in ready]
                self.play(*anims, run_time=0.075, rate_func=linear) if anims else self.wait(0.075)

        def phase(k, words):
            nonlocal stage
            tag = sans(words, 17, CLAY).next_to(legend, UP, buff=0.18, aligned_edge=LEFT)
            anims = [FadeIn(tag, shift=UP * 0.08), FadeIn(keys[k], shift=LEFT * 0.1)]
            if stage is not None:
                anims.append(FadeOut(stage))
            stage = tag
            self.play(*anims, run_time=0.15)
            replay(groups[k])

        story = VGroup(dec, req, link, qm)
        with self.line("p1", gap=0.1):
            self.play(story.animate.scale(0.25).move_to(center).set_opacity(0), FadeIn(title), FadeIn(count), FadeIn(terms[0]),
                      FadeIn(keys["other"]), *[FadeIn(dot[n["id"]]) for n in steps[0]["nodes"]], run_time=0.4)
            phase(*phases[0])
            phase(*phases[1])
        with self.line("p2", gap=0.2):
            self.play(FadeIn(terms[1], shift=LEFT * 0.1), FadeIn(terms[2], shift=LEFT * 0.1), run_time=0.3)
            phase(*phases[2])
            phase(*phases[3])
        assert totals == steps[-1]["totals"] and len(drawn) == len(rels), (totals, steps[-1]["totals"])
        legend.add(stage)
        # The committed file, opened read-only, and the query's real answer.
        rows = grow["opened"]
        code = VGroup(
            sans("Open it yourself, from the repo, as data/README.md shows", 17, MUTED),
            mono(f'Database.open("{grow["store"]}", {{ readOnly: true }})', 21, INK),
            mono(f'  .connect().query("{grow["query"]}").rows', 21, INK),
            mono(f"→ [ {{ n: {rows[0]['n']} }} ]", 23, CLAY),
        ).arrange(DOWN, buff=0.2, aligned_edge=LEFT)
        code[2].shift(RIGHT * 0.5)
        box = card(code.width + 0.9, code.height + 0.8)
        snippet = VGroup(box, code.move_to(box[1])).to_edge(DOWN, buff=1.15)
        cloud = VGroup(*dot.values(), *[m for m in self.mobjects if isinstance(m, Line) and m is not link])
        with self.line("p3", gap=0.35):
            self.play(cloud.animate.scale(0.46).move_to(LEFT * 2.4 + UP * 0.95), count.animate.scale(0.8).move_to(RIGHT * 3.6 + UP * 1.1),
                      FadeOut(terms), FadeOut(legend), run_time=0.7, rate_func=SMOOTH)
            self.play(FadeIn(snippet, shift=UP * 0.15), run_time=0.6)
            self.play(Indicate(count[1][0], color=CLAY, scale_factor=1.08), run_time=0.6)


def short(label: str, text: str, fill: str = CARD, width: float = 2.6) -> VGroup:
    """A node with a 2 to 4 word label, and its kind small above it."""
    return node(label, text, fill, width=width, chars=22, size=22)


class Chain(Voiced):
    """How it works, part two: one decision, what it replaced, and the two facts that matter."""

    SCRIPT = "chain"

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
        facts_ = [short("the request on GitHub", "Finance team: PDF needed", WASH["github"], 2.9).move_to(LEFT * 5.0 + DOWN * 1.1),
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
        # The graph math, each with its Cypher, small, and a measured time. why and check are
        # measured on the sample by facts.mjs; ask's time is the bench's, from packages/bench/RESULTS.md.
        bench = (HERE.parent / "packages" / "bench" / "RESULTS.md").read_text()
        assert "| Vector search, top 10 of about 60,000 facts, plus author and decisions | 10 ms (84 ms) |" in bench
        ask = (HERE.parent / "packages" / "core" / "src" / "queries" / "ask-vector-facts.cypher").read_text()
        ask_line = next(ln for ln in ask.splitlines() if ln.startswith("CALL db.index.vector.queryNodes"))

        def math(head, ms, what, cypher):
            top = VGroup(sans(head, 19, INK, bold=True), sans(ms, 19, CLAY, bold=True)).arrange(RIGHT, buff=0.2)
            code = VGroup(*[mono(ln, 11, MUTED) for ln in textwrap.wrap(cypher, 62)]).arrange(DOWN, buff=0.04, aligned_edge=LEFT)
            return VGroup(top, sans(what, 15, MUTED), code).arrange(DOWN, buff=0.05, aligned_edge=LEFT)

        why_q = "MATCH (d:Decision {choice: $choice})-[:SUPERSEDES*0..]->(old:Decision)-[:BASED_ON]->(why)"
        assert why_q in f["cypher"], f["cypher"]
        stats = VGroup(
            math("why", f"{tim['medianMs']:.2f} ms", "a variable-length walk: SUPERSEDES back, then BASED_ON", why_q),
            math("check", f"{chk['medianMs']:.2f} ms", "one pass over current decisions, comparing source versions",
                 next(ln for ln in f["checkQuery"]["cypher"].splitlines() if ln.startswith("MATCH (d:Decision)"))),
            math("ask", "10 ms at 60,000 facts", "cosine similarity on all-MiniLM-L6-v2 embeddings, then a walk", ask_line),
            sans(f"why and check on the sample, median of {tim['runs']} runs; ask from the bench", 13, MUTED),
        ).arrange(DOWN, buff=0.14, aligned_edge=LEFT)
        if stats.width > 5.0:
            stats.scale_to_fit_width(5.0)
        stats.move_to(RIGHT * 1.35 + DOWN * 1.25, aligned_edge=LEFT)
        changed = sans("changed", 15, CLAY).next_to(facts_[0], DOWN, buff=0.1)
        with self.line("h4", gap=0.15):
            self.play(light(d[0]), run_time=0.3)
            self.play(*hop(sup[0]), light(d[1]), run_time=0.45)
            self.play(*hop(sup[1]), light(d[2]), run_time=0.45)
            self.play(*[a for b in base for a in hop(b)], light(facts_[0]), light(facts_[1]), run_time=0.6)
            self.play(FadeIn(changed), FadeIn(stats, shift=UP * 0.1), run_time=0.4)


class Check(Voiced):
    """How it works, part three: check, the committed query over every current decision, timed on
    the sample, and the four flags it can raise, in plain words with their Relate labels."""

    SCRIPT = "check"

    def construct(self):
        f = facts()
        q = f["checkQuery"]
        title = VGroup(mono("check-decisions.cypher", 26, INK), sans("the real check query, timed on data/billing-rewrite.rl", 18, MUTED))
        title.arrange(DOWN, buff=0.08, aligned_edge=LEFT).to_corner(UP + LEFT, buff=0.45)
        body = [ln for ln in q["cypher"].splitlines() if ln and not ln.startswith("//")]
        code = VGroup(*[mono(ln, 12, INK) for ln in body]).arrange(DOWN, buff=0.07, aligned_edge=LEFT)
        code.scale_to_fit_width(6.1)
        box = card(code.width + 0.5, code.height + 0.5)
        query = VGroup(box, code.move_to(box[1])).move_to(LEFT * 3.35 + DOWN * 0.45)
        timing = VGroup(sans(f"{q['medianMs']:.2f} ms", 30, INK, bold=True),
                        sans(f"this query on the sample, median of {q['runs']} runs", 15, MUTED)).arrange(DOWN, buff=0.06, aligned_edge=LEFT)
        timing.next_to(query, UP, buff=0.2, aligned_edge=RIGHT)

        def flag(word, plain, relate, w=3.05, h=1.45):
            c = card(w, h)
            t = VGroup(sans(word, 26, INK, bold=True), sans(plain, 15, MUTED), mono(relate, 12, MUTED)).arrange(DOWN, buff=0.1, aligned_edge=LEFT)
            t.move_to(c[1].get_left() + RIGHT * 0.22, aligned_edge=LEFT)
            return VGroup(c, t)

        every = flag("Every current decision", "one that nothing replaced", ":Decision, no newer SUPERSEDES", w=6.3, h=1.2)
        flags = [flag("Changed", "a source it rests on changed", ":SourceItem, via BASED_ON"),
                 flag("Contradicted", "a later fact disagrees", ":Fact, CONTRADICTS"),
                 flag("No evidence", "nothing backs it", "no BASED_ON link"),
                 flag("Agent-only", "only agents vouch for it", ":Fact, no firsthand source")]
        grid = VGroup(VGroup(flags[0], flags[1]).arrange(RIGHT, buff=0.2), VGroup(flags[2], flags[3]).arrange(RIGHT, buff=0.2)).arrange(DOWN, buff=0.2)
        right = VGroup(every, grid).arrange(DOWN, buff=0.45).scale(0.92).move_to(RIGHT * 3.3 + DOWN * 0.3)
        with self.line("c1"):
            self.play(FadeIn(title), FadeIn(box), run_time=0.4)
            self.play(LaggedStart(*[FadeIn(ln, shift=RIGHT * 0.05) for ln in code], lag_ratio=0.08), run_time=1.5)
            self.play(FadeIn(every, shift=LEFT * 0.15), FadeIn(timing, shift=UP * 0.1), run_time=0.5)
        # The four words land as the voice says them.
        sample = pill("the sample's flag", CLAY, CARD, 13).move_to(flags[0][0][1].get_corner(UP + RIGHT) + LEFT * 0.75)
        with self.line("c2", gap=0.2):
            self.play(Indicate(every[1][0], color=CLAY, scale_factor=1.03), run_time=0.4)
            self.wait(0.3)
            for fl in flags:
                self.play(FadeIn(fl, scale=0.96), run_time=0.45)
                self.wait(0.35)
            self.play(flags[0][0][1].animate.set_stroke(CLAY, 2.6), FadeIn(sample), run_time=0.4)


class Proof(Voiced):
    """It isn't a mock-up: the web app, the command line, and the MCP server agents call all run
    @commons/core on Relate, and `npm run check` runs the tests (video/tests.json)."""

    SCRIPT = "proof"

    def construct(self):
        f = facts()
        tests = f["tests"]
        title = sans("What runs Commons", 22, MUTED).to_corner(UP + LEFT, buff=0.45)

        def box(word, small, w=3.75, h=1.15, stroke=None):
            c = card(w, h)
            if stroke:
                c[1].set_stroke(stroke, 2.4)
            t = VGroup(sans(word, 28, INK, bold=True), mono(small, 13, MUTED)).arrange(DOWN, buff=0.1)
            return VGroup(c, t.move_to(c[1]))

        apps = [box("Web app", "apps/web, Relate in WebAssembly"), box("Command line", "@commons-memory/cli"),
                box("MCP server", "commons mcp, for every agent")]
        top = VGroup(*apps).arrange(RIGHT, buff=0.4).move_to(UP * 1.75)
        core = box("One core", "@commons/core: check, why, recall", w=4.4, stroke=CLAY).move_to(DOWN * 0.35)
        relate = box("Relate", "graph database, one .rl file", w=4.4).move_to(DOWN * 2.3)
        links = [arrow(a[0][1].get_bottom(), core[0][1].get_top() + RIGHT * x, INK, 1.6) for a, x in zip(apps, (-1.2, 0.0, 1.2))]
        down = arrow(core[0][1].get_bottom(), relate[0][1].get_top(), INK, 1.6)
        passed = VGroup(sans(f"✓ {tests['passed']:,} tests pass", 26, INK, bold=True), mono("npm run check", 15, MUTED)).arrange(DOWN, buff=0.1, aligned_edge=LEFT)
        passed.next_to(core, RIGHT, buff=0.6)
        with self.line("m1", gap=0.15):
            self.play(FadeIn(title), LaggedStart(*[FadeIn(a, shift=DOWN * 0.15) for a in apps], lag_ratio=0.25), run_time=1.0)
        with self.line("m2", gap=0.15):
            self.play(LaggedStart(*[Create(ln) for ln in links], lag_ratio=0.2), FadeIn(core, scale=0.96), run_time=1.3)
            self.play(Create(down), FadeIn(relate, shift=UP * 0.1), run_time=0.8)
            self.play(*[ShowPassingFlash(ln.copy().set_stroke(CLAY, 5), time_width=0.6) for ln in [*links, down]], run_time=0.9)
        with self.line("m3", gap=0.3):
            self.play(FadeIn(passed, shift=LEFT * 0.15), run_time=0.5)
            self.play(Indicate(passed[0], color=CLAY, scale_factor=1.05), run_time=0.8)


# =====================================================================================================
# Terminal agents, and the end card.
# =====================================================================================================

class Terminals(Voiced):
    """Agents and tools: the one line for terminal agents, the ones tested and the others `commons run`
    knows, then the sources: watched now, facts from any tool with their link, and connectors to come."""

    SCRIPT = "terminals"

    def construct(self):
        f = facts()
        assert "gemini" in f["tests"]["agents"] and "qwen" in f["tests"]["agents"], f["tests"]["agents"]
        head = sans("Terminal agents", 22, MUTED)
        cmd_t = VGroup(mono("$", 40, MUTED), mono("npx @commons-memory/cli run claude", 40, INK)).arrange(RIGHT, buff=0.3)
        chip = card(cmd_t.width + 0.9, cmd_t.height + 0.7)
        chip[1].set_stroke(CLAY, 2.2)
        cmd = VGroup(chip, cmd_t.move_to(chip[1]))
        names = VGroup(sans("Claude Code · Codex · Kiro", 34, INK), pill("tested", INK, WASH["task"], 20)).arrange(RIGHT, buff=0.35)
        more = sans("plus Gemini CLI, Qwen Code, and more", 24, MUTED)
        top = VGroup(head, cmd, names, more).arrange(DOWN, buff=0.4)
        # The sources, as the README states them: what Commons watches, what agents bring in with a
        # link, and the connectors to come, which do not exist yet.
        readme = (HERE.parent / "README.md").read_text()
        assert "**Commons watches GitHub, Notion, and markdown folders for edits.** Facts from other tools keep their link" in readme

        def column(heading, items, note, fill=CARD, dashed=False):
            body = VGroup(sans(heading, 22, INK, bold=True), *[sans(i, 22, INK) for i in items], sans(note, 14, MUTED))
            body.arrange(DOWN, buff=0.14, aligned_edge=LEFT)
            c = card(max(body.width + 0.6, 3.9), body.height + 0.55, fill)
            if dashed:
                c[1].set_stroke(MUTED, 1.4).set_fill(fill, 0.6)
            return VGroup(c, body.move_to(c[1].get_left() + RIGHT * 0.3, aligned_edge=LEFT))

        cols = VGroup(column("Watched now", ["GitHub", "Notion", "Markdown folders"], "a change flags what rests on it", WASH["task"]),
                      column("Facts from any tool", ["Google Docs", "Slack", "Jira"], "an agent reads it, the fact keeps its link"),
                      column("Connectors coming soon", ["Google Drive", "Jira", "Confluence"], "not built yet", PAPER, dashed=True))
        cols.arrange(RIGHT, buff=0.35, aligned_edge=UP).move_to(DOWN * 1.15)
        heading = sans("Agents and sources", 22, MUTED).to_corner(UP + LEFT, buff=0.45)
        with self.line("t1", gap=0.15):
            self.play(FadeIn(head, shift=UP * 0.1), FadeIn(cmd, shift=UP * 0.1), run_time=0.6, rate_func=SMOOTH)
            self.play(FadeIn(names, shift=UP * 0.1), FadeIn(more, shift=UP * 0.1), run_time=0.6)
        with self.line("t3", gap=0.15):
            self.play(top.animate.scale(0.62).move_to(UP * 2.05), ReplacementTransform(head.copy(), heading), run_time=0.6, rate_func=SMOOTH)
            self.play(FadeIn(cols[0], shift=UP * 0.15), run_time=0.5)
            self.play(LaggedStart(*[Indicate(m, color=CLAY, scale_factor=1.06) for m in cols[0][1][1:4]], lag_ratio=0.3), run_time=1.2)
        with self.line("t4", gap=0.25):
            self.play(FadeIn(cols[1], shift=UP * 0.15), run_time=0.5)
            self.play(FadeIn(cols[2], shift=UP * 0.15), run_time=0.5)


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
