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
VOCABULARY = "Commons, Relate, OpenAI, Anthropic, DeepSeek, Stripe invoices, GitHub issue #9, Notion, Kiro, Codex, Claude Code, Ollama, check, the VAT number, CLI, MCP, a .rl file."
# Spellings that are the same word: the caption's form, then what Whisper may write for it.
SAME = {"1500": {"1,500", "fifteen hundred"},
        "129": {"one hundred twenty-nine", "one hundred and twenty-nine"},
        "#9": {"number nine", "number 9", "# 9"},
        "one": {"1"},
        "3": {"3rd", "third"},
        "8": {"8th", "eighth"},
        "10": {"10th", "tenth"},
        # Spellings Whisper picks for a word the voice says right, or for words that sound the same.
        "claude": {"clawed", "cloud"},
        "kiros": {"kero's", "keros", "kiroz", "keeros"},
        "ciphertext": {"cipher text", "cipher-text"},
        "agents": {"agent's", "agents'"},
        "sample's": {"samples"},
        "ollama": {"olama"},
        "records": {"record's"},
        # Whisper writes the name Chen as "Chin".
        "chen": {"chin"},
        "openai": {"open ai"},
        "deepseek": {"deep seek", "deep-seek"},
        "github": {"get hub", "git hub"},
        # "signed write" and "sign right" sound the same.
        "signed write": {"sign right", "signed right"},
        "why": {"y"},
        "prs": {"pr's"},
        "node.js": {"node. js", "node js", "node.js"}}


def words(s: str) -> list[str]:
    s = s.lower().replace("’", "'")
    s = re.sub(r"node[.,]?\s+js", "node.js", s)
    s = re.sub(r"(\w)\.rl\b", r"\1 .rl", s)
    for caption, heard in SAME.items():
        for h in heard:
            s = re.sub(rf"(?<![\w#]){re.escape(h)}(?!\w)", caption, s)
    return [w.strip("'").rstrip(".") for w in re.findall(r"[#\w'.]+", s.replace(". ", " ")) if w.strip("'.")]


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
    # The product's own words, so Whisper spells names it can't know; the audio itself is unchanged.
    segments, _ = model.transcribe(audio, language="en", beam_size=5, vad_filter=True, initial_prompt=VOCABULARY)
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
