"""The look of the Commons video, and the narrated scene every part uses.

Light, like the Commons site: paper background, ink text and line drawings, white cards with a
hairline and a soft shadow, one clay accent for the thing to look at, and a pastel wash per source
that is always labeled in text too. Every icon is drawn here, from lines and shapes.
"""

from __future__ import annotations

import json
import textwrap
import wave
from contextlib import contextmanager
from pathlib import Path

from manim import (
    DOWN, LEFT, RIGHT, UP, Arc, Circle, Dot, Line, MovingCameraScene, Polygon, Rectangle,
    RoundedRectangle, Text, VGroup, config,
)

HERE = Path(__file__).parent
FONTS = Path.home() / ".cache" / "commons-video" / "fonts"

PAPER = "#faf9f6"
INK = "#1d1c1a"
MUTED = "#6f6b64"
HAIRLINE = "#e6e2da"
CARD = "#ffffff"
CLAY = "#a3482a"
# Notion-style washes, one per source. Each is labeled in text wherever it is used.
WASH = {"agent": "#e7f0f7", "github": "#f1efea", "notion": "#fbf3db", "task": "#edf3ec"}

SERIF = "Newsreader"
SANS = "Helvetica Neue"
MONO = "Menlo"
LINE_W = 2.5  # ink line drawings

config.background_color = PAPER


def register_fonts() -> None:
    """Registers the Newsreader TTFs that video/fonts.py writes."""
    import manimpango

    files = sorted(FONTS.glob("Newsreader-*.ttf"))
    if not files:
        raise SystemExit("Newsreader is missing: run video/fonts.py first (see the README's The video).")
    for f in files:
        manimpango.register_font(str(f))


register_fonts()


def serif(s: str, size: int = 64, color: str = INK, medium: bool = False) -> Text:
    return Text(s, font=SERIF, font_size=size, color=color, weight="MEDIUM" if medium else "NORMAL")


def sans(s: str, size: int = 26, color: str = INK, bold: bool = False) -> Text:
    return Text(s, font=SANS, font_size=size, color=color, weight="BOLD" if bold else "NORMAL")


def mono(s: str, size: int = 20, color: str = INK) -> Text:
    return Text(s, font=MONO, font_size=size, color=color)


def wrap(s: str, width: int) -> str:
    return "\n".join(textwrap.wrap(s, width))


def clip(s: str, words: int) -> str:
    """The first `words` words of `s`, with an ellipsis if it was longer. Never reworded."""
    parts = s.rstrip(".").split()
    return " ".join(parts[:words]) + ("…" if len(parts) > words else "")


def shadow(rect: RoundedRectangle) -> VGroup:
    """A soft shadow under a card: two faint, slightly larger copies, offset down."""
    layers = VGroup()
    for grow, drop, alpha in ((0.10, 0.07, 0.035), (0.04, 0.035, 0.05)):
        s = RoundedRectangle(corner_radius=rect.corner_radius + grow / 2, width=rect.width + grow,
                             height=rect.height + grow, stroke_width=0, fill_color=INK, fill_opacity=alpha)
        s.move_to(rect.get_center() + DOWN * drop)
        layers.add(s)
    return layers


def card(width: float, height: float, fill: str = CARD, radius: float = 0.14) -> VGroup:
    """A white (or washed) card with a hairline and a soft shadow. [shadow, rect]."""
    rect = RoundedRectangle(corner_radius=radius, width=width, height=height, stroke_color=HAIRLINE,
                            stroke_width=1.5, fill_color=fill, fill_opacity=1)
    return VGroup(shadow(rect), rect)


