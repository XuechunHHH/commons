"""The narration of the Commons video, one sentence per line, in order (plan: video/presentation.md).

Each entry is (caption, speed) or (caption, speed, spoken). `spoken` is what the voice reads when
the caption's spelling would be misread. Every sentence is short, at most about 12 words. The parts
follow the cut: the story, Commons in one breath, an agent with no memory, the live demo, the
evidence, how it works, what comes next, and the end card.

    uv run --no-project --with kokoro-onnx --with soundfile python video/narration.py

writes video/audio/<part>/<key>.wav for every part with Kokoro (Apache-2.0), run locally. The model
files go to ~/.cache/querymem-tts on the first run.
"""

from __future__ import annotations

RELATE = "re-late"

# The day the time-slider take drags back to, in December. video/record_site.mjs reads it from
# here, and video/assemble.py checks the take reached it.
SLIDER_DAY = 8
ORDINAL = {3: "third", 7: "seventh", 8: "eighth", 9: "ninth"}

# Part 1, the story, drawn: a team, its agents, and a decision one agent never hears about.
STORY = {
    "s1": ("Imagine a small team building a product.", 1.0),
    "s2": ("Each person works with an AI agent.", 1.0),
    "s3": ("One uses Claude Code. One uses Codex. One uses Kiro.", 1.0,
           "One uses Claude Code. One uses Codex. One uses Keero."),
    "s4": ("One day, Ana and her agent talk for an hour.", 1.0),
    "s5": ("They decide to use Stripe invoices, not their own PDFs.", 1.0),
    "s6": ("Bob's agent never hears about it.", 1.0),
    "s7": ("The next day, it starts building PDFs again.", 1.0),
    "s8": ("Then a new teammate asks: why did we switch?", 1.0),
    "s9": ("The answer is lost in a chat, an issue, and a Notion page.", 1.0),
}

# Part 2, the product in one breath.
PRODUCT = {
    "r1": ("Commons fixes this.", 1.0),
    "r2": ("It's one shared memory under every agent on the team.", 1.0),
    "r3": ("It also reads your GitHub and Notion.", 1.0),
    "r4": ("Keep your agents. Commons is the memory under them.", 1.0),
}

# A terminal: the proof of s6, an agent with no memory.
BEFORE = {
    "p2": ("An agent with no memory answered none of our three questions.", 1.05),
}

# Part 3, the demo, recorded on the live site. Each shot also has a label on screen.
DEMO = {
    "d0": ("Here is that same team, in Commons.", 1.0),
    "o1": ("Ask why, and the answer comes with its sources.", 1.0),
    "d1": ("The board holds everyone's work, with GitHub and Notion.", 1.05),
    "d2": ("Issue #9 shows the decision it led to, and why.", 1.05,
           "Issue number nine shows the decision it led to, and why."),
    "u1": ("Commons proposes updates. A person approves each one.", 1.05),
    "d3": (f"The time slider shows what the team knew on December {SLIDER_DAY}.", 1.05,
           f"The time slider shows what the team knew on December {ORDINAL[SLIDER_DAY]}."),
    "d4": ("Two teammates go offline, and each records a decision.", 1.05),
    "d5": ("Back online, both browsers merge, and nothing is lost.", 1.05),
}

# The evidence: the same questions with Commons, and the real graph.
EVIDENCE = {
    "e1": ("Asking Commons' memory instead, two of the three come back sourced.", 1.05),
    "q3": ("Relate runs in the browser, and in Node.js from one .rl file.", 1.05,
           f"{RELATE.capitalize()} runs in the browser, and in Node.js from one dot R L file."),
    "e4": ("The why chain is one traversal, in under a millisecond.", 1.0),
}

# How it works, in one line.
HOW = {
    "f3": ("Commons turns \"why did we do this?\" into one graph traversal.", 0.95),
}

FUTURE = {
    "g1": ("Next: Google Docs, Obsidian, Linear, Jira, and Slack.", 1.05),
    "g3": ("Later, a hosted platform for teams.", 1.05),
}

END = {
    "z1": ("Every agent, every tool, one memory your team owns.", 0.95),
}

SCRIPTS = {"story": STORY, "product": PRODUCT, "before": BEFORE, "demo": DEMO, "evidence": EVIDENCE,
           "how": HOW, "future": FUTURE, "end": END}
VOICE = "am_michael"


def text(script: str, key: str) -> str:
    """The caption of one line."""
    return SCRIPTS[script][key][0]


def spoken(script: str, key: str) -> str:
    """What the voice reads for one line."""
    entry = SCRIPTS[script][key]
    return entry[2] if len(entry) > 2 else entry[0]


def main() -> None:
    import sys
    from pathlib import Path

    import soundfile as sf
    from kokoro_onnx import Kokoro

    models = Path.home() / ".cache" / "querymem-tts"
    base = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"
    models.mkdir(parents=True, exist_ok=True)
    for name in ("kokoro-v1.0.onnx", "voices-v1.0.bin"):
        if not (models / name).is_file():
            import urllib.request

            urllib.request.urlretrieve(f"{base}/{name}", models / name)
    tts = Kokoro(str(models / "kokoro-v1.0.onnx"), str(models / "voices-v1.0.bin"))
    total = 0.0
    for script in sys.argv[1:] or list(SCRIPTS):
        out = Path(__file__).parent / "audio" / script
        out.mkdir(parents=True, exist_ok=True)
        part = 0.0
        for key, entry in SCRIPTS[script].items():
            samples, rate = tts.create(spoken(script, key), voice=VOICE, speed=entry[1], lang="en-us")
            sf.write(out / f"{key}.wav", samples, rate)
            part += len(samples) / rate
            print(f"  {script}/{key}: {len(samples) / rate:.2f} s  {len(entry[0].split())} words")
        print(f"{script}: {len(SCRIPTS[script])} clips, {part:.1f} s of speech", flush=True)
        total += part
    print(f"total {total:.1f} s of speech")


if __name__ == "__main__":
    main()
