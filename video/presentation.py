"""The Commons video, parts 1 to 3 and the end card, as Manim scenes (plan: video/presentation.md).

Every number and name on screen comes from the committed sample: video/facts.mjs reads
data/billing-rewrite.rl through Relate's Node.js build and times the "why" traversal on it, and
`facts()` below runs it again before every render. The render stops if the narration says
something the data does not.

    uv run --with manim manim -qh --media_dir video/media video/presentation.py Part1 Part2 Part3 EndCard Part4Slot
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from look import (  # noqa: E402
    CARD, CLAY, HAIRLINE, INK, LINE_W, MONO, MUTED, WASH, Voiced, arrow, browser, bubble, card, clip, edge_label,
    envelope, laptop, mono, node, node_height, page_icon, person, pill, sans, serif, server, terminal,
)
from manim import (  # noqa: E402
    DOWN, LEFT, ORIGIN, RIGHT, UP, ArcBetweenPoints, Circle, Create, Dot, FadeIn, FadeOut, Flash, Indicate, LaggedStart, Line,
    MoveAlongPath, ReplacementTransform, RoundedRectangle, Text, ShowPassingFlash, Transform, VGroup, Write, linear, rate_functions,
    smooth,
)
from narration import text  # noqa: E402

HERE = Path(__file__).parent
SMOOTH = rate_functions.ease_in_out_sine


def facts() -> dict:
    """Runs video/facts.mjs on the committed store, then checks the narration against what it found."""
    node_bin = os.environ.get("NODE", "node")
    subprocess.run([node_bin, str(HERE / "facts.mjs")], check=True)
    f = json.loads((HERE / "facts.json").read_text())

    said = {k: text(p, k) for p, k in (("part3", "c3"), ("part3", "c5"), ("part3", "c6"), ("part3", "c7"), ("part3", "c9"))}
    words = {2: "two", 3: "three"}
    # c3: the sample's event count, spoken.
    assert f"{f['events']} events" in said["c3"] and f["nodes"]["events"] == f["events"], (f["events"], said["c3"])
    # c5, c6: two teammates imported the same issue, and the store has one node for it, with the derived ID.
    assert len(f["shared"]["authors"]) == 2 and "Two teammates" in said["c5"], f["shared"]
    assert f["shared"]["nodes"] == 1 and f["shared"]["id"] == f["shared"]["derivedId"], f["shared"]
    assert f["shared"]["type"] == "issue" and "same issue" in said["c5"], f["shared"]
    # c7: the question is about the decision the chain starts from.
    assert f["question"].startswith("Use Stripe invoices") and "Stripe invoices" in said["c7"], f["question"]
    # c9: two older decisions, then issue #9 and facts.
    older = len(f["chain"]) - 1
    assert f"{words[older]} older decisions" in said["c9"], (f["chain"], said["c9"])
    issue_no = f["issue"]["ext"].rsplit("#", 1)[1]
    assert f"issue #{issue_no}" in said["c9"] and f["issue"]["nodes"] == 1 and f["issue"]["id"] == f["issue"]["derivedId"], f["issue"]
    facts_on_path = {w["why"] for w in f["why"] if w["kind"] == "Fact"}
    numbers = {4: "four"}
    assert f"and {numbers[len(facts_on_path)]} facts" in said["c9"], (facts_on_path, said["c9"])
    kinds = {w["kind"] for w in f["why"]}
    assert kinds == {"SourceItem", "Fact"} and any(w["ref"] == f["issue"]["ext"] for w in f["why"]), f["why"]
    # c2: the decision's node ID is its event's ID.
    assert f["decisionEvent"]["id"] == f["decisionEvent"]["nodeId"], f["decisionEvent"]
    # Part 1 shows issue #9 and a real Notion row.
    assert any(n["title"] == "Tell finance about Stripe invoice PDFs" for n in f["notion"]), f["notion"]
    assert f["traversal"]["runs"] >= 100 and f["traversal"]["rows"] == len(f["why"]), f["traversal"]
    return f


def actor_label(m, s: str, size: int = 22):
    return sans(s, size, INK).next_to(m, DOWN, buff=0.22)


# =====================================================================================================
# Part 1: the problem, fast.
# =====================================================================================================

class Part1(Voiced):
    SCRIPT = "part1"
    GAP = 0.12

    def construct(self):
        f = facts()
        line = self.line
        names = ("Claude Code", "Codex", "Kiro")
        xs3 = (-4.6, 0.0, 4.6)
        terms = [terminal() .move_to(RIGHT * x + UP * 0.3) for x in xs3]
        labels = [actor_label(t, n) for t, n in zip(terms, names)]

        with line("a1"):
            self.play(LaggedStart(*[Create(t[0]) for t in terms], lag_ratio=0.2), run_time=0.8)
            self.play(*[FadeIn(VGroup(*t[1:])) for t in terms], *[FadeIn(lb, shift=UP * 0.1) for lb in labels], run_time=0.4)

        # A second Kiro splits off; the four sit in four slots.
        xs4 = (-5.1, -1.7, 1.7, 5.1)
        kiro2 = VGroup(terms[2].copy(), labels[2].copy())
        days = [sans(d, 22, MUTED) for d in ("Monday", "Tuesday", "Wednesday")]
        with line("a2"):
            for i in range(2):
                days[i].next_to(terms[i], UP, buff=0.3)
                self.play(FadeIn(days[i], shift=DOWN * 0.1), Indicate(terms[i][1], color=WASH["agent"], scale_factor=1.0), run_time=0.45)
                self.wait(0.35)
            self.add(kiro2)
            self.play(*[VGroup(t, lb).animate.move_to(RIGHT * x + UP * (0.3 - 0.0) + DOWN * 0.11)
                        for t, lb, x in zip(terms, labels, xs4[:3])],
                      VGroup(*kiro2).animate.move_to(RIGHT * xs4[3] + UP * 0.19), run_time=0.6, rate_func=SMOOTH)
            for i in range(2):
                days[i].generate_target()
                days[i].target.next_to(terms[i], UP, buff=0.3)
            days[2].next_to(VGroup(terms[2], kiro2[0]), UP, buff=0.3)
            self.play(*[d.animate.next_to(terms[i], UP, buff=0.3) for i, d in enumerate(days[:2])], FadeIn(days[2], shift=DOWN * 0.1), run_time=0.4)
        all_terms = [*terms, kiro2[0]]
        all_labels = [*labels, kiro2[1]]

        # Each memory bubble empties to a dot.
        bubbles = []
        for t in all_terms:
            b = VGroup(Circle(radius=0.36, stroke_color=INK, stroke_width=2, fill_color=CARD, fill_opacity=1),
                       Dot(radius=0.06, color=INK).shift(DOWN * 0.48 + LEFT * 0.18),
                       Dot(radius=0.035, color=INK).shift(DOWN * 0.62 + LEFT * 0.3))
            lines = VGroup(*[Line(LEFT * w, RIGHT * w, stroke_color=INK, stroke_width=2) for w in (0.2, 0.16, 0.2)]).arrange(DOWN, buff=0.08)
            b.add(lines.move_to(b[0]))
            b.move_to(t[0].get_corner(UP + RIGHT) + UP * 0.75 + RIGHT * 0.1)
            bubbles.append(b)
        with line("a3"):
            self.play(*[FadeOut(d) for d in days], *[FadeIn(b, scale=0.8) for b in bubbles], run_time=0.35)
            self.play(*[Transform(b[3], Dot(radius=0.04, color=INK).move_to(b[0])) for b in bubbles], run_time=0.7, rate_func=SMOOTH)

        # The reasons scatter: issue #9, a Notion row, a chat.
        group = VGroup(*all_terms, *all_labels, *bubbles)
        issue_c = node(f"GitHub · issue #{f['issue']['ext'].rsplit('#', 1)[1]}", f["issue"]["title"], WASH["github"], width=3.9, chars=26, size=24)
        notion_c = node("Notion · row", "Tell finance about Stripe invoice PDFs", WASH["notion"], width=3.9, chars=26, size=24)
        chat_text = sans("wait, why no PDFs?", 24, INK)
        chat_b = bubble(chat_text.width + 0.6, 0.8, CARD)
        chat_c = VGroup(chat_b, chat_text.move_to(chat_b[0]), sans("chat", 17, MUTED).next_to(chat_b[0], UP, buff=0.08, aligned_edge=LEFT))
        issue_c.move_to(LEFT * 4.2 + DOWN * 0.7)
        notion_c.move_to(RIGHT * 0.3 + DOWN * 1.5)
        chat_c.move_to(RIGHT * 4.6 + DOWN * 0.55)
        with line("a4"):
            self.play(group.animate.scale(0.72).move_to(UP * 1.85), run_time=0.5, rate_func=SMOOTH)
            self.play(LaggedStart(FadeIn(issue_c, shift=UP * 0.3), FadeIn(notion_c, shift=UP * 0.3), FadeIn(chat_c, shift=UP * 0.3), lag_ratio=0.35), run_time=1.0)
        qs = [sans("?", 30, INK).next_to(b[0], UP, buff=0.05) for b in bubbles]
        with line("a5"):
            self.play(issue_c.animate.shift(LEFT * 0.6 + DOWN * 0.4), notion_c.animate.shift(DOWN * 0.45),
                      chat_c.animate.shift(RIGHT * 0.3 + DOWN * 0.5), *[FadeIn(q, shift=UP * 0.1) for q in qs], run_time=1.1, rate_func=linear)
        question = serif("Why did we do this?", 84)
        with line("a6", gap=0.6):
            self.play(*[FadeOut(m) for m in self.others()], FadeIn(question, scale=0.96), run_time=0.7, rate_func=SMOOTH)


# =====================================================================================================
# Part 2: Commons.
# =====================================================================================================

class Part2(Voiced):
    SCRIPT = "part2"

    def construct(self):
        f = facts()
        line = self.line
        question = serif("Why did we do this?", 84)
        self.add(question)
        word = serif("Commons", 110, medium=True)
        with line("b1"):
            self.play(ReplacementTransform(question, word), run_time=0.9, rate_func=SMOOTH)

        mem = card(3.4, 1.35)
        mem_t = VGroup(serif("One memory", 40), sans("every agent, one project", 16, MUTED)).arrange(DOWN, buff=0.1)
        hub = VGroup(mem, mem_t.move_to(mem[1])).move_to(DOWN * 0.15)
        url = pill("commons-memory.pages.dev", INK, CARD, 20).move_to(UP * 2.35)
        names = ("Claude Code", "Codex", "Kiro", "Kiro")
        spots = (LEFT * 5.2 + UP * 1.0, LEFT * 5.2 + DOWN * 1.35, RIGHT * 5.2 + UP * 1.0, RIGHT * 5.2 + DOWN * 1.35)
        terms = [VGroup(terminal(1.9, 1.25), ) for _ in names]
        for t, n, s in zip(terms, names, spots):
            t.move_to(s)
            t.add(sans(n, 18, INK).next_to(t[0], DOWN, buff=0.12))
        links = [Line(t[0][0].get_edge_center(RIGHT if s[0] < 0 else LEFT), mem[1].get_edge_center(LEFT if s[0] < 0 else RIGHT),
                      stroke_color=INK, stroke_width=1.6) for t, s in zip(terms, spots)]
        with line("b2"):
            self.play(word.animate.scale(0.34).to_corner(UP + LEFT, buff=0.45), FadeIn(url, shift=DOWN * 0.1), run_time=0.7, rate_func=SMOOTH)
            self.play(FadeIn(hub, scale=0.95), LaggedStart(*[FadeIn(t, shift=(RIGHT if s[0] < 0 else LEFT) * 0.4) for t, s in zip(terms, spots)], lag_ratio=0.12), run_time=1.0)
            self.play(LaggedStart(*[Create(ln) for ln in links], lag_ratio=0.15), run_time=0.8)
            self.play(mem[1].animate.set_stroke(CLAY, 2.5), run_time=0.4)

        gh = node(f"GitHub · issue #{f['issue']['ext'].rsplit('#', 1)[1]}", clip(f["issue"]["title"], 5), WASH["github"], width=3.0, chars=26, size=18).move_to(LEFT * 1.8 + DOWN * 2.35)
        nt = node("Notion · row", "Tell finance about Stripe invoice PDFs", WASH["notion"], width=3.0, chars=26, size=18).move_to(RIGHT * 1.8 + DOWN * 2.35)
        src_links = [Line(s[0][1].get_top(), mem[1].get_bottom() + RIGHT * dx, stroke_color=INK, stroke_width=1.6) for s, dx in ((gh, -0.6), (nt, 0.6))]
        with line("b3"):
            self.play(hub.animate.shift(UP * 0.35), *[ln.animate.put_start_and_end_on(ln.get_start(), ln.get_end() + UP * 0.35) for ln in links], run_time=0.4)
            src_links = [Line(s[0][1].get_top(), mem[1].get_bottom() + RIGHT * dx, stroke_color=INK, stroke_width=1.6) for s, dx in ((gh, -0.6), (nt, 0.6))]
            self.play(FadeIn(gh, shift=UP * 0.5), FadeIn(nt, shift=UP * 0.5), run_time=0.7, rate_func=SMOOTH)
            self.play(*[Create(ln) for ln in src_links], run_time=0.5)

        # Everything folds into one browser, with Relate inside; a server off to the side sees only ciphertext.
        win = browser(6.2, 3.7).move_to(LEFT * 1.3 + DOWN * 0.05)
        addr = sans("commons-memory.pages.dev", 15, MUTED).move_to(win[0].get_top() + DOWN * 0.225)
        inner = VGroup(serif("One memory", 44), sans("no account", 20, MUTED)).arrange(DOWN, buff=0.18).move_to(win[0].get_center() + UP * 0.55)
        srv = server(1.2).move_to(RIGHT * 4.9 + UP * 0.2)
        srv_l = sans("sees ciphertext only", 20, CLAY).next_to(srv, DOWN, buff=0.25)
        wire = Line(win[0].get_right(), srv.get_left(), stroke_color=MUTED, stroke_width=1.5).set_opacity(0.8)
        with line("b4"):
            self.play(FadeOut(VGroup(*terms, *links, gh, nt, *src_links)), FadeOut(url), ReplacementTransform(hub, VGroup(win, inner)), run_time=0.7, rate_func=SMOOTH)
            self.play(FadeIn(addr), Create(wire), FadeIn(srv, shift=LEFT * 0.2), run_time=0.45)
            env = envelope(0.6).move_to(wire.get_start() + RIGHT * 0.45)
            self.add(env)
            self.play(env.animate.move_to(wire.get_end() + LEFT * 0.45), run_time=0.9, rate_func=SMOOTH)
            self.play(FadeIn(srv_l, shift=UP * 0.1), FadeOut(env), run_time=0.3)
        rel = VGroup(sans("Relate", 30, INK, bold=True), sans("·  WebAssembly", 26, MUTED)).arrange(RIGHT, buff=0.18)
        rel_box = RoundedRectangle(corner_radius=0.12, width=rel.width + 0.6, height=rel.height + 0.36, stroke_color=CLAY, stroke_width=2.2,
                                   fill_color=CARD, fill_opacity=1)
        relate = VGroup(rel_box, rel.move_to(rel_box)).next_to(inner, DOWN, buff=0.35)
        with line("b5", gap=0.5):
            self.play(inner.animate.shift(DOWN * 0.05), run_time=0.3)
            relate.next_to(inner, DOWN, buff=0.4)
            self.play(Create(rel_box), Write(rel), run_time=0.9)


# =====================================================================================================
# Part 3: how it works, slower.
# =====================================================================================================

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


class Part3(Voiced):
    SCRIPT = "part3"

    def construct(self):
        f = facts()
        line = self.line
        ev = f["decisionEvent"]

        # ---- 3a. Everything is an event -----------------------------------------------------------------
        dec = node("decision", f["question"], CARD, width=4.6, chars=40, size=26).move_to(UP * 0.5)
        # One monospace line per field, the key padded to one width, so every value starts at one tab stop.
        fields = (("kind", ev["kind"]), ("author", ev["author"]), ("agent", ev["agent"]), ("hlc", ev["hlc"]))
        pad = max(len(k) for k, _ in fields) + 2
        chip_rows = VGroup(*[
            Text(f"{k:<{pad}}{v}", font=MONO, font_size=18, color=INK, t2c={k: MUTED}) for k, v in fields
        ]).arrange(DOWN, buff=0.12, aligned_edge=LEFT)
        chip = VGroup(card(chip_rows.width + 0.6, chip_rows.height + 0.5, WASH["agent"]), chip_rows)
        chip_rows.move_to(chip[0][1])
        chip.move_to(UP * 0.6)
        chip_tag = sans("one event, signed by its author's device", 18, MUTED).next_to(chip, UP, buff=0.22)
        with line("c1"):
            self.play(FadeIn(dec, shift=UP * 0.2), run_time=0.7)
            self.wait(0.6)
            self.play(ReplacementTransform(dec, chip), run_time=1.0, rate_func=SMOOTH)
            self.play(FadeIn(chip_tag), run_time=0.4)
        idl = VGroup(mono("id = sha256(event)", 20, INK), mono(f"  = {ev['id'][:16]}…", 20, CLAY)).arrange(RIGHT, buff=0.1)
        idl.next_to(chip, DOWN, buff=0.35)
        with line("c2"):
            self.play(Write(idl[0]), run_time=0.8)
            self.play(FadeIn(idl[1], shift=LEFT * 0.15), run_time=0.5)

        # Chips from the real events around the decision drop onto a timeline.
        tl = Line(LEFT * 6.2, RIGHT * 6.2, stroke_color=INK, stroke_width=1.5).move_to(DOWN * 1.7)
        tl_l = sans("the events around it, in clock order", 16, MUTED).next_to(tl, DOWN, buff=0.18).align_to(tl, LEFT)
        xs = [-5.5 + i * (11.0 / (len(f["timeline"]) - 1)) for i in range(len(f["timeline"]))]
        mid = next(i for i, e in enumerate(f["timeline"]) if e["kind"] == "DecisionMade")
        chips = VGroup()
        for i, e in enumerate(f["timeline"]):
            t = VGroup(sans(e["actor"], 14, INK), mono(e["kind"], 10, MUTED)).arrange(DOWN, buff=0.04)
            c = card(max(1.12, t.width + 0.2), 0.62, WASH["agent"] if e["actor"] in f["agents"] else WASH["task"], radius=0.1)
            chips.add(VGroup(c, t.move_to(c[1])).move_to(RIGHT * xs[i] + DOWN * 1.25))
        legend = VGroup(
            VGroup(RoundedRectangle(corner_radius=0.05, width=0.3, height=0.2, stroke_width=1, stroke_color=HAIRLINE, fill_color=WASH["agent"], fill_opacity=1), sans("agent", 14, MUTED)).arrange(RIGHT, buff=0.1),
            VGroup(RoundedRectangle(corner_radius=0.05, width=0.3, height=0.2, stroke_width=1, stroke_color=HAIRLINE, fill_color=WASH["task"], fill_opacity=1), sans("person", 14, MUTED)).arrange(RIGHT, buff=0.1),
        ).arrange(RIGHT, buff=0.35).next_to(tl, DOWN, buff=0.18).align_to(tl, RIGHT)

        # ---- 3b. Events become a graph ------------------------------------------------------------------
        nodes, edges = graph_layout(f)
        for key, (n, (x, y)) in nodes.items():
            n.move_to(RIGHT * x + UP * y)
        lines = {}
        labels = VGroup()
        label_of = {}
        for a, b, word, relate, where in edges:
            ln = connect(nodes[a][0], nodes[b][0])
            lines[(a, b)] = ln
            if where is not None:
                lb = edge_label(word, relate).move_to(ln.get_center() + where)
                labels.add(lb)
                label_of[(a, b)] = lb
        n_ = f["nodes"]
        counts = sans(f"{f['events']} events  →  {n_['decisions']} decisions · {n_['facts']} facts · {n_['tasks']} tasks · "
                      f"{n_['sourceItems']} GitHub and Notion items", 19, INK).to_edge(UP, buff=0.32)
        slice_l = sans("a slice of the sample's graph", 15, MUTED).next_to(counts, DOWN, buff=0.1)
        with line("c3"):
            self.play(FadeOut(chip_tag), FadeOut(idl), ReplacementTransform(chip, chips[mid]), run_time=0.8, rate_func=SMOOTH)
            self.play(Create(tl), FadeIn(tl_l), FadeIn(legend), LaggedStart(*[FadeIn(c, shift=DOWN * 0.4) for i, c in enumerate(chips) if i != mid], lag_ratio=0.1), run_time=1.2)
            self.wait(0.3)
            keys = list(nodes)
            targets = [nodes[k][0] for k in keys]
            sources = [chips[i % len(chips)] for i in range(len(keys))]
            self.play(FadeOut(tl), FadeOut(tl_l), FadeOut(legend), FadeIn(counts, shift=DOWN * 0.1), FadeIn(slice_l),
                      *[ReplacementTransform(s.copy(), t) for s, t in zip(sources, targets)], FadeOut(chips), run_time=1.4, rate_func=SMOOTH)
        with line("c4"):
            self.play(LaggedStart(*[Create(lines[(a, b)]) for a, b, *_ in edges], lag_ratio=0.12), run_time=1.6)
            self.play(LaggedStart(*[FadeIn(lb) for lb in labels], lag_ratio=0.15), run_time=0.9)
        graph = VGroup(*[n for n, _ in nodes.values()], *lines.values(), labels)

        # ---- 3c. One import serves the team ------------------------------------------------------------
        sh = f["shared"]
        sh_no = sh["ext"].rsplit("#", 1)[1]
        laps = []
        for name, x in zip(sh["authors"], (-4.6, 4.6)):
            lp = laptop(2.3).move_to(RIGHT * x + DOWN * 1.15)
            who = VGroup(person(0.42), sans(name.capitalize(), 20, INK)).arrange(RIGHT, buff=0.15).next_to(lp, DOWN, buff=0.2)
            laps.append(VGroup(lp, who))
        target = node(f"GitHub · issue #{sh_no}", sh["title"], WASH["github"], width=3.8, chars=30, size=22).move_to(UP * 1.6)
        with line("c5"):
            self.play(FadeOut(graph), FadeOut(counts), FadeOut(slice_l), run_time=0.6)
            self.play(*[FadeIn(lp, shift=UP * 0.2) for lp in laps], run_time=0.6)
            pulls = [node(f"issue #{sh_no}", sh["title"], WASH["github"], width=2.0, chars=14, size=16).move_to(lp[0][0]) for lp in laps]
            self.play(*[FadeIn(p, scale=0.7) for p in pulls], run_time=0.5)
        idn = VGroup(mono(f'id = blake2b(project, "github", "{sh["ext"]}")', 18, INK),
                     mono(f"= {sh['id'][:16]}…  on every peer", 18, CLAY)).arrange(DOWN, buff=0.1).next_to(target, DOWN, buff=0.4)
        with line("c6"):
            self.play(*[ReplacementTransform(p, target) for p in pulls], run_time=1.0, rate_func=SMOOTH)
            self.play(target[0][1].animate.set_stroke(CLAY, 2.5), Flash(target[0][1].get_top(), color=CLAY, line_length=0.18, flash_radius=0.3, num_lines=10), run_time=0.6)
            self.play(FadeIn(idn, shift=UP * 0.1), run_time=0.5)

        # ---- 3d. Why: one traversal (the key moment) --------------------------------------------------
        q = serif("Why did we switch to Stripe invoices?", 44).to_edge(UP, buff=0.3)
        cy = f["cypher"].split(" RETURN")[0] + " RETURN …"
        cypher = mono(cy, 14, MUTED).next_to(q, DOWN, buff=0.14)
        path_keys = ["d0", "d1", "d2", "issue", "fa", "fb", "fs", "fd"]
        off = VGroup(*[nodes[k][0] for k in nodes if k not in path_keys],
                     *[ln for (a, b), ln in lines.items() if a not in path_keys[:3]],
                     *[lb for (a, b), lb in label_of.items() if a not in path_keys[:3]])
        path = VGroup(*[nodes[k][0] for k in path_keys], *[ln for (a, b), ln in lines.items() if a in path_keys[:3]],
                      *[lb for (a, b), lb in label_of.items() if a in path_keys[:3]])
        graph.shift(DOWN * 0.2)
        with line("c7"):
            self.play(FadeOut(VGroup(*laps, target, idn)), run_time=0.5)
            self.play(FadeIn(graph), FadeIn(q, shift=DOWN * 0.1), run_time=0.8)
            self.play(FadeIn(cypher), run_time=0.6)
        # The slow push in: what is off the path leaves, and the path grows to fill the frame.
        scale = min(1.3, 13.4 / path.width, 4.6 / path.height)
        with line("c8", gap=0.4):
            self.play(FadeOut(off), run_time=0.7)
            self.play(path.animate.scale(scale).move_to(UP * 0.3), run_time=1.8, rate_func=SMOOTH)

        def light(n: VGroup):
            return n[0][1].animate.set_stroke(CLAY, 3)

        def hop(ln: Line):
            return [ShowPassingFlash(ln.copy().set_stroke(CLAY, 6), time_width=0.6), ln.animate.set_stroke(CLAY, 2.6).set_fill(CLAY)]

        timing = f["traversal"]
        clock = VGroup(sans(f"{timing['medianMs']:.2f} ms", 34, INK, bold=True),
                       sans(f"median of {timing['runs']} runs · {timing['rows']} rows · {timing['runtime']}", 17, MUTED)).arrange(RIGHT, buff=0.3)
        clock.move_to(DOWN * 2.6)
        with line("c9", gap=1.6):
            self.play(light(nodes["d0"][0]), run_time=0.5)
            self.play(*hop(lines[("d0", "d1")]), run_time=0.8)
            self.play(light(nodes["d1"][0]), run_time=0.4)
            self.play(*hop(lines[("d1", "d2")]), run_time=0.8)
            self.play(light(nodes["d2"][0]), run_time=0.4)
            basis = [("d0", "issue"), ("d0", "fa"), ("d0", "fb"), ("d0", "fs"), ("d1", "fs"), ("d1", "fd")]
            self.play(*[a for e in basis for a in hop(lines[e])], run_time=1.0)
            self.play(*[light(nodes[k][0]) for k in ("issue", "fa", "fb", "fs", "fd")], FadeIn(clock, shift=UP * 0.1), run_time=0.7)

        # ---- 3e. Offline, then merge -------------------------------------------------------------------
        mini = self.mini_graph().scale(1.15)
        a_g, b_g = mini.copy().move_to(LEFT * 3.5 + UP * 0.9), mini.copy().move_to(RIGHT * 3.5 + UP * 0.9)
        # a_g: [d0, d1, d2, issue, fact, arrows...]; A learns a fact, B makes a task.
        new_a = self.mini_node("new fact", CARD).scale(1.15).next_to(a_g[4], DOWN, buff=0.45)
        new_b = self.mini_node("new task", WASH["task"]).scale(1.15).next_to(b_g[2], DOWN, buff=0.45)
        new_b.align_to(new_a, UP)
        link_a = arrow(a_g[4][0][1].get_bottom(), new_a[0][1].get_top(), INK, 1.4, 0.02)
        link_b = arrow(b_g[2][0][1].get_bottom(), new_b[0][1].get_top(), INK, 1.4, 0.02)
        names = [m.capitalize() for m in f["shared"]["authors"]]
        # Each laptop's label carries its "paused" pill, so the pill reads as the laptop being offline.
        tag_a = VGroup(sans(f"{names[0]}'s laptop", 18, INK), pill("paused", MUTED, CARD, 16)).arrange(RIGHT, buff=0.2)
        tag_b = VGroup(sans(f"{names[1]}'s laptop", 18, INK), pill("paused", MUTED, CARD, 16)).arrange(RIGHT, buff=0.2)
        tag_a.next_to(a_g, UP, buff=0.35)
        tag_b.next_to(b_g, UP, buff=0.35)
        with line("c10"):
            self.play(FadeOut(VGroup(path, q, cypher, clock)), run_time=0.6)
            self.play(FadeIn(a_g, shift=RIGHT * 0.3), FadeIn(b_g, shift=LEFT * 0.3), FadeIn(tag_a), FadeIn(tag_b), run_time=0.7)
            self.play(FadeIn(new_a, shift=UP * 0.2), Create(link_a), FadeIn(new_b, shift=UP * 0.2), Create(link_b), run_time=0.8)
        sets = mono("A ∪ B  =  B ∪ A", 30, INK).move_to(DOWN * 2.35)
        prop = sans("property-tested: any order, same graph", 18, CLAY).next_to(sets, UP, buff=0.22)
        with line("c11"):
            self.play(FadeOut(tag_a), FadeOut(tag_b), Write(sets), run_time=0.8)
            left = VGroup(a_g, new_a, link_a)
            right = VGroup(b_g, new_b, link_b)
            self.play(left.animate.shift(RIGHT * 3.5), right.animate.shift(LEFT * 3.5), run_time=1.3, rate_func=SMOOTH)
            self.play(FadeIn(prop), run_time=0.4)
        srv = server(0.8).move_to(UP * 2.75)
        srv_l = sans("relay: ciphertext only", 17, CLAY).next_to(srv, UP, buff=0.12)
        ends = []
        for name, x in zip(names, (-5.5, 5.5)):
            lp = laptop(1.5).move_to(RIGHT * x + DOWN * 0.3)
            ends.append(VGroup(lp, sans(name, 17, INK).next_to(lp, DOWN, buff=0.15)))
        route = ArcBetweenPoints(ends[0][0][0].get_top() + UP * 0.3, ends[1][0][0].get_top() + UP * 0.3, angle=-1.5)
        with line("c12", gap=0.5):
            self.play(FadeOut(sets), FadeOut(prop), VGroup(left, right).animate.shift(DOWN * 0.75), FadeIn(srv, shift=DOWN * 0.15),
                      FadeIn(srv_l), *[FadeIn(e) for e in ends], run_time=0.6)
            envs = [envelope(0.65).move_to(route.get_start()).set_z_index(5) for _ in range(3)]
            self.play(LaggedStart(*[MoveAlongPath(env, route, rate_func=SMOOTH) for env in envs], lag_ratio=0.3), run_time=1.7)
            self.remove(*envs)

    def mini_node(self, s: str, fill: str) -> VGroup:
        c = card(1.5, 0.5, fill, radius=0.1)
        return VGroup(c, sans(s, 14, INK).move_to(c[1]))

    def mini_graph(self) -> VGroup:
        """The chain, small: three decisions and what the newest rests on."""
        d = [self.mini_node("decision", CARD) for _ in range(3)]
        VGroup(*d).arrange(RIGHT, buff=0.45)
        f1 = self.mini_node("issue #9", WASH["github"]).next_to(d[0], DOWN, buff=0.45)
        f2 = self.mini_node("fact", CARD).next_to(d[1], DOWN, buff=0.45)
        ls = [arrow(d[0][0][1].get_right(), d[1][0][1].get_left(), INK, 1.4, 0.02), arrow(d[1][0][1].get_right(), d[2][0][1].get_left(), INK, 1.4, 0.02),
              arrow(d[0][0][1].get_bottom(), f1[0][1].get_top(), INK, 1.4, 0.02), arrow(d[1][0][1].get_bottom(), f2[0][1].get_top(), INK, 1.4, 0.02)]
        return VGroup(*d, f1, f2, *ls)


# =====================================================================================================
# Part 4 slot and end card.
# =====================================================================================================

PART4_SECONDS = 22.0


class Part4Slot(Voiced):
    """A placeholder for the live site recording, filmed after the board ships."""
    SCRIPT = "end"

    def construct(self):
        frame = card(9.0, 4.2)
        t = VGroup(sans("Part 4", 20, MUTED), serif("The real site, live", 56), sans("recording to come, after the board ships", 20, MUTED)).arrange(DOWN, buff=0.25)
        self.add(frame, t)
        self.wait(PART4_SECONDS)

    def tear_down(self):
        pass


class EndCard(Voiced):
    SCRIPT = "end"

    def construct(self):
        word = serif("Commons", 120, medium=True)
        head = serif("One memory for every agent on your team.", 38, MUTED)
        links = VGroup(mono("commons-memory.pages.dev", 22, CLAY), mono("github.com/XuechunHHH/commons", 20, INK)).arrange(DOWN, buff=0.14)
        on = sans("on Relate", 24, INK)
        block = VGroup(word, on, head, links).arrange(DOWN, buff=0.3).shift(UP * 0.35)
        with self.line("e1", gap=0.8):
            self.play(FadeIn(word, shift=UP * 0.15), run_time=0.7, rate_func=SMOOTH)
            self.play(FadeIn(on), FadeIn(head), run_time=0.6)
            self.play(FadeIn(links, shift=UP * 0.1), run_time=0.5)
