"""Checks the final audio against the captions: faster-whisper transcribes the cut, and every caption
word must be heard. A misread word is fixed with a spoken override in video/narration.py.

    uv run --no-project --with faster-whisper python video/transcript_check.py

Exits 1 and lists the differences if the transcript and the captions disagree.
"""

from __future__ import annotations

import difflib
import re
import sys
from pathlib import Path

HERE = Path(__file__).parent
CUT = Path.home() / "Downloads" / "commons-video" / "commons-video.mp4"
MODEL = "small.en"
# Spellings that are the same word: the caption's form, then what Whisper may write for it.
SAME = {"129": {"one hundred twenty-nine", "one hundred and twenty-nine"},
        "#9": {"number nine", "number 9", "# 9"},
        # Spellings Whisper picks for a word the voice says right: "Claude" sounds like "clawed", and
        # Whisper does not know Kiro, which the voice reads as "Keeros".
        "claude": {"clawed", "cloud"},
        "kiros": {"kero's", "keros", "kiroz", "keeros"},
        "ciphertext": {"cipher text", "cipher-text"},
        # "agents" and "agent's" sound the same.
        "agents": {"agent's"}}


def words(s: str) -> list[str]:
    s = s.lower().replace("’", "'")
    for caption, heard in SAME.items():
        for h in heard:
            s = re.sub(rf"(?<![\w#]){re.escape(h)}(?!\w)", caption, s)
    return re.findall(r"[#\w']+", s)


def main() -> None:
    import subprocess
    import tempfile
    import wave

    import numpy as np
    from faster_whisper import WhisperModel

    captions = re.findall(r"-->.*\n(.+)", (HERE / "presentation.srt").read_text())
    model = WhisperModel(MODEL, device="cpu", compute_type="int8")
    # The audio as 16 kHz mono samples, decoded by ffmpeg, so Whisper's own decoder is not needed.
    with tempfile.TemporaryDirectory() as d:
        wav = Path(d) / "cut.wav"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(CUT), "-ac", "1", "-ar", "16000", str(wav)], check=True)
        with wave.open(str(wav)) as w:
            audio = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768
    segments, _ = model.transcribe(audio, language="en", beam_size=5, vad_filter=True)
    heard = " ".join(seg.text for seg in segments)
    print("transcript:", heard.strip())
    a, b = words(" ".join(captions)), words(heard)
    diffs = [(op, a[i1:i2], b[j1:j2]) for op, i1, i2, j1, j2 in difflib.SequenceMatcher(a=a, b=b, autojunk=False).get_opcodes() if op != "equal"]
    for op, want, got in diffs:
        print(f"{op}: captions {' '.join(want)!r}, heard {' '.join(got)!r}")
    print(f"{len(a)} caption words, {len(diffs)} differences")
    sys.exit(1 if diffs else 0)


if __name__ == "__main__":
    main()