def node(kind: str, title: str, fill: str = CARD, width: float = 2.25, chars: int = 22, size: int = 17,
         height: float | None = None) -> VGroup:
    """A graph node as a card: what it is (kind, small and muted), then its title.
    [card, kind, title]. card[1] is the rectangle whose stroke lights up. The title wraps at fewer
    characters until it fits, so it is never shrunk; the card grows taller if `height` is too small."""
    pad = 0.16
    title_t = sans(wrap(title, chars), size, INK)
    while title_t.width > width - 2 * pad and chars > 8:
        chars -= 1
        title_t = sans(wrap(title, chars), size, INK)
    kind_t = sans(kind, max(13, size - 4), MUTED)
    # The card is never narrower than its kind line, so no text runs past its edge.
    width = max(width, kind_t.width + 2 * pad, title_t.width + 2 * pad)
    need = title_t.height + kind_t.height + 0.08 + 2 * pad
    height = max(height or 0.78, need)
    c = card(width, height, fill, radius=0.12)
    kind_t.move_to(c[1].get_corner(UP + LEFT) + RIGHT * pad + DOWN * pad, aligned_edge=UP + LEFT)
    title_t.next_to(kind_t, DOWN, buff=0.08, aligned_edge=LEFT)
    return VGroup(c, kind_t, title_t)


def node_height(kind: str, title: str, width: float, chars: int, size: int) -> float:
    """The height `node` needs for this text, so a row of nodes can share one height."""
    return node(kind, title, CARD, width, chars, size)[0][1].height


def pill(s: str, color: str = INK, fill: str = CARD, size: int = 18) -> VGroup:
    t = sans(s, size, color)
    r = RoundedRectangle(corner_radius=(t.height + 0.22) / 2, width=t.width + 0.4, height=t.height + 0.22,
                         stroke_color=color if color != INK else HAIRLINE, stroke_width=1.5, fill_color=fill, fill_opacity=1)
    return VGroup(r, t.move_to(r))


# ---- Icons, drawn in ink outline --------------------------------------------------------------------

def terminal(width: float = 2.6, height: float = 1.8, wash: str = WASH["agent"]) -> VGroup:
    """A terminal window: a body, a washed title bar, and a prompt."""
    body = RoundedRectangle(corner_radius=0.14, width=width, height=height, stroke_color=INK, stroke_width=LINE_W,
                            fill_color=CARD, fill_opacity=1)
    bar_h = 0.32
    bar = RoundedRectangle(corner_radius=0.14, width=width, height=bar_h, stroke_width=0, fill_color=wash, fill_opacity=1)
    bar.align_to(body, UP)
    bar_edge = Line(body.get_left() + DOWN * 0, body.get_right(), stroke_color=INK, stroke_width=LINE_W * 0.6)
    bar_edge.move_to(bar.get_bottom())
    dots = VGroup(*[Circle(radius=0.045, stroke_color=INK, stroke_width=1.5) for _ in range(3)]).arrange(RIGHT, buff=0.08)
    dots.move_to(bar.get_left() + RIGHT * 0.3)
    prompt = mono(">_", 22, INK).move_to(body.get_center() + DOWN * 0.12 + LEFT * (width / 2 - 0.45))
    return VGroup(body, bar, bar_edge, dots, prompt)


def laptop(width: float = 2.2) -> VGroup:
    h = width * 0.62
    screen = RoundedRectangle(corner_radius=0.1, width=width, height=h, stroke_color=INK, stroke_width=LINE_W,
                              fill_color=CARD, fill_opacity=1)
    base = Polygon(screen.get_corner(DOWN + LEFT) + LEFT * 0.25 + DOWN * 0.18, screen.get_corner(DOWN + RIGHT) + RIGHT * 0.25 + DOWN * 0.18,
                   screen.get_corner(DOWN + RIGHT), screen.get_corner(DOWN + LEFT), stroke_color=INK, stroke_width=LINE_W,
                   fill_color=CARD, fill_opacity=1)
    return VGroup(screen, base)


def person(size: float = 0.5) -> VGroup:
    head = Circle(radius=size * 0.32, stroke_color=INK, stroke_width=LINE_W).shift(UP * size * 0.45)
    shoulders = Arc(radius=size * 0.55, start_angle=0.15, angle=2.84, stroke_color=INK, stroke_width=LINE_W).shift(DOWN * size * 0.42)
    return VGroup(head, shoulders)


