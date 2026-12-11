"""Builds the Commons video from its parts: live recordings of the site and the Manim scenes. It
cuts each recording at the moments the recorder marked, lays every narration clip where it belongs,
draws the captions and shot labels on top, and writes one SRT for the whole cut.

    uv run --no-project --with pillow python video/assemble.py

Reads video/media/site/*.webm and *.json (video/record_site.mjs), the 1080p60 Manim renders, and
video/srt/<Scene>.json (the scenes' cue times). Every take is recorded at 1920 by 1080, the cut's
own size, so nothing is enlarged. Writes ~/Downloads/commons-video/commons-video.mp4 and
video/presentation.srt, and fails if the cut is longer than the limit.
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
LIMIT = 119.5  # 1:59.5, under the hackathon's 2-minute limit
# The first frame is the YouTube cover, the PNG scaled to 1920 by 1080 with nothing on it. It holds
# COVER_HOLD s, pushing in slowly after its first frame, then the story cuts in. The first line's
# voice starts over the cover (presentation.py's LEAD), so no pause runs past 0.7 s, and its
# caption waits for the story.
COVER = OUT_DIR / "youtube-cover-clay.png"
COVER_HOLD = 1.0
GAP = 0.15  # the silence between two lines of a recorded segment
LEAD = 0.15  # the most a recorded segment shows before its first line
TAIL = 0.25  # the picture after a recorded segment's last line
FONT = "/System/Library/Fonts/HelveticaNeue.ttc"
PAPER, INK, HAIRLINE = (250, 249, 246), (29, 28, 26), (230, 226, 218)

# Each recorded segment: its source, the pieces of it to keep (from mark + offset to mark + offset,
# in the source's own seconds), its lines, each tied to a mark of the source, and its labels. The
# lines play back to back, and `recorded` re-times the video so each mark lands on its line.
RECORDED = {
    # Ana opens Commons: the page appears, the To check card, then the flagged decision.
    "brief": {"src": "site/morning", "pieces": [("brief", -2.2, "used-now", 3.8)],
              "lines": [("demo", "d1", "brief", -2.1), ("demo", "d2", "card", -2.0), ("demo", "d3", "flagged", -2.2),
                        ("demo", "d4", "used-now", -0.6)],
              "labels": [("brief", -2.2, "Ana's project, the next morning"), ("flagged", -0.2, "Her decision, and what changed under it")]},
    # Bob's agent, live in the Agent tab: a real `commons run` of the scripted agent, calling check.
    "agent": {"src": "site/agentlive", "pieces": [("paired", -1.2, "end", 0.0)],
              "lines": [("demo", "d5", "paired", -1.1), ("demo", "d6", "checked", -1.6)],
              "labels": [("paired", -1.2, "Bob's agent, a scripted run, live in Commons")]},
    # Ana decides again, and the Brief's line says every decision holds.
    "decide": {"src": "site/morning", "pieces": [("decide", -0.9, "decide", 1.0), ("clean", -1.0, "clean", 2.0)],
               "lines": [("demo", "d7", "decide", -0.8)],
               "labels": [("decide", -0.9, "Ana decides again")]},
    # How to try it: the landing page and its two buttons.
    "guide": {"src": "site/guide", "pieces": [("landing", -0.2, "ctas", 3.6)],
              "lines": [("guide", "k1", "landing", -0.1), ("guide", "k2", "ctas", 0.6)],
              "labels": [("landing", -0.2, "commons-memory.pages.dev")]},
    # Settings, Assistant: OpenAI with its empty API key field, then Ollama, and Test connection.
    "assistant": {"src": "site/assistant",
                  "pieces": [("openai", -0.5, "ollama", 3.1), ("test", -1.1, "test", 1.2)],
                  "lines": [("guide", "k4", "openai", -0.4), ("guide", "k6", "ollama", 0.15), ("guide", "k7", "test", -1.1)],
                  "labels": [("openai", -0.5, "Settings · Assistant")]},
}
# The order of the cut: recorded segments by name, Manim scenes by class name.
ORDER = ("Story", "Product", "brief", "agent", "decide", "GrowGraph", "Chain", "Check", "guide", "assistant", "Terminals",
         "Proof", "EndCard")


def duration(path: Path) -> float:
    return float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                                capture_output=True, text=True, check=True).stdout)


def clip_length(script: str, key: str) -> float:
    with wave.open(str(HERE / "audio" / script / f"{key}.wav")) as w:
        return w.getnframes() / w.getframerate()


def run(args: list[str]) -> None:
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True)


def recorded(name: str, spec: dict, tmp: Path) -> tuple[Path, list[tuple[str, str, float]], list[tuple[float, str]]]:
    """Cuts one recorded segment to tmp/<name>.mp4. Returns it and its lines at their times in it."""
    src = MEDIA / f"{spec['src']}.webm"
    marks = json.loads((MEDIA / f"{spec['src']}.json").read_text())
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

    # The lines run back to back, GAP apart, from the first line's mark. The video between two
    # lines' marks is re-timed, sped up or slowed down, so each mark still lands on its line and
    # no one waits on the picture. Knots pair a time in the cut with a time in the output.
    knots, out_t, last = [(0.0, 0.0)], 0.0, 0.0
    lines = []
    for i, (script, key, mark, offset) in enumerate(spec["lines"]):
        a = max(to_cut(mark, offset), last + 0.2)
        out_t = min(a, LEAD) if i == 0 else out_t
        knots.append((a, out_t))
        lines.append((script, key, out_t))
        last = a
        out_t += clip_length(script, key) + GAP
    length = out_t - GAP + TAIL
    knots.append((max(cut, last + 0.2), length))
    speeds = []
    for (a, x), (b, y) in zip(knots, knots[1:]):
        speeds.append((a, b, (y - x) / (b - a)))
    slowest, fastest = max(f for *_, f in speeds), min(f for *_, f in speeds)
    print(f"    {name}: video stretched {fastest:.2f}x to {slowest:.2f}x")
    if slowest > 2.6 or fastest < 0.3:
        sys.exit(f"{name}: the video would play at {1 / slowest:.2f}x to {1 / fastest:.2f}x speed; move its marks")

    def to_out(t: float) -> float:
        for (a, x), (b, y) in zip(knots, knots[1:]):
            if t <= b:
                return x + (max(t, a) - a) * (y - x) / (b - a)
        return length

    view = "scale=1920:1080"
    filt = "".join(f"[0:v]trim={a:.3f}:{b:.3f},setpts=PTS-STARTPTS,fps=60,{view},setsar=1[p{i}];" for i, (a, b) in enumerate(pieces))
    filt += "".join(f"[p{i}]" for i in range(len(pieces))) + f"concat=n={len(pieces)}:v=1:a=0,tpad=stop_mode=clone:stop_duration=1[c];"
    filt += f"[c]split={len(speeds)}" + "".join(f"[s{i}]" for i in range(len(speeds))) + ";"
    filt += "".join(f"[s{i}]trim={a:.3f}:{b:.3f},setpts=(PTS-STARTPTS)*{f:.5f}[r{i}];" for i, (a, b, f) in enumerate(speeds))
    filt += "".join(f"[r{i}]" for i in range(len(speeds))) + f"concat=n={len(speeds)}:v=1:a=0,fps=60,"
    filt += f"tpad=stop_mode=clone:stop_duration=0.2,trim=0:{length:.3f},format=yuv420p[v]"
    out = tmp / f"{name}.mp4"
    run(["-i", str(src), "-filter_complex", filt, "-map", "[v]", "-c:v", "libx264", "-crf", "16", "-preset", "fast", "-r", "60", str(out)])
    labels = [(to_out(to_cut(mark, offset)) if mark else offset, words) for mark, offset, words in spec.get("labels", [])]
    return out, lines, labels


def manim(scene: str) -> tuple[Path, list[tuple[str, str, float]], list[tuple[float, str]]]:
    cues = json.loads((HERE / "srt" / f"{scene}.json").read_text())
    return MANIM / f"{scene}.mp4", [(c["script"], c["key"], c["start"]) for c in cues], []


def with_cover(path: Path, tmp: Path) -> Path:
    """The first part with the cover before it, cut straight into the part."""
    out = tmp / "cover-story.mp4"
    filt = (f"[0:v]scale=1920:1080:flags=lanczos,fps=60,scale=w='trunc(1920*(1+0.012*t)/2)*2':h=-2:eval=frame:flags=lanczos,"
            f"crop=1920:1080,trim=0:{COVER_HOLD:.3f},setpts=PTS-STARTPTS,setsar=1,format=yuv420p[c];"
            f"[1:v]fps=60,scale=1920:1080,setsar=1,format=yuv420p[s];[c][s]concat=n=2:v=1:a=0[v]")
    run(["-loop", "1", "-framerate", "60", "-t", f"{COVER_HOLD + 0.2:.3f}", "-i", str(COVER), "-i", str(path), "-filter_complex", filt,
         "-map", "[v]", "-c:v", "libx264", "-crf", "10", "-preset", "fast", "-r", "60", str(out)])
    return out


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
            if name in RECORDED:
                path, lines, marks = recorded(name, RECORDED[name], tmp)
            else:
                path, lines, marks = manim(name)
            if not parts:
                path = with_cover(path, tmp)
                lines = [(script, key, at + COVER_HOLD) for script, key, at in lines]
                assert lines[0][2] < COVER_HOLD, "the first line should start over the cover"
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
            caps.append((png, max(at, COVER_HOLD), at + clip_length(script, key)))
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
                 "-preset", "medium", "-crf", "18",
                 # The cover's second is kept near lossless, so the first frame matches the PNG.
                 "-x264-params", f"zones=0,{int(COVER_HOLD * 60) - 1},q=1", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", str(OUT)]
        run(args)
    SRT.write_text("\n".join(f"{i}\n{ts(a)} --> {ts(b)}\n{text(s, k)}\n" for i, ((s, k, _), (_, a, b)) in enumerate(zip(voice, caps), 1)))
    total = duration(OUT)
    print(f"wrote {OUT} ({int(total // 60)}:{total % 60:04.1f}, {len(voice)} lines) and {SRT}")


if __name__ == "__main__":
    main()
