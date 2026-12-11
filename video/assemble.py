"""Builds the Commons video from its parts: live recordings of the site, real terminal runs, and the
Manim scenes. It cuts each recording at the moments the recorder marked, lays every narration clip
where it belongs, draws the captions on top, and writes one SRT for the whole cut.

    uv run --no-project --with pillow python video/assemble.py

Reads video/media/site/*.webm and *.json (video/record_site.mjs), video/media/term/*.webm
(video/term_render.mjs), the 1080p60 Manim renders, and video/srt/<Scene>.json (the scenes' cue
times). Writes ~/Downloads/commons-video/commons-video.mp4 and video/presentation.srt, and fails if
the cut is longer than the limit.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
import textwrap
import wave
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
from narration import SCRIPTS, text  # noqa: E402

MEDIA = HERE / "media"
MANIM = MEDIA / "videos" / "presentation" / "1080p60"
OUT_DIR = Path.home() / "Downloads" / "commons-video"
OUT = OUT_DIR / "commons-video.mp4"
SRT = HERE / "presentation.srt"
LIMIT = 115.0  # 1:55, under the hackathon's 2-minute limit
GAP = 0.15  # the least silence between two lines
FONT = "/System/Library/Fonts/HelveticaNeue.ttc"
PAPER, INK, HAIRLINE = (250, 249, 246), (29, 28, 26), (230, 226, 218)

# Each recorded segment: its source, the pieces of it to keep (from mark + offset to mark + offset,
# in the source's own seconds), and its lines, each placed at a mark of the source (or after the
# line before it, whichever is later). A segment ends when its pieces end or its last line ends,
# whichever is later; the last frame holds until then.
# The Agent tab's conversation, from "You asked" through the agent's message, in its 1920 by 1080
# take: the cards under it (the turn summary and the built-in assistant) stay out of the shot.
CONVERSATION = "crop=780:210:440:425"

RECORDED = {
    # Ana opens Commons: the page appears, the To check card, then the flagged decision.
    "brief": {"src": "site/integrity", "pieces": [("brief", -2.2, "used-now", 3.6)],
              "lines": [("demo", "d1", "brief", -2.1), ("demo", "d2", None, 0.0), ("demo", "d3", "flagged", -2.2),
                        ("demo", "d4", "used-now", 0.0)],
              "labels": [("brief", -2.2, "Ana's project, the next morning"), ("flagged", -0.2, "Her decision, and what changed under it")]},
    # Bob's agent, live in the Agent tab: a real `commons run`, calling check before it builds.
    "agent": {"src": "site/agentlive", "vf": f"{CONVERSATION},scale=1640:-2,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=0xfaf9f6", "pieces": [("paired", -1.1, "checked", 0.8)],
              "lines": [("demo", "d5", "paired", -1.0), ("demo", "d6", "checked", -1.0)],
              "labels": [("paired", -1.1, "Bob's agent, live in Commons")]},
    "decide": {"src": "site/integrity", "pieces": [("decide", -0.5, "decide", 2.2), ("decided", -0.4, "clean", 1.6)],
               "lines": [("demo", "d7", "decide", -0.3)],
               "labels": [("decide", -0.5, "Ana decides again")]},
}
# The before and after, side by side: run A as the agent's own chat on the left, run B in Commons
# on the right, from the live take. Both are the same scripted agent and task.
SPLIT = {
    "left": ("term/chat-a", None, 0.3, None, None, "Without Commons · a scripted run"),
    "right": ("site/agentlive", "paired", -0.3, "checked", 0.8, "With Commons · the same scripted agent"),
    "lines": [("evidence", "v1", 0.2), ("evidence", "v2", None), ("evidence", "v3", None)],
}
# The montage: one short cut of each part of the product, from takes already recorded, with one line.
MONTAGE = {
    "clips": [("site/integrity", "brief", -0.2, "brief", 1.2, "A workspace in your browser"),
              ("site/workswith", "workswith", 0.0, "workswith", 1.6, "Works with Claude Code, Codex, Kiro, and any MCP agent"),
              ("site/shared", "shared", 0.0, "shared", 1.3, "Shared setup for every agent"),
              ("site/agentlive", "checked", -0.6, "checked", 0.8, "Your agent's session, live", CONVERSATION)],
    "line": ("montage", "m1", 0.2),
}
# The order of the cut: recorded segments by name, Manim scenes by class name.
ORDER = ("Story", "Product", "brief", "agent", "decide", "split", "RealGraph", "Chain", "montage", "Judge",
         "Future", "EndCard")


def duration(path: Path) -> float:
    return float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                                capture_output=True, text=True, check=True).stdout)


def clip_length(script: str, key: str) -> float:
    with wave.open(str(HERE / "audio" / script / f"{key}.wav")) as w:
        return w.getnframes() / w.getframerate()


def run(args: list[str]) -> None:
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True)


def merge_source(tmp: Path) -> Path:
    """The two merge browsers side by side, as one source with merge-a's marks."""
    out = tmp / "merge-source.mp4"
    run(["-i", str(MEDIA / "site" / "merge-a.webm"), "-i", str(MEDIA / "site" / "merge-b.webm"),
         "-filter_complex", "[0:v][1:v]hstack=inputs=2,scale=1920:1080:force_original_aspect_ratio=decrease,"
         "pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=0xfaf9f6[v]", "-map", "[v]", "-c:v", "libx264", "-crf", "16", "-preset", "fast", str(out)])
    return out


