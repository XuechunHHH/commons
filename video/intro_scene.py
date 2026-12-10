"""The README's hero animation: what Commons is, in about 13 seconds.

    sh video/gif.sh intro

gif.sh makes the fonts, renders this scene with Manim Community Edition,
and encodes assets/intro.gif.

Five beats, one idea each, with the idea written on screen as the title:
the problem, the product, the shared memory, the "why" answer, and the end
card. The people, agents, issue, and decision are the sample's own
(data/sample-events.json): Ana runs Claude Code, Bob runs Codex, and Chen
runs Kiro. The answer is the one the README's "why" query returns, and the
time is the one the README measured. The last frame fades back to the
first, so the loop has no visible seam.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from manim import (  # noqa: E402
    DOWN,
    LEFT,
    RIGHT,
    UP,
    AnimationGroup,
    Circle,
    Create,
    DashedVMobject,
    FadeIn,
    FadeOut,
    LaggedStart,
    Line,
    RoundedRectangle,
    Scene,
    Text,
    VGroup,
    VMobject,
    rate_functions,
)
from why_scene import (  # noqa: E402
    CLAY,
    CLAY_TINT,
    FACT_WASH,
    GITHUB_WASH,
    HAIRLINE,
    INK,
    INK_2,
    INK_3,
    INK_4,
    LINE,
    LINE_STRONG,
    RADIUS,
    SANS_MEDIUM,
    SANS_SEMIBOLD,
    SERIF,
    SURFACE,
    sans,
    shadow,
)

NOTION_WASH = "#fbf3db"  # a Notion-style pastel yellow for Notion items
EASE = rate_functions.ease_in_out_cubic
EASE_OUT = rate_functions.ease_out_cubic

# Type sizes, in Manim font_size units (13.6 is a 24 px em at 1200 px wide).
TITLE = 23.0
WORDMARK = 13.0
WINDOW_NAME = 13.0
BODY = 12.6
META = 10.4
LABEL = 11.4  # the smallest label: about 20 px of em at 1200 px wide
PILL = 11.0
END_NAME = 40.0
END_LINE = 22.0
END_URL = 15.0
END_NOTE = 12.6

# Geometry, in scene units (the frame is 14.22 by 8).
TITLE_Y = 2.62
TITLE_MAX = 12.6
WINDOW_W = 3.8
WINDOW_H = 2.0
WINDOW_GAP = 0.5
WINDOW_Y = 0.75
HEADER_H = 0.5
MEMORY_Y = -2.2
MEMORY_W = 12.1
MEMORY_H = 1.35
SHELF_X = -1.9  # where the memory's two rows of items start

# The sample's team: (agent, person).
AGENTS = [("Claude Code", "Ana"), ("Codex", "Bob"), ("Kiro", "Chen")]
TITLES = [
    "Your agents each start from zero.",
    "Commons is one memory under all of them.",
    "Every agent and every teammate sees it.",
    "Ask why. Get the decision and its sources.",
]
FACT = "Finance needs a PDF on each invoice"
QUESTION = "Why did we switch to Stripe invoices?"
DECISION = "Use Stripe invoices"
REPLACED = "replaced: Render PDFs ourselves"
# What the decision is BASED_ON: (tag, text, wash).
SOURCES = [
    ("GitHub #9", "Finance needs a PDF on each invoice", GITHUB_WASH),
    ("fact · docs.stripe.com", "Stripe groups line items, adds a PDF", FACT_WASH),
    ("fact · billing/pdf/SPIKE.md", "Our own PDFs need 4 more days", FACT_WASH),
]
QUERY_NOTE = "One graph query on Relate · 0.1 ms"
TAGLINE = "The shared memory under every agent your team runs."
URL = "commons-memory.pages.dev"
END_NOTE_TEXT = "Any MCP agent  ·  GitHub and Notion  ·  No account  ·  Runs on Relate in your browser"


def logo(radius: float, stroke: float) -> VGroup:
    """assets/logo.svg: two overlapping rings, ink and clay, offset by radius."""
    ink = Circle(radius=radius).set_stroke(INK, stroke)
    clay = Circle(radius=radius).set_stroke(CLAY, stroke)
    clay.shift(RIGHT * radius)
    return VGroup(ink, clay)


def title(text: str) -> Text:
    t = Text(text, font=SERIF, font_size=TITLE, color=INK)
    if t.width > TITLE_MAX:
        t.scale_to_fit_width(TITLE_MAX)
    return t.move_to([0, TITLE_Y, 0])


def box(width, height, fill=SURFACE, stroke=LINE, radius=RADIUS) -> RoundedRectangle:
    return RoundedRectangle(corner_radius=radius, width=width, height=height).set_fill(fill, 1).set_stroke(
        stroke, HAIRLINE
    )


def pill(text, wash, size=PILL, color=INK_2) -> VGroup:
    label = sans(text, size, color)
    shape = box(label.width + 0.36, label.height + 0.24, fill=wash, radius=0.1)
    label.move_to(shape)
    return VGroup(shape, label)


class Window(VGroup):
    """An agent's window: a title bar with its name and person, and a body."""

    def __init__(self, agent, person):
        super().__init__()
        self.frame_box = box(WINDOW_W, WINDOW_H)
        self.shade = shadow(self.frame_box)
        bar_y = WINDOW_H / 2 - HEADER_H / 2
        dots = VGroup(*[Circle(radius=0.045).set_fill(LINE_STRONG, 1).set_stroke(width=0) for _ in range(3)])
        dots.arrange(RIGHT, buff=0.08).move_to([-WINDOW_W / 2 + 0.34, bar_y, 0])
        name = sans(agent, WINDOW_NAME, INK, SANS_SEMIBOLD)
        name.next_to(dots, RIGHT, buff=0.2)
        who = sans(person, LABEL, INK_2).move_to([WINDOW_W / 2 - 0.3, bar_y, 0], aligned_edge=RIGHT)
        rule = Line([-WINDOW_W / 2, WINDOW_H / 2 - HEADER_H, 0], [WINDOW_W / 2, WINDOW_H / 2 - HEADER_H, 0])
        rule.set_stroke(LINE, HAIRLINE)
        self.add(self.shade, self.frame_box, dots, name, who, rule)

    def slot(self, row: int) -> list:
        """The center of body row 0 or 1."""
        top = self.frame_box.get_top()[1] - HEADER_H
        return [self.frame_box.get_center()[0], top - 0.4 - row * 0.72, 0]


