"""The narration of the Commons video, one sentence per line, in order (plan: video/presentation.md).

Each entry is (caption, speed) or (caption, speed, spoken). `spoken` is what the voice reads when
the caption's spelling would be misread. Every sentence is short, at most about 12 words. The parts
follow the cut: the story, Commons in one breath, the live integrity demo, how it works (the
sample's events growing the graph, then the "why" links), a guide to trying it, and the end card.

    uv run --no-project --with kokoro-onnx --with soundfile python video/narration.py

writes video/audio/<part>/<key>.wav for every part with Kokoro (Apache-2.0), run locally. The model
files go to ~/.cache/querymem-tts on the first run.
"""

from __future__ import annotations

# Part 1, the story, drawn, in plain words: who, what, and the change no agent passed on.
STORY = {
    "s2": ("Ana, Bob, and Chen build an invoicing app, each with an AI agent.", 1.05),
    "s3": ("Finance asked for PDF invoices, so Ana's agent chose Stripe invoices.", 1.1),
    "s4": ("Then finance added a rule: every PDF must show the VAT number.", 1.1),
    "s5": ("Bob's agent never heard. It starts building the old way.", 1.1),
    "s6": ("Agents remember. But is what they remember still true?", 1.0),
}

# Part 2, the product, bridged from the story.
PRODUCT = {
    "r1": ("That's the problem Commons fixes.", 1.0),
    "r2": ("It's one shared memory for your team's agents, and it checks itself.", 1.1),
}

# Part 3, the demo, on the live site. Each shot gets a lead-in before it, and a label on screen.
DEMO = {
    "d1": ("So what does Ana see the next morning?", 1.1),
    "d2": ("Commons has already found the problem. One decision needs a check.", 1.1),
    "d3": ("She opens it to see what changed.", 1.1),
    "d4": ("Her decision used the old request. The source now asks for the VAT number.", 1.1),
    "d5": ("Now Bob's agent is about to start work.", 1.1),
    "d6": ("Before building, it checks with Commons. It's told the rule changed.", 1.1),
    "d7": ("So Ana makes a new decision, and the warning clears.", 1.1),
}

# How it works: the question, then the proof, the sample's events growing the real graph.
GROW = {
    "h1": ("How does Commons know?", 1.0),
    "p1": ("It's not just a demo. Here are the sample's 56 events, replayed.", 1.1),
    "p2": ("Each event adds its facts, decisions, and links to one graph.", 1.1),
    "p3": ("It's one Relate file. You can open the same file yourself.", 1.0),
}
# Then the links that answer "why".
CHAIN = {
    "h3": ("Each decision links to what it replaced, and the facts behind it.", 1.1),
    "h4": ("So asking why just follows those links: one query on Relate.", 1.0),
}

# How to try it: the real site, step by step.
GUIDE = {
    "k1": ("Here's how to try it yourself, in about a minute.", 1.05),
    "k2": ("Click Try the sample, or start a project of your own.", 1.1),
    "k3": ("Copy it into a real project to invite teammates.", 1.1),
    "k4": ("In Settings, every provider has its own default model.", 1.1),
    "k6": ("Ollama runs on your computer, with no key.", 1.05, "Oh-lahma runs on your computer, with no key."),
    "k7": ("Save, then click Test connection.", 1.05),
}
TERMINALS = {
    "t1": ("Terminal agents need one line.", 1.05),
    "t2": ("Claude Code, Codex, and Kiro are tested, and more work too.", 1.05,
           "Claude Code, Codex, and Keero are tested, and more work too."),
}

END = {
    "z1": ("Every agent, every tool, one memory your team can trust.", 1.0),
}

SCRIPTS = {"story": STORY, "product": PRODUCT, "demo": DEMO, "grow": GROW, "chain": CHAIN,
           "guide": GUIDE, "terminals": TERMINALS, "end": END}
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
