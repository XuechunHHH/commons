"""The narration of the Commons video, one sentence per line, in order (plan: video/presentation.md).

Each entry is (caption, speed) or (caption, speed, spoken). `spoken` is what the voice reads when
the caption's spelling would be misread. Every sentence is short, at most about 12 words. The parts
follow the cut: the story, Commons in one breath, the live integrity demo, the evidence, how it
works, a montage of what is built, the line to remember, what comes next, and the end card.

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

# Part 1, the story, drawn: a team, its agents, a decision, and a source that changed under it.
STORY = {
    "s1": ("Imagine a small team building a product.", 1.0),
    "s2": ("Each person works with an AI agent: Claude Code, Codex, or Kiro.", 1.0,
           "Each person works with an AI agent: Claude Code, Codex, or Keero."),
    "s4": ("Ana's agent decides to use Stripe invoices, not their own PDFs.", 1.0),
    "s5": ("It's based on finance's GitHub issue #9.", 1.0, "It's based on finance's GitHub issue, number nine."),
    "s6": ("On December 10, finance changes #9: the PDF needs the VAT number.", 1.0,
           "On December tenth, finance changes number nine: the PDF needs the VAT number."),
    "s7": ("Bob's agent starts building on the old decision.", 1.0),
    "s8": ("Agents remember. But is what they remember still true?", 1.0),
}

# Part 2, the product in one breath.
PRODUCT = {
    "r1": ("Commons checks your agents' shared memory.", 1.0),
    "r2": ("Every fact has a source. Every decision has evidence.", 1.0),
    "r3": ("Underneath is a graph database, Relate, in your browser or Node.js.", 1.05,
           f"Underneath is a graph database, {RELATE}, in your browser or Node.js."),
}

# Part 3, the demo, recorded on the live site. Each shot also has a label on screen.
DEMO = {
    "d0": ("Here is that same team, in Commons.", 1.0),
    "d1": ("The Brief shows one thing to check: a decision whose source changed.", 1.05),
    "d2": ("Open it: what the decision used, and what the source says now.", 1.05),
    "d3": ("Before building, Bob's agent calls check. It's told #9 changed.", 1.0,
           "Before building, Bob's agent calls check. It's told number nine changed."),
    "d4": ("A person makes a new decision, and the count goes to zero.", 1.05),
    "d5": ("And why is still one graph traversal.", 1.0),
}

# The evidence: one scripted run without and with check, the query time, and the real graph.
EVIDENCE = {
    "v1": ("One scripted run: the same task, without Commons, then with it.", 1.05),
    "v2": ("Without it, the agent builds on the stale decision.", 1.05),
    "v3": ("With check, it stops, and points to the change.", 1.0),
    "v4": ("On Relate, the check query takes about a millisecond.", 1.0,
           f"On {RELATE}, the check query takes about a millisecond."),
    "v5": ("The real graph behind it, from one .rl file.", 1.0,
           "The real graph behind it, from one dot R L file."),
}

# How it works: how the memory is stored and queried.
HOW = {
    "f1": ("Every write becomes an event in a graph. Why and check both query it.", 1.0),
}

# Built end to end, a quick labeled montage.
MONTAGE = {
    "m1": ("Built end to end: workspace, CLI, MCP, and sources.", 1.05,
           "Built end to end: workspace, C L I, M C P, and sources."),
}

# The line to remember.
JUDGE = {
    "j1": ("Every other tool helps agents remember.", 0.95),
    "j2": ("Commons tells them when what they remember stopped being true.", 0.95),
}

FUTURE = {
    "g1": ("Next: more sources, and a hosted platform for teams.", 1.05),
}

END = {
    "z1": ("Context your agents can trust.", 0.95),
}

SCRIPTS = {"story": STORY, "product": PRODUCT, "demo": DEMO, "evidence": EVIDENCE, "how": HOW,
           "montage": MONTAGE, "judge": JUDGE, "future": FUTURE, "end": END}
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