def browser(width: float = 6.4, height: float = 3.8) -> VGroup:
    """A browser window: body, address bar, three dots."""
    body = RoundedRectangle(corner_radius=0.16, width=width, height=height, stroke_color=INK, stroke_width=LINE_W,
                            fill_color=CARD, fill_opacity=1)
    edge = Line(body.get_corner(UP + LEFT) + DOWN * 0.45, body.get_corner(UP + RIGHT) + DOWN * 0.45, stroke_color=INK, stroke_width=LINE_W * 0.6)
    dots = VGroup(*[Circle(radius=0.05, stroke_color=INK, stroke_width=1.5) for _ in range(3)]).arrange(RIGHT, buff=0.09)
    dots.move_to(body.get_corner(UP + LEFT) + RIGHT * 0.4 + DOWN * 0.225)
    return VGroup(body, edge, dots)


def server(height: float = 1.3) -> VGroup:
    """A small server: three stacked units, each with a light."""
    units = VGroup()
    for _ in range(3):
        u = RoundedRectangle(corner_radius=0.06, width=height * 0.95, height=height / 3.4, stroke_color=INK, stroke_width=LINE_W,
                             fill_color=CARD, fill_opacity=1)
        u.add(Dot(radius=0.035, color=INK).move_to(u.get_right() + LEFT * 0.15))
        units.add(u)
    return units.arrange(DOWN, buff=0.06)


def envelope(width: float = 0.62, color: str = INK) -> VGroup:
    """A sealed envelope with a small padlock: an event as the relay sees it."""
    h = width * 0.66
    body = Rectangle(width=width, height=h, stroke_color=color, stroke_width=2, fill_color=CARD, fill_opacity=1)
    flap = VGroup(Line(body.get_corner(UP + LEFT), body.get_center() + DOWN * h * 0.08, stroke_color=color, stroke_width=2),
                  Line(body.get_center() + DOWN * h * 0.08, body.get_corner(UP + RIGHT), stroke_color=color, stroke_width=2))
    lock_body = RoundedRectangle(corner_radius=0.02, width=width * 0.28, height=width * 0.2, stroke_width=0, fill_color=color, fill_opacity=1)
    shackle = Arc(radius=width * 0.09, start_angle=0, angle=3.1416, stroke_color=color, stroke_width=2)
    shackle.next_to(lock_body, UP, buff=0)
    lock = VGroup(lock_body, shackle).move_to(body.get_center() + DOWN * h * 0.2)
    return VGroup(body, flap, lock)


def page_icon(width: float = 0.5) -> VGroup:
    """A page with a folded corner and three text lines."""
    h = width * 1.3
    f = width * 0.3
    tl, br = [-width / 2, h / 2, 0], [width / 2, -h / 2, 0]
    outline = Polygon(tl, [width / 2 - f, h / 2, 0], [width / 2, h / 2 - f, 0], br, [-width / 2, -h / 2, 0],
                      stroke_color=INK, stroke_width=2, fill_color=CARD, fill_opacity=1)
    lines = VGroup(*[Line([-width * 0.3, y, 0], [width * 0.3, y, 0], stroke_color=INK, stroke_width=1.5) for y in (0.0, -h * 0.17, -h * 0.34)])
    return VGroup(outline, lines)


def bubble(width: float, height: float, fill: str = CARD) -> VGroup:
    """A chat bubble with a tail at the lower left."""
    body = RoundedRectangle(corner_radius=0.2, width=width, height=height, stroke_color=INK, stroke_width=2, fill_color=fill, fill_opacity=1)
    a = body.get_corner(DOWN + LEFT) + RIGHT * 0.3
    tail = Polygon(a, a + RIGHT * 0.28, a + DOWN * 0.25 + LEFT * 0.05, stroke_color=INK, stroke_width=2, fill_color=fill, fill_opacity=1)
    cover = Line(a + RIGHT * 0.02, a + RIGHT * 0.26, stroke_color=fill, stroke_width=3)
    return VGroup(body, tail, cover)


