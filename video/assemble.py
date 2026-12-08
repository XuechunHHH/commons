"""Builds the Commons video: parts 1 to 3, the part 4 slot, and the end card, each with its narration
placed at its caption times, plus one SRT for the whole cut.

    uv run --no-project python video/assemble.py

Reads the 1080p60 renders in video/media and the per-part SRTs the scenes wrote to video/srt.
Writes ~/Downloads/commons-video/commons-video.mp4 and video/presentation.srt. Fails if the cut is
longer than the limit.
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
from narration import SCRIPTS  # noqa: E402

V = HERE / "media" / "videos" / "presentation" / "1080p60"
OUT_DIR = Path.home() / "Downloads" / "commons-video"
OUT = OUT_DIR / "commons-video.mp4"
SRT = HERE / "presentation.srt"
LIMIT = 115.0  # 1:55, under the hackathon's 2-minute limit
# (scene, narration part or None): the order of the cut. Part4Slot is silent until the live
# recording replaces it.
SEGMENTS = (("Part1", "part1"), ("Part2", "part2"), ("Part3", "part3"), ("Part4Slot", None), ("EndCard", "end"))


def srt_cues(path: Path) -> list[tuple[float, float, str]]:
    def s(h, m, sec, ms):
        return (int(h) * 60 + int(m)) * 60 + int(sec) + int(ms) / 1000

    return [(s(*m[:4]), s(*m[4:8]), m[8]) for m in re.findall(
        r"(\d\d):(\d\d):(\d\d),(\d+) --> (\d\d):(\d\d):(\d\d),(\d+)\n(.+)", path.read_text())]


def duration(path: Path) -> float:
    return float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                                capture_output=True, text=True, check=True).stdout)


def ts(x: float) -> str:
    ms = int(round(x * 1000))
    return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02},{ms % 1000:03}"


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    offset = 0.0
    videos, voice, cues = [], [], []
    for scene, part in SEGMENTS:
        mp4 = V / f"{scene}.mp4"
        videos.append(mp4)
        if part is not None:
            part_cues = srt_cues(HERE / "srt" / f"{part}.srt")
            keys = list(SCRIPTS[part])
            if len(part_cues) != len(keys):
                sys.exit(f"{scene}: {len(part_cues)} captions but {len(keys)} lines. Render {scene} again.")
            for key, (a, b, t) in zip(keys, part_cues):
                voice.append((HERE / "audio" / part / f"{key}.wav", offset + a))
                cues.append((offset + a, offset + b, t))
        offset += duration(mp4)
    if offset > LIMIT:
        sys.exit(f"the cut is {offset:.1f} s, over the {LIMIT:.0f} s limit")

    args = ["ffmpeg", "-v", "error", "-y"]
    for mp4 in videos:
        args += ["-i", str(mp4)]
    for wav, _ in voice:
        args += ["-i", str(wav)]
    n = len(videos)
    norm = "fps=60,scale=1920:1080,setsar=1,format=yuv420p"
    fc = "".join(f"[{i}:v]{norm}[v{i}];" for i in range(n))
    fc += "".join(f"[v{i}]" for i in range(n)) + f"concat=n={n}:v=1:a=0[v];"
    fc += "".join(f"[{n + i}:a]aresample=48000,adelay={int(round(at * 1000))}:all=1[a{i}];" for i, (_, at) in enumerate(voice))
    fc += "".join(f"[a{i}]" for i in range(len(voice))) + f"amix=inputs={len(voice)}:normalize=0,apad[a]"
    args += ["-filter_complex", fc, "-map", "[v]", "-map", "[a]", "-t", f"{offset:.3f}", "-c:v", "libx264", "-preset", "medium",
             "-crf", "18", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", str(OUT)]
    subprocess.run(args, check=True)
    SRT.write_text("\n".join(f"{i}\n{ts(a)} --> {ts(b)}\n{t}\n" for i, (a, b, t) in enumerate(cues, 1)))
    total = duration(OUT)
    print(f"wrote {OUT} ({int(total // 60)}:{total % 60:04.1f}, {len(cues)} captions) and {SRT}")


if __name__ == "__main__":
    main()
