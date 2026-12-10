"""The README animation: "Why did we switch to Stripe invoices?"

    sh video/gif.sh

gif.sh makes the fonts, renders this scene with Manim Community Edition,
and encodes assets/why.gif and assets/why.mp4.

Every word on screen is the sample's own data (data/sample-events.json) or a
short label for it. The chain and the reasons are the rows that the README's
"why" query returns on data/billing-rewrite.rl: the current decision, the two
decisions it replaced, and what the current one is BASED_ON. The time is the
one the README measured.
"""

import os
from pathlib import Path

import manimpango
from manim import (
    DOWN,
    LEFT,
    RIGHT,
    UP,
    UpdateFromAlphaFunc,
    AnimationGroup,
    Create,
    FadeIn,
    ITALIC,
    FadeOut,
    LaggedStart,
    ManimColor,
    Line,
    MovingCameraScene,
    RoundedRectangle,
    Succession,
    Text,
    TypeWithCursor,
    VGroup,
    VMobject,
    config,
    interpolate_color,
    rate_functions,
)

# Fonts: static instances that video/gif_fonts.py makes from the site's fonts.
for font_file in sorted(Path(os.environ["COMMONS_FONTS"]).glob("*.ttf")):
    manimpango.register_font(str(font_file))
SANS = "Commons Sans"
SANS_MEDIUM = "Commons Sans Medium"
SANS_SEMIBOLD = "Commons Sans Semibold"
SERIF = "Commons Serif"
SERIF_ITALIC = "Commons Serif Italic"

# Colors: the site's tokens (apps/web/src/app/styles/tokens.css) and washes.
PAPER = "#faf9f6"
SURFACE = "#ffffff"
INK = "#1d1c1a"
INK_2 = "#4a4743"
INK_3 = "#6b6661"
INK_4 = "#9b958d"
LINE = "#e6e2da"
LINE_STRONG = "#d3cec4"
CLAY = "#a3482a"
CLAY_TINT = "#fbf3ef"  # the current decision's fill once it is the answer
GITHUB_WASH = "#f1efea"
FACT_WASH = "#eef2f6"

config.background_color = PAPER

# Type sizes, in Manim font_size units. At the GIF's 1200 px width one unit
# of font_size is about 1.76 px of em, so 13.6 is a 24 px em.
TITLE_START = 31.0
TITLE = 21.0
CARD = 13.6
REASON = 12.4
META = 8.6
EDGE = 8.8
TINY = 7.0
NOTE = 11.8
CAPTION = 11.2
TIME = 25.0

# Geometry, in scene units (the frame is 14.22 by 8).
MARGIN = 6.05
ROW_Y = 1.02
TITLE_Y = 2.42
PAN = 0.6  # how far right the camera pans while the chain unrolls
RADIUS = 0.142  # 12 px at 1200 px wide
HAIRLINE = 1.8  # stroke width for a 1.5 px line at 1200 px wide
PAD_X = 0.34
PAD_Y = 0.24
GAP_TEXT = 0.11

QUESTION = "Why did we switch to Stripe invoices?"
# (label, meta) for the current decision and the two it replaced, newest first.
CHAIN = [
    ("Use Stripe invoices", "decision · Dec 9 · Ana"),
    ("Render PDFs ourselves", "decision · Dec 8 · Ana"),
    ("Email HTML invoices", "decision · Dec 7 · Ana"),
]
# What the current decision is BASED_ON: (label, tag, wash).
REASONS = [
    ("Finance needs a PDF attached to each invoice", "GitHub #9", GITHUB_WASH),
    ("Stripe groups line items and attaches a PDF", "fact · docs.stripe.com", FACT_WASH),
    ("Rendering PDFs ourselves needs 4 more days", "fact · billing/pdf/SPIKE.md", FACT_WASH),
]
CAPTION_TEXT = "One graph query on Relate"
CAPTION_TIME = "0.1 ms"


def sans(text: str, size: float, color: str = INK, font: str = SANS) -> Text:
    return Text(text, font=font, font_size=size, color=color)


def shadow(card: RoundedRectangle) -> VGroup:
    """A very soft shadow: a few faint, growing layers just under the card."""
    layers = VGroup()
    for i, opacity in enumerate((0.030, 0.022, 0.014, 0.008)):
        grow = 0.03 + 0.035 * i
        layer = RoundedRectangle(
            corner_radius=RADIUS + grow,
            width=card.width + 2 * grow,
            height=card.height + 2 * grow,
        )
        layer.set_stroke(width=0).set_fill(INK, opacity)
        layer.move_to(card.get_center() + DOWN * (0.035 + 0.02 * i))
        layers.add(layer)
    return layers


