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
    "s2": ("Imagine Ana, Bob, and Chen building an invoicing app, each with an AI agent.", 1.2),
    "s3": ("Their finance team asks, on GitHub, for invoices as PDFs.", 1.15),
    "s3b": ("So Ana's agent chose Stripe invoices.", 1.15),
    "s4": ("Then the finance team added a rule: every PDF must show the VAT number.", 1.2),
    "s5": ("Bob's agent never heard. It starts building the old way.", 1.15),
    "s6": ("Agents remember. But is what they remember still true?", 1.1),
}

# Part 2, the product, bridged from the story.
PRODUCT = {
    "r1": ("That's the problem Commons fixes.", 1.1),
    "r2": ("It's one shared memory for your team's agents, and it checks itself.", 1.2),
}

# Part 3, the demo, on the live site. Each shot gets a lead-in before it, and a label on screen.
DEMO = {
    "d1": ("So what does Ana see the next morning?", 1.15),
    "d2": ("Commons has already found the problem. One decision needs a check.", 1.2),
    "d3": ("She opens it to see what changed.", 1.15),
    "d4": ("Her decision used the old request. The source now asks for the VAT number.", 1.2),
    "d5": ("Now Bob's agent is about to start work.", 1.15),
    "d6": ("Before building, it checks with Commons. It's told the rule changed.", 1.2),
    "d7": ("So Ana makes a new decision, and the warning clears.", 1.15),
}

# How it works: the question, tied to the demo, then the sample's events growing the real graph.
GROW = {
    "h1": ("But how did Commons know the decision was outdated?", 1.15),
    "p1": ("Watch the sample's 56 events replay. Each is one signed write.", 1.2),
    "p2": ("Each adds nodes, like decisions and facts, and relationships between them.", 1.2),
    "p3": ("It's one Relate file. You can open the same file yourself.", 1.15),
}
# Then the links that answer "why".
CHAIN = {
    "h3": ("Each decision links to what it replaced, and the facts behind it.", 1.2),
    "h4": ("So asking why just follows those links: one query on Relate.", 1.15),
}

# Then check: the one query over every current decision, and its four flags.
CHECK = {
    "c1": ("And check is one graph query over every current decision.", 1.2),
    "c2": ("It flags four things: changed, contradicted, no evidence, or agent-only.", 1.2),
}

# How to try it: the real site, step by step.
GUIDE = {
    "k1": ("You can try all of this yourself, in about a minute.", 1.15),
    "k2": ("Click Try the sample, or start a project of your own.", 1.2),
    "k4": ("OpenAI, Anthropic, and DeepSeek just need your API key.", 1.2),
    "k6": ("Ollama runs on your computer, with no key.", 1.15, "Oh-lahma runs on your computer, with no key."),
    "k7": ("Save, then click Test connection.", 1.15),
}
# The agents and the tools: one line for terminal agents, then the sources Commons reads.
TERMINALS = {
    "t1": ("Agents in your terminal need just one line.", 1.15),
    "t3": ("Commons watches GitHub, Notion, and markdown folders.", 1.2),
    "t4": ("Facts from any other tool keep their link.", 1.2),
}

# The proof before the end card: every surface runs the same core, and the tests check it.
PROOF = {
    "m1": ("It isn't a mock-up.", 1.15),
    "m2": ("The web app, the command line, and every agent share one core on Relate.", 1.2),
    "m3": ("And over 1,500 tests check it.", 1.15, "And over fifteen hundred tests check it."),
}

END = {
    "z1": ("Every agent, every tool, one memory your team can trust.", 1.1),
}

SCRIPTS = {"story": STORY, "product": PRODUCT, "demo": DEMO, "grow": GROW, "chain": CHAIN,
           "check": CHECK, "guide": GUIDE, "terminals": TERMINALS, "proof": PROOF, "end": END}
VOICE = "am_michael"
# Kokoro pads each clip with up to 0.4 s of quiet. Each clip keeps this much before its first sound
# and after its last, so the cut's pauses come from the scenes' gaps, not from the clips.
KEEP_LEAD, KEEP_TAIL = 0.03, 0.08
# Lines whose first sound starts soft, below the quiet level, keep more of their start.
LEADS = {("proof", "m3"): 0.12}
QUIET = 10 ** (-40 / 20)  # -40 dB, the level the cut's silence check treats as quiet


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

    import numpy as np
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
            loud = np.flatnonzero(np.abs(samples) > QUIET)
            lead = LEADS.get((script, key), KEEP_LEAD)
            samples = samples[max(0, loud[0] - int(lead * rate)):loud[-1] + int(KEEP_TAIL * rate)]
            sf.write(out / f"{key}.wav", samples, rate)
            part += len(samples) / rate
            print(f"  {script}/{key}: {len(samples) / rate:.2f} s  {len(entry[0].split())} words")
        print(f"{script}: {len(SCRIPTS[script])} clips, {part:.1f} s of speech", flush=True)
        total += part
    print(f"total {total:.1f} s of speech")


if __name__ == "__main__":
    main()