def recorded(name: str, spec: dict, tmp: Path) -> tuple[Path, list[tuple[str, str, float]], list[tuple[float, str]]]:
    """Cuts one recorded segment to tmp/<name>.mp4. Returns it and its lines at their times in it."""
    if spec["src"] == "site/merge":
        src = merge_source(tmp)
        marks = json.loads((MEDIA / "site" / "merge-a.json").read_text())
    else:
        src = MEDIA / f"{spec['src']}.webm"
        marks_file = MEDIA / f"{spec['src']}.json"
        marks = json.loads(marks_file.read_text()) if spec["src"].startswith("site/") else {}
    total = duration(src)

    def at(mark: str | None, offset: float | None, default: float) -> float:
        if offset is None:
            return default
        return (marks[mark] if mark else 0.0) + offset

    pieces = [(at(a, x, 0.0), at(b, y, total)) for a, x, b, y in spec["pieces"]]
    starts, t = [], 0.0
    for a, b in pieces:
        starts.append(t)
        t += b - a
    cut = t

    def to_cut(mark: str | None, offset: float) -> float:
        s = (marks[mark] if mark else 0.0) + offset
        for (a, b), base in zip(pieces, starts):
            if a - 1e-6 <= s <= b + 1e-6:
                return base + s - a
        return min(max(0.0, s - pieces[0][0]), cut)

    lines, end = [], 0.0
    for script, key, mark, offset in spec["lines"]:
        start = max(to_cut(mark, offset), end + GAP if lines else 0.0)
        lines.append((script, key, start))
        end = start + clip_length(script, key)
    # A segment ends at most 0.6 s after its last line, so no shot runs on with no one speaking.
    length = min(cut, end + 0.6) if lines else cut
    length = max(length, end + 0.35)
    view = spec.get("vf", "scale=1920:1080")
    filt = "".join(f"[0:v]trim={a:.3f}:{b:.3f},setpts=PTS-STARTPTS,fps=60,{view},setsar=1[p{i}];" for i, (a, b) in enumerate(pieces))
    filt += "".join(f"[p{i}]" for i in range(len(pieces))) + f"concat=n={len(pieces)}:v=1:a=0[c];"
    filt += f"[c]tpad=stop_mode=clone:stop_duration={max(0.0, length - cut) + 0.1:.3f},trim=0:{length:.3f},format=yuv420p[v]"
    out = tmp / f"{name}.mp4"
    run(["-i", str(src), "-filter_complex", filt, "-map", "[v]", "-c:v", "libx264", "-crf", "16", "-preset", "fast", "-r", "60", str(out)])
    labels = [(to_cut(mark, offset) if mark else offset, words) for mark, offset, words in spec.get("labels", [])]
    return out, lines, labels


def cut(src: str, ma, xa, mb, xb, out: Path, vf: str = "scale=1920:1080") -> float:
    """Cuts one take from mark + offset to mark + offset (None: the take's start or end). Returns its length."""
    marks = json.loads((MEDIA / f"{src}.json").read_text()) if src.startswith("site/") else {}
    total = duration(MEDIA / f"{src}.webm")
    a = (marks[ma] if ma else 0.0) + xa
    b = total if (mb is None and xb is None) else (marks[mb] if mb else 0.0) + xb
    run(["-i", str(MEDIA / f"{src}.webm"), "-vf", f"trim={a:.3f}:{b:.3f},setpts=PTS-STARTPTS,fps=60,{vf},setsar=1,format=yuv420p",
         "-an", "-c:v", "libx264", "-crf", "16", "-preset", "fast", str(out)])
    return b - a


