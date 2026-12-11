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

# Part 1, the story, drawn, in plain words: who, what, and the change no agent passed on.
STORY = {
    "s1": ("Meet a small team building an invoicing app.", 1.0),
    "s2": ("Ana, Bob, and Chen each work with an AI agent.", 1.0),
    "s3": ("Finance asked for invoices as PDFs. Ana's agent decided to use Stripe invoices.", 1.1),
    "s4": ("Then finance added a rule: every PDF must show the VAT number.", 1.1),
    "s5": ("Bob's agent never heard. It starts building the old way.", 1.1),
    "s6": ("Agents remember. But is what they remember still true?", 1.0),
}

# Part 2, the product, bridged from the story.
PRODUCT = {
    "r1": ("That's the problem Commons fixes.", 1.0),
    "r2": ("It's one shared memory for your team's agents, and it checks itself.", 1.1),
    "r3": ("Every fact has a source. Every decision has evidence.", 1.1),
}

# Part 3, the demo, on the live site. Each shot gets a lead-in before it, and a label on screen.
DEMO = {
    "d1": ("So what does Ana see when she opens Commons the next morning?", 1.1),
    "d2": ("Commons has already found the problem. One decision needs a check.", 1.1),
    "d3": ("She opens it to see what changed.", 1.1),
    "d4": ("Her decision used the old request. The source now asks for the VAT number.", 1.1),
    "d5": ("Now Bob's agent is about to start work.", 1.1),
    "d6": ("Before building, it checks with Commons. It's told the rule changed.", 1.1),
    "d7": ("So Ana makes a new decision, and the warning clears.", 1.1),
}

# The before and after, side by side.
EVIDENCE = {
    "v1": ("Here's that moment side by side, in a scripted run.", 1.1),
    "v2": ("Without Commons, Bob's agent builds the old PDF, with no warning.", 1.1),
    "v3": ("With Commons, it stops, and Commons names the change.", 1.1),
}

# How it works, led in plainly before any graph word.
HOW = {
    "h1": ("How does Commons know?", 1.0),
    "h2": ("Everything the team and the agents write goes into one graph.", 1.1),
    "h3": ("Each decision links to what it replaced, and the facts behind it.", 1.1),
    "h4": ("So asking why just follows those links: one query on Relate.", 1.0),
}

# What is ready: a complete product.
MONTAGE = {
    "m1": ("And it's not just a demo. It's a complete product, for any agent.", 1.1),
}

# The line to remember.
JUDGE = {
    "j1": ("Every other tool helps agents remember.", 1.0),
    "j2": ("Commons tells them when what they remember stopped being true.", 1.0),
}

# What's coming, as a bridge and a short list.
FUTURE = {
    "g1": ("So what's coming? More places your team already works.", 1.1),
    "g2": ("Google Docs, Linear, Jira, and Slack. Later, a hosted Commons.", 1.1),
}

END = {
    "z1": ("Every agent, every tool, one memory your team can trust.", 1.0),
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