def memory_row(text, color, dashed) -> VGroup:
    """The window's memory line: empty and dashed, or connected to Commons."""
    label = sans(text, BODY, color, SANS_MEDIUM)
    shape = RoundedRectangle(corner_radius=0.1, width=WINDOW_W - 0.5, height=0.56)
    if dashed:
        shape.set_stroke(INK_4, 1.8).set_fill(SURFACE, 0)
        shape = DashedVMobject(shape, num_dashes=46, dashed_ratio=0.55)
    else:
        shape.set_fill(CLAY_TINT, 1).set_stroke(CLAY, HAIRLINE)
    label.move_to(shape)
    return VGroup(shape, label)


def fact_row(meta, text) -> VGroup:
    m = sans(meta, LABEL - 0.8, INK_2)
    t = sans(text, BODY - 0.6, INK)
    if t.width > WINDOW_W - 0.8:
        t.scale_to_fit_width(WINDOW_W - 0.8)
    body = VGroup(m, t).arrange(DOWN, aligned_edge=LEFT, buff=0.07)
    shape = box(WINDOW_W - 0.5, body.height + 0.26, fill=FACT_WASH, radius=0.1)
    body.move_to(shape).align_to(shape.get_left() + RIGHT * 0.2, LEFT)
    return VGroup(shape, body)