def split(tmp: Path) -> tuple[Path, list[tuple[str, str, float]], list[tuple[float, str]]]:
    """The side-by-side before and after, each half with its own label."""
    lines, end = [], 0.0
    for script, key, at in SPLIT["lines"]:
        start = at if at is not None else end + GAP
        lines.append((script, key, start))
        end = start + clip_length(script, key)
    halves = []
    for side in ("left", "right"):
        src, ma, xa, mb, xb, label = SPLIT[side]
        # Each half is 960 wide: the chat is already; the Agent tab's centre column is cropped from 1920.
        vf = "scale=960:1080" if side == "left" else f"{CONVERSATION},scale=920:-2,pad=960:1080:20:(oh-ih)/2:color=0xfaf9f6"
        out = tmp / f"split-{side}.mp4"
        length = cut(src, ma, xa, mb, xb, out, vf)
        halves.append((out, length, label))
    length = max(end + 0.35, *(h[1] for h in halves))
    for i, (_, _, label) in enumerate(halves):
        label_png(label, tmp / f"split-label{i}.png")
    args = []
    for out, _, _ in halves:
        args += ["-i", str(out)]
    args += ["-i", str(tmp / "split-label0.png"), "-i", str(tmp / "split-label1.png")]
    fc = "".join(f"[{i}:v]tpad=stop_mode=clone:stop_duration={length:.3f},trim=0:{length:.3f}[h{i}];" for i in range(2))
    fc += "[h0][h1]hstack=inputs=2[s];[s][2:v]overlay=x=40:y=36[s1];[s1][3:v]overlay=x=1000:y=36,format=yuv420p[v]"
    joined = tmp / "split.mp4"
    run([*args, "-filter_complex", fc, "-map", "[v]", "-c:v", "libx264", "-crf", "16", "-preset", "fast", "-r", "60", str(joined)])
    return joined, lines, []


def montage(tmp: Path) -> tuple[Path, list[tuple[str, str, float]], list[tuple[float, str]]]:
    """The montage: each clip cut from its take, joined, with one line and a label per clip."""
    parts, labels, at = [], [], 0.0
    for i, (src, ma, xa, mb, xb, label, *crop) in enumerate(MONTAGE["clips"]):
        out = tmp / f"montage{i}.mp4"
        view = f"{crop[0]},scale=1640:-2,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=0xfaf9f6" if crop else "scale=1920:1080"
        length = cut(src, ma, xa, mb, xb, out, view)
        parts.append(out)
        labels.append((at, label))
        at += length
    joined = tmp / "montage.mp4"
    lst = tmp / "montage.txt"
    lst.write_text("".join(f"file '{p}'\n" for p in parts))
    run(["-f", "concat", "-safe", "0", "-i", str(lst), "-c", "copy", str(joined)])
    script, key, start = MONTAGE["line"]
    length = duration(joined)
    if start + clip_length(script, key) + 0.3 > length:
        sys.exit(f"the montage is {length:.1f} s, too short for its line")
    return joined, [(script, key, start)], labels


def manim(scene: str) -> tuple[Path, list[tuple[str, str, float]], list[tuple[float, str]]]:
    cues = json.loads((HERE / "srt" / f"{scene}.json").read_text())
    return MANIM / f"{scene}.mp4", [(c["script"], c["key"], c["start"]) for c in cues], []


def caption_png(words: str, path: Path) -> None:
    """One caption: ink sans on a paper pill with a hairline, for the bottom of a 1920x1080 frame."""
    from PIL import Image, ImageDraw, ImageFont

    font = ImageFont.truetype(FONT, 40, index=0)
    lines = textwrap.wrap(words, 72)
    probe = ImageDraw.Draw(Image.new("RGBA", (10, 10)))
    widths = [probe.textlength(s, font=font) for s in lines]
    w, h = int(max(widths)) + 64, 52 * len(lines) + 30
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((0, 0, w - 1, h - 1), radius=22, fill=(*PAPER, 238), outline=(*HAIRLINE, 255), width=2)
    for i, (s, sw) in enumerate(zip(lines, widths)):
        d.text(((w - sw) / 2, 13 + 52 * i), s, font=font, fill=(*INK, 255))
    img.save(path)