def arrow(a, b, color: str = INK, width: float = 2.0, buff: float = 0.06) -> Line:
    ln = Line(a, b, stroke_color=color, stroke_width=width, buff=buff)
    ln.add_tip(tip_length=0.13, tip_width=0.12)
    ln.tip.set_fill(color, 1).set_stroke(color, 0)
    return ln


def edge_label(word: str, relate: str) -> VGroup:
    """An edge's meaning in plain words, with its Relate relationship type small underneath."""
    return VGroup(sans(word, 15, INK), mono(relate, 12, MUTED)).arrange(DOWN, buff=0.04)


# ---- The narrated scene -------------------------------------------------------------------------------

class Voiced(MovingCameraScene):
    """A scene narrated by one part of video/narration.py. Each `line(key)` block shows that sentence
    as a caption, runs the animations inside it, then waits for the sentence's clip to end. tear_down
    writes video/srt/<scene>.srt, and video/assemble.py lays the clips onto the render at those times."""

    SCRIPT = ""
    GAP = 0.25  # silence after each sentence
    # The camera pushes in slowly for the whole scene, a fraction of the frame per second, so no
    # frame holds still under a line. Vector shapes redraw at each size, so nothing blurs.
    PUSH = 0.0025
    # video/assemble.py lays every caption on the whole cut, so the scenes draw none.
    CAPTIONS = False

    def setup(self):
        import sys

        sys.path.insert(0, str(HERE))
        from narration import text

        frame = self.camera.frame
        frame.add_updater(lambda m, dt: m.scale(1 - self.PUSH * dt))
        self.add(frame)
        audio = HERE / "audio" / self.SCRIPT
        self.cues = []
        holder = [None]

        @contextmanager
        def line(key: str, gap: float | None = None, lead: float = 0.0):
            # `lead`: the voice starts this long before the block, over what the cut shows before
            # the scene (the cover, for the first line), so the block waits that much less.
            with wave.open(str(audio / f"{key}.wav")) as w:
                dur = w.getnframes() / w.getframerate() - lead
            start = self.renderer.time
            words = text(self.SCRIPT, key)
            if self.CAPTIONS:
                cap = sans(textwrap.fill(words, 74), 26, INK).to_edge(DOWN, buff=0.32)
                cap.set_z_index(20)
                if holder[0] is not None:
                    self.remove(holder[0])
                self.add(cap)
                holder[0] = self.caption = cap
            yield
            rest = dur - (self.renderer.time - start)
            if rest > 0:
                self.wait(rest)
            self.wait(self.GAP if gap is None else gap)
            self.cues.append((key, start - lead, start + dur, words))

        self.line = line
        self.caption = None

    def clear_caption(self):
        if self.caption is not None:
            self.remove(self.caption)
            self.caption = None

    def others(self) -> list:
        """Everything on screen but the caption, for a wipe."""
        return [m for m in self.mobjects if m is not self.caption and m is not self.camera.frame]

    def tear_down(self):
        def ts(s: float) -> str:
            ms = int(round(s * 1000))
            return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02},{ms % 1000:03}"

        srt = "\n".join(f"{i}\n{ts(a)} --> {ts(b)}\n{t}\n" for i, (_, a, b, t) in enumerate(self.cues, 1))
        (HERE / "srt").mkdir(exist_ok=True)
        (HERE / "srt" / f"{type(self).__name__}.srt").write_text(srt)
        cues = [{"script": self.SCRIPT, "key": k, "start": a, "end": b} for k, a, b, _ in self.cues]
        (HERE / "srt" / f"{type(self).__name__}.json").write_text(json.dumps(cues, indent=1))