class Intro(Scene):
    def swap(self, old: Text, new: Text) -> None:
        """One title out, then the next in, so the two never overlap."""
        self.play(FadeOut(old), run_time=0.2, rate_func=EASE)
        self.play(FadeIn(new), run_time=0.25, rate_func=EASE)

    def construct(self):
        # Always on screen, top left: what the product is, in one line.
        mark = logo(0.13, 2.6)
        word = sans("Commons", WORDMARK, INK, SANS_SEMIBOLD)
        rule = Line(UP * 0.13, DOWN * 0.13).set_stroke(LINE_STRONG, HAIRLINE)
        promise = sans(TAGLINE, WORDMARK, INK_2)
        wordmark = VGroup(mark, word, rule, promise).arrange(RIGHT, buff=0.16)
        rule.shift(RIGHT * 0.06)
        promise.shift(RIGHT * 0.12)
        wordmark.move_to([-7.11 + 0.5 + wordmark.width / 2, 3.45, 0])
        self.add(wordmark)

        # Beat 1: three agents, each with an empty memory, and no shared one.
        heading = title(TITLES[0])
        windows = [Window(a, p) for a, p in AGENTS]
        VGroup(*windows).arrange(RIGHT, buff=WINDOW_GAP).move_to([0, WINDOW_Y, 0])
        empties = [memory_row("memory: empty", INK_2, dashed=True).move_to(w.slot(0)) for w in windows]
        blanks = [sans("starts from zero", LABEL, INK_3).move_to(w.slot(1)) for w in windows]
        nothing_box = RoundedRectangle(corner_radius=RADIUS, width=MEMORY_W, height=MEMORY_H)
        nothing_box.set_stroke(INK_4, 1.8).move_to([0, MEMORY_Y, 0])
        nothing = VGroup(
            DashedVMobject(nothing_box, num_dashes=120, dashed_ratio=0.5),
            sans("no shared memory", LABEL, INK_3).move_to([0, MEMORY_Y, 0]),
        )
        self.add(heading)
        opening = LaggedStart(
            *[
                AnimationGroup(FadeIn(w, shift=UP * 0.12), FadeIn(e), FadeIn(b), lag_ratio=0.3)
                for w, e, b in zip(windows, empties, blanks)
            ],
            FadeIn(nothing),
            lag_ratio=0.22,
            run_time=0.9,
        )
        self.play(opening, rate_func=EASE_OUT)
        self.wait(0.6)

        # Beat 2: one memory appears under all three, and the agents connect.
        heading_2 = title(TITLES[1])
        memory = box(MEMORY_W, MEMORY_H, fill=SURFACE, stroke=CLAY)
        memory.set_stroke(CLAY, HAIRLINE + 0.6).move_to([0, MEMORY_Y, 0])
        memory_shade = shadow(memory)
        m_logo = logo(0.17, 3.0)
        m_name = sans("Commons", WINDOW_NAME + 1, INK, SANS_SEMIBOLD)
        m_sub = sans("one shared project memory", LABEL, INK_2)
        m_text = VGroup(m_name, m_sub).arrange(DOWN, aligned_edge=LEFT, buff=0.06)
        m_label = VGroup(m_logo, m_text).arrange(RIGHT, buff=0.22)
        m_label.move_to(memory.get_left() + RIGHT * (0.4 + m_label.width / 2))
        links = [
            Line(w.frame_box.get_bottom() + DOWN * 0.04, [w.frame_box.get_center()[0], memory.get_top()[1] + 0.04, 0])
            .set_stroke(CLAY, 2.4)
            for w in windows
        ]
        connected = [memory_row("memory: Commons", CLAY, dashed=False).move_to(w.slot(0)) for w in windows]
        self.swap(heading, heading_2)
        self.play(
            FadeOut(nothing),
            FadeIn(VGroup(memory_shade, memory)),
            FadeIn(m_label),
            *[FadeOut(b) for b in blanks],
            run_time=0.6,
            rate_func=EASE,
        )
        self.play(
            LaggedStart(*[Create(link) for link in links], lag_ratio=0.18),
            LaggedStart(*[FadeOut(e) for e in empties], lag_ratio=0.18),
            LaggedStart(*[FadeIn(c, scale=0.96) for c in connected], lag_ratio=0.18),
            run_time=0.7,
            rate_func=EASE,
        )

        # It learns from GitHub and Notion: the two items slide in from the edges.
        shelf_x = SHELF_X
        learned = sans("learned from", LABEL + 0.8, INK_2)
        learned.move_to([shelf_x + learned.width / 2, MEMORY_Y + 0.29, 0])
        held = [pill("GitHub  #9", GITHUB_WASH), pill("Notion  Billing launch tasks", NOTION_WASH)]
        held[0].next_to(learned, RIGHT, buff=0.24)
        held[1].next_to(held[0], RIGHT, buff=0.16)
        github = held[0].copy().move_to([-8.4, MEMORY_Y + 0.29, 0])
        notion = held[1].copy().move_to([8.9, MEMORY_Y + 0.29, 0])
        self.play(
            FadeIn(learned),
            github.animate.move_to(held[0]),
            notion.animate.move_to(held[1]),
            run_time=0.75,
            rate_func=EASE,
        )
        self.wait(0.4)

        # Beat 3: Ana's Claude Code writes a fact; Bob's Codex and Chen's Kiro see it.
        heading_3 = title(TITLES[2])
        writes = fact_row("Claude Code wrote", FACT).move_to(windows[0].slot(1))
        reads = [fact_row(f"from Ana's {AGENTS[0][0]}", FACT).move_to(w.slot(1)) for w in windows[1:]]
        written = sans("written by agents", LABEL + 0.8, INK_2)
        written.move_to([shelf_x + written.width / 2, MEMORY_Y - 0.29, 0])
        stored = pill("fact  " + FACT, FACT_WASH)
        stored.next_to(written, RIGHT, buff=0.24)
        packet = pill("fact", FACT_WASH).move_to(windows[0].frame_box.get_bottom() + DOWN * 0.3)
        self.swap(heading_2, heading_3)
        self.play(FadeIn(writes, shift=RIGHT * 0.12), run_time=0.35, rate_func=EASE)
        self.add(packet)
        self.play(packet.animate.move_to(links[0].get_end() + UP * 0.25), run_time=0.35, rate_func=EASE)
        self.play(FadeOut(packet, run_time=0.25), FadeIn(written), FadeIn(stored, shift=RIGHT * 0.1), run_time=0.4)
        ups = [pill("fact", FACT_WASH).move_to(link.get_end() + UP * 0.25) for link in links[1:]]
        self.add(*ups)
        self.play(
            *[u.animate.move_to(link.get_start() + DOWN * 0.3) for u, link in zip(ups, links[1:])],
            run_time=0.45,
            rate_func=EASE,
        )
        self.play(
            *[FadeOut(u, run_time=0.12) for u in ups],
            LaggedStart(*[FadeIn(r, shift=UP * 0.1) for r in reads], lag_ratio=0.25),
            run_time=0.4,
            rate_func=EASE_OUT,
        )
        self.remove(*ups)
        self.wait(0.7)

        # Beat 4: ask why, and get the decision with its sources.
        heading_4 = title(TITLES[3])
        beat_3 = VGroup(*windows, *connected, writes, *reads, *links)
        memory_all = VGroup(memory_shade, memory, m_label, learned, github, notion, written, stored)

        ask_box = box(10.6, 0.78)
        ask_tag = pill("Ask", CLAY_TINT, size=PILL, color=CLAY)
        ask_tag[0].set_stroke(CLAY, HAIRLINE)
        question = sans(QUESTION, BODY + 1.6, INK, SANS_MEDIUM)
        ask_row = VGroup(ask_tag, question).arrange(RIGHT, buff=0.28)
        ask = VGroup(shadow(ask_box), ask_box, ask_row)
        ask.move_to([0, 1.25, 0])
        ask_row.align_to(ask_box.get_left() + RIGHT * 0.22, LEFT)

        d_meta = sans("decision · Dec 9 · Ana", META, INK_2)
        d_text = sans(DECISION, BODY + 2.2, INK, SANS_SEMIBOLD)
        d_old = sans(REPLACED, LABEL, INK_2)
        d_body = VGroup(d_meta, d_text, d_old).arrange(DOWN, aligned_edge=LEFT, buff=0.1)
        d_box = box(d_body.width + 0.7, d_body.height + 0.5, fill=CLAY_TINT, stroke=CLAY)
        d_box.set_stroke(CLAY, HAIRLINE + 0.6)
        d_body.move_to(d_box)
        decision = VGroup(shadow(d_box), d_box, d_body)
        decision.move_to([ask_box.get_left()[0] + decision.width / 2, -0.85, 0])

        cards = []
        for tag, text, wash in SOURCES:
            m = sans(tag, LABEL, INK_2)
            t = sans(text, BODY - 0.4, INK)
            b = VGroup(m, t).arrange(DOWN, aligned_edge=LEFT, buff=0.07)
            cards.append((m, t, b, wash))
        src_w = max(b.width for _, _, b, _ in cards) + 0.5
        sources = []
        y = 0.3
        for _, _, b, wash in cards:
            shape = box(src_w, b.height + 0.28, fill=wash, radius=0.1)
            b.move_to(shape).align_to(shape.get_left() + RIGHT * 0.25, LEFT)
            card = VGroup(shape, b)
            card.move_to([ask_box.get_right()[0] - src_w / 2, y - shape.height / 2, 0])
            y -= shape.height + 0.16
            sources.append(card)
        trunk = d_box.get_right() + RIGHT * 0.05
        mid_x = (d_box.get_right()[0] + sources[0][0].get_left()[0]) / 2
        branches = []
        for card in sources:
            target = card[0].get_left()
            path = VMobject().set_points_as_corners(
                [[mid_x, trunk[1], 0], [mid_x, target[1], 0], [target[0] - 0.03, target[1], 0]]
            )
            branches.append(path.set_stroke(CLAY, 2.2))
        stem = Line(trunk, [mid_x, trunk[1], 0]).set_stroke(CLAY, 2.2)
        based = sans("based on", LABEL, INK_2).next_to([mid_x, trunk[1], 0], DOWN, buff=0.12).shift(LEFT * 0.5)
        note = sans(QUERY_NOTE, BODY - 0.4, INK_2).align_to(ask_box, RIGHT)
        note.move_to([ask_box.get_right()[0] - note.width / 2, sources[-1][0].get_bottom()[1] - 0.42, 0])

        self.play(
            FadeOut(heading_3),
            FadeOut(beat_3, shift=UP * 0.25),
            FadeOut(memory_all, shift=DOWN * 0.25),
            run_time=0.5,
            rate_func=EASE,
        )
        self.play(FadeIn(heading_4), run_time=0.3, rate_func=EASE)
        self.play(
            LaggedStart(FadeIn(ask, shift=UP * 0.12), FadeIn(decision, shift=UP * 0.12), lag_ratio=0.5),
            run_time=0.6,
            rate_func=EASE_OUT,
        )
        self.play(
            LaggedStart(
                *[AnimationGroup(Create(b), FadeIn(s, shift=LEFT * 0.12), lag_ratio=0.4) for b, s in zip(branches, sources)],
                lag_ratio=0.3,
            ),
            Create(stem, run_time=0.25),
            FadeIn(based),
            run_time=0.8,
            rate_func=EASE_OUT,
        )
        self.play(FadeIn(note, shift=UP * 0.06), run_time=0.3)
        self.wait(1.4)

        # Beat 5: the end card.
        answer = VGroup(heading_4, ask, decision, stem, *branches, *sources, based, note)
        big = logo(0.5, 6.0)
        name = Text("Commons", font=SERIF, font_size=END_NAME, color=INK)
        lockup = VGroup(big, name).arrange(RIGHT, buff=0.4).move_to([0, 1.05, 0])
        line = Text(TAGLINE, font=SERIF, font_size=END_LINE, color=INK_2).move_to([0, -0.12, 0])
        url = sans(URL, END_URL, CLAY, SANS_SEMIBOLD).move_to([0, -1.02, 0])
        small = sans(END_NOTE_TEXT, END_NOTE, INK_2).move_to([0, -1.72, 0])
        self.play(FadeOut(answer, shift=UP * 0.2), FadeOut(wordmark), run_time=0.5, rate_func=EASE)
        self.play(
            Create(big[0]),
            Create(big[1]),
            FadeIn(name, shift=LEFT * 0.1),
            run_time=0.55,
            rate_func=EASE,
        )
        self.play(
            LaggedStart(FadeIn(line, shift=UP * 0.08), FadeIn(url, shift=UP * 0.08), FadeIn(small), lag_ratio=0.3),
            run_time=0.6,
        )
        self.wait(1.0)

        # Back to the first frame: the one-line promise and the first title.
        self.play(
            FadeOut(VGroup(lockup, line, url, small)),
            FadeIn(wordmark),
            FadeIn(title(TITLES[0])),
            run_time=0.5,
            rate_func=EASE,
        )