def label_png(words: str, path: Path) -> None:
    """A shot's label: small ink sans on a white tag with a hairline, for the top left of the frame."""
    from PIL import Image, ImageDraw, ImageFont

    font = ImageFont.truetype(FONT, 30, index=0)
    probe = ImageDraw.Draw(Image.new("RGBA", (10, 10)))
    w, h = int(probe.textlength(words, font=font)) + 44, 56
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((0, 0, w - 1, h - 1), radius=14, fill=(255, 255, 255, 245), outline=(*HAIRLINE, 255), width=2)
    d.rectangle((0, 12, 5, h - 12), fill=(111, 107, 100, 255))
    d.text((24, 11), words, font=font, fill=(*INK, 255))
    img.save(path)


def ts(x: float) -> str:
    ms = int(round(x * 1000))
    return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02},{ms % 1000:03}"


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        parts, offset, voice, labels = [], 0.0, [], []
        for name in ORDER:
            if name == "montage":
                path, lines, marks = montage(tmp)
            elif name == "split":
                path, lines, marks = split(tmp)
            elif name in RECORDED:
                path, lines, marks = recorded(name, RECORDED[name], tmp)
            else:
                path, lines, marks = manim(name)
            parts.append(path)
            length = duration(path)
            print(f"  {name}: {length:.2f} s")
            voice += [(script, key, offset + at) for script, key, at in lines]
            # Each label stays until the next label of its segment, or the segment's end.
            for k, (at, words) in enumerate(marks):
                end = marks[k + 1][0] if k + 1 < len(marks) else length
                labels.append((offset + max(0.0, at), offset + end, words))
            offset += length
        said = {(s, k) for s, k, _ in voice}
        missing = [(s, k) for s in SCRIPTS for k in SCRIPTS[s] if (s, k) not in said]
        if missing:
            sys.exit(f"lines with no place in the cut: {missing}")
        if offset > LIMIT:
            sys.exit(f"the cut is {offset:.1f} s, over the {LIMIT:.0f} s limit")

        args = []
        for p in parts:
            args += ["-i", str(p)]
        n = len(parts)
        caps = []
        for i, (script, key, at) in enumerate(voice):
            png = tmp / f"cap{i}.png"
            caption_png(text(script, key), png)
            caps.append((png, at, at + clip_length(script, key)))
            args += ["-i", str(png)]
        tags = []
        for j, (a, b, words) in enumerate(labels):
            png = tmp / f"label{j}.png"
            label_png(words, png)
            tags.append((png, a, b))
            args += ["-i", str(png)]
        for script, key, _ in voice:
            args += ["-i", str(HERE / "audio" / script / f"{key}.wav")]
        fc = "".join(f"[{i}:v]fps=60,scale=1920:1080,setsar=1,format=yuv420p[v{i}];" for i in range(n))
        fc += "".join(f"[v{i}]" for i in range(n)) + f"concat=n={n}:v=1:a=0[base];"
        last = "base"
        for j, (_, a, b) in enumerate(caps):
            fc += f"[{last}][{n + j}:v]overlay=x=(W-w)/2:y=H-h-46:enable='between(t,{a:.3f},{b:.3f})'[o{j}];"
            last = f"o{j}"
        for j, (_, a, b) in enumerate(tags):
            fc += f"[{last}][{n + len(caps) + j}:v]overlay=x=40:y=36:enable='between(t,{a:.3f},{b:.3f})'[t{j}];"
            last = f"t{j}"
        k0 = n + len(caps) + len(tags)
        fc += "".join(f"[{k0 + i}:a]aresample=48000,adelay={int(round(at * 1000))}:all=1[a{i}];" for i, (_, _, at) in enumerate(voice))
        fc += "".join(f"[a{i}]" for i in range(len(voice))) + f"amix=inputs={len(voice)}:normalize=0,apad[a]"
        args += ["-filter_complex", fc, "-map", f"[{last}]", "-map", "[a]", "-t", f"{offset:.3f}", "-c:v", "libx264",
                 "-preset", "medium", "-crf", "18", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", str(OUT)]
        run(args)
    SRT.write_text("\n".join(f"{i}\n{ts(a)} --> {ts(b)}\n{text(s, k)}\n" for i, ((s, k, _), (_, a, b)) in enumerate(zip(voice, caps), 1)))
    total = duration(OUT)
    print(f"wrote {OUT} ({int(total // 60)}:{total % 60:04.1f}, {len(voice)} lines) and {SRT}")


if __name__ == "__main__":
    main()
