"""The narration of the Commons video, one sentence per line, in order (plan: video/presentation.md).

Each entry is (caption, speed) or (caption, speed, spoken). `spoken` is what the voice reads when
the caption's spelling would be misread. Every sentence is short, at most about 12 words. The parts
follow the cut: the cold open, the agent without memory, what Commons is, the live demo, the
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

# Recorded on the live site: the sample answers why.
COLD = {
    "o1": ("Why did we switch to Stripe invoices?", 1.0),
    "o2": ("Commons answers from your team's memory, with its sources.", 1.05),
}

# A terminal: the same questions to an agent with no memory.
BEFORE = {
    "p1": ("Agents forget. So does your team.", 1.05),
    "p2": ("An agent with no memory answered none of our three questions.", 1.1),
}

# What Commons is, and who it is for, over the live site.
POSITION = {
    "q1": ("Keep your agents. Commons is the memory under them.", 1.05),
    "q2": ("It's for developers running several agents, and their teammates.", 1.1),
    "q3": ("Relate runs in the browser, and in Node.js from one .rl file.", 1.1,
           f"{RELATE.capitalize()} runs in the browser, and in Node.js from one dot R L file."),
}

# The live demo, recorded on the site.
DEMO = {
    "d1": ("One board holds your agents' work, GitHub, and Notion.", 1.05),
    "d2": ("Open issue #9. Its decision and the reasons are one click away.", 1.1,
           "Open issue number nine. Its decision and the reasons are one click away."),
    "u1": ("Commons proposes updates. A person approves each one.", 1.05),
    "d3": (f"Drag back to December {SLIDER_DAY}, and see what the team knew.", 1.05,
           f"Drag back to December {ORDINAL[SLIDER_DAY]}, and see what the team knew."),
    "d4": ("Two teammates pause sync, and each records a decision.", 1.05),
    "d5": ("Back online, both browsers merge, and nothing is lost.", 1.05),
}

# The evidence: the same questions with Commons, the real graph, and measured numbers.
EVIDENCE = {
    "e1": ("Asking Commons' memory instead, two of the three come back sourced.", 1.05),
    "e2": ("The sample's real graph, read from its .rl file by Relate.", 1.05,
           f"The sample's real graph, read from its dot R L file by {RELATE}."),
    "e3": ("Issue #9 reaches one decision, a closed PR, and an open issue.", 1.05,
           "Issue number nine reaches one decision, a closed P R, and an open issue."),
    "e4": ("The why chain is one traversal, in under a millisecond.", 1.0),
}

# How it works, 3Blue1Brown style.
HOW = {
    "f1": ("Every change is an event, synced in a signed, encrypted envelope.", 1.0),
    "f2": ("Events build a graph that links decisions, people, PRs, and docs.", 1.05,
           "Events build a graph that links decisions, people, P Rs, and docs."),
    "f3": ("Commons turns \"why did we do this?\" into one graph traversal.", 0.95),
    "f4": ("Merging is a set union, property-tested to give the same graph.", 1.05),
}

FUTURE = {
    "g1": ("Next: Google Docs, Obsidian, Linear, Jira, and Slack.", 1.05),
    "g3": ("Later, a hosted platform for teams.", 1.05),
}

END = {
    "z1": ("Every agent, every tool, one memory your team owns.", 0.95),
}

SCRIPTS = {"cold": COLD, "before": BEFORE, "position": POSITION, "demo": DEMO, "evidence": EVIDENCE,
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