class Card(VGroup):
    """A rounded card with a small label above its text."""

    def __init__(self, text, meta, *, size, fill, width=None, text_color=INK, font=SANS_MEDIUM):
        super().__init__()
        self.meta = sans(meta, META, INK_3)
        self.text = sans(text, size, text_color, font)
        body = VGroup(self.meta, self.text).arrange(DOWN, aligned_edge=LEFT, buff=GAP_TEXT)
        w = width if width is not None else body.width + 2 * PAD_X
        self.box = RoundedRectangle(corner_radius=RADIUS, width=w, height=body.height + 2 * PAD_Y)
        self.box.set_fill(fill, 1).set_stroke(LINE, HAIRLINE)
        body.move_to(self.box).align_to(self.box.get_left() + RIGHT * PAD_X, LEFT)
        self.shade = shadow(self.box)
        self.add(self.shade, self.box, body)


def elbow(start, corner_y, end_x, radius=0.12) -> VMobject:
    """A path down from start, then a rounded turn right to end_x."""
    path = VMobject()
    x, y = start[0], start[1]
    path.set_points_as_corners([[x, y, 0], [x, corner_y + radius, 0]])
    turn = VMobject()
    turn.set_points_smoothly(
        [
            [x, corner_y + radius, 0],
            [x + radius * 0.29, corner_y + radius * 0.29, 0],
            [x + radius, corner_y, 0],
        ]
    )
    path.append_vectorized_mobject(turn)
    tail = Line([x + radius, corner_y, 0], [end_x, corner_y, 0])
    path.append_vectorized_mobject(tail)
    return path


def arrow_head(tip, size=0.11) -> VMobject:
    """An open chevron pointing right, drawn as two strokes."""
    head = VMobject()
    head.set_points_as_corners(
        [tip + LEFT * size + UP * size * 0.75, tip, tip + LEFT * size + DOWN * size * 0.75]
    )
    return head


class Why(MovingCameraScene):
    def construct(self):
        frame = self.camera.frame
        # The camera starts a little left and pans right as the chain unrolls.
        frame.shift(LEFT * PAN)
        start = frame.get_center().copy()

        # The question types in, large, in the middle.
        question = Text(QUESTION, font=SERIF, font_size=TITLE_START, color=INK)
        question.move_to(start + UP * 0.15)
        cursor = Line(UP * 0.27, DOWN * 0.27, color=INK, stroke_width=2.5)
        cursor.move_to(question[0])
        self.wait(0.2)
        self.play(
            TypeWithCursor(question, cursor, time_per_char=0.03, leave_cursor_on=False),
            rate_func=rate_functions.linear,
        )
        self.wait(0.3)

        # The decisions, laid out at their final places.
        def decision(i, text, meta, width=None):
            return Card(
                text,
                meta,
                size=CARD,
                fill=SURFACE,
                width=width,
                text_color=INK if i == 0 else INK_3,
                font=SANS_SEMIBOLD if i == 0 else SANS_MEDIUM,
            )

        width = max(decision(i, t, m).box.width for i, (t, m) in enumerate(CHAIN))
        chain = [decision(i, t, m, width) for i, (t, m) in enumerate(CHAIN)]
        gap = (2 * MARGIN - 3 * width) / 2
        for i, card in enumerate(chain):
            card.move_to([-MARGIN + width / 2 + i * (width + gap), ROW_Y, 0])
        current = chain[0]

        # Arrows between the decisions, labeled in plain words.
        arrows = []
        for left, right in zip(chain, chain[1:]):
            a = left.box.get_right() + RIGHT * 0.16
            b = right.box.get_left() + LEFT * 0.16
            shaft = Line(a, b).set_stroke(INK_4, 2.2)
            head = arrow_head(b).set_stroke(INK_4, 2.2)
            word = sans("replaced", EDGE, INK_3).next_to(shaft, UP, buff=0.1)
            kind = sans("SUPERSEDES", TINY, INK_3).next_to(shaft, DOWN, buff=0.1)
            arrows.append((shaft, head, word, kind))
        oldest = chain[2].box
        note = Text("rests on no facts", font=SERIF_ITALIC, font_size=NOTE, color=INK_3, slant=ITALIC)
        note.next_to(oldest, DOWN, buff=0.16).align_to(oldest, LEFT).shift(RIGHT * PAD_X)

        # The reasons, a tidy tree hanging from the current decision, all as
        # wide as the longest text needs.
        trunk_x = current.box.get_left()[0] + 0.42
        reason_left = trunk_x + 0.5
        reason_width = max(Card(t, g, size=REASON, fill=w, font=SANS).box.width for t, g, w in REASONS)
        reasons = []
        y = current.box.get_bottom()[1] - 0.62
        for text, tag, wash in REASONS:
            card = Card(text, tag, size=REASON, fill=wash, width=reason_width, font=SANS)
            card.move_to([reason_left + reason_width / 2, y - card.box.height / 2, 0])
            y -= card.box.height + 0.24
            reasons.append(card)
        top = current.box.get_bottom()
        branches = [
            elbow([trunk_x, top[1], 0], r.box.get_center()[1], r.box.get_left()[0] - 0.02).set_stroke(
                INK_4, 2.2
            )
            for r in reasons
        ]
        based = VGroup(sans("based on", EDGE, INK_3), sans("BASED_ON", TINY, INK_3))
        based.arrange(RIGHT, buff=0.14)
        based.move_to([reason_left + PAD_X + based.width / 2, top[1] - 0.3, 0])

        # The time, the second focal point, right-aligned under the last
        # decision, its foot on the last reason's bottom edge.
        time = Text(CAPTION_TIME, font=SERIF, font_size=TIME, color=INK)
        label = sans(CAPTION_TEXT, CAPTION, INK_2)
        caption = VGroup(time, label).arrange(DOWN, aligned_edge=RIGHT, buff=0.08)
        caption.align_to(oldest, RIGHT).align_to(reasons[-1].box, DOWN)

        # The question becomes the title, at its place in the final layout.
        title = question.copy().scale(TITLE / TITLE_START)
        title.move_to([-MARGIN + title.width / 2, TITLE_Y, 0])
        self.play(
            question.animate.become(title),
            run_time=0.85,
            rate_func=rate_functions.ease_in_out_cubic,
        )
        self.play(FadeIn(current, shift=UP * 0.18), run_time=0.6, rate_func=rate_functions.ease_out_cubic)

        # The chain unrolls to the right, one hop at a time, as the camera pans.
        hops = [
            AnimationGroup(
                Succession(Create(shaft, run_time=0.4), Create(head, run_time=0.12)),
                FadeIn(VGroup(word, kind), shift=UP * 0.05, run_time=0.4),
                FadeIn(card, shift=LEFT * 0.15, run_time=0.5),
                lag_ratio=0.35,
            )
            for (shaft, head, word, kind), card in zip(arrows, chain[1:])
        ]
        self.play(
            frame.animate(rate_func=rate_functions.ease_in_out_sine).shift(RIGHT * PAN),
            LaggedStart(*hops, FadeIn(note, run_time=0.4), lag_ratio=0.5),
            run_time=2.1,
        )

        # The reasons drop in under the current decision, one parent, no crossings.
        drops = [
            AnimationGroup(
                Create(branch, run_time=0.45),
                FadeIn(card, shift=DOWN * 0.16, run_time=0.55),
                lag_ratio=0.5,
            )
            for branch, card in zip(branches, reasons)
        ]
        self.play(
            LaggedStart(FadeIn(based, run_time=0.35), *drops, lag_ratio=0.4),
            run_time=1.7,
            rate_func=rate_functions.ease_out_cubic,
        )
        self.wait(0.3)

        # The answer path glows in clay: the decision, its reasons, its chain.
        def light(card, alpha):
            card.box.set_fill(interpolate_color(ManimColor(SURFACE), ManimColor(CLAY_TINT), alpha), 1)
            card.box.set_stroke(interpolate_color(ManimColor(LINE), ManimColor(CLAY), alpha), HAIRLINE + 0.6 * alpha)

        glow_edges = [b.copy().set_stroke(CLAY, 2.6) for b in branches]
        glow_arrows = [
            Succession(
                Create(shaft.copy().set_stroke(CLAY, 2.6), run_time=0.4),
                Create(head.copy().set_stroke(CLAY, 2.6), run_time=0.12),
            )
            for shaft, head, _, _ in arrows
        ]
        self.play(
            UpdateFromAlphaFunc(current, light, run_time=0.5),
            LaggedStart(*[Create(e) for e in glow_edges], lag_ratio=0.15),
            LaggedStart(*glow_arrows, lag_ratio=0.5),
            run_time=1.0,
            rate_func=rate_functions.ease_in_out_cubic,
        )
        self.play(FadeIn(caption, shift=UP * 0.08), run_time=0.5)

        # Hold on the answer, then fade back to an empty page for the loop.
        self.wait(1.5)
        self.play(*[FadeOut(m) for m in self.mobjects if m is not frame], run_time=0.6)
        frame.shift(LEFT * PAN)
        self.wait(0.15)
