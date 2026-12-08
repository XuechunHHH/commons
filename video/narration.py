"""The narration of the Commons video, one sentence per line, in order (plan: video/presentation.md).

Each entry is (caption, speed) or (caption, speed, spoken). `spoken` is what the voice reads when
the caption's spelling would be misread. Every sentence is short, at most about 12 words.

    uv run --no-project --with kokoro-onnx --with soundfile python video/narration.py

writes video/audio/<part>/<key>.wav for every part with Kokoro (Apache-2.0), run locally. The model
files go to ~/.cache/querymem-tts on the first run.
"""

from __future__ import annotations

# Part 1 is quick, about 1.15x.
PART1 = {
    "a1": ("You don't work with one AI agent anymore.", 1.15),
    "a2": ("Claude Code on Monday. Codex on Tuesday. Two Kiros on Wednesday.", 1.1,
           "Claude Code, on Monday. Codex, on Tuesday. Two Keeros, on Wednesday."),
    "a3": ("Each one starts from zero.", 1.15),
    "a4": ("The reasons live in issues, docs, and chats.", 1.15),
    "a5": ("So everyone asks again.", 1.15),
    "a6": ("Why did we do this?", 1.0),
}

PART2 = {
    "b1": ("Meet Commons.", 1.0),
    "b2": ("Open a URL. Every agent on your team shares one memory.", 1.1),
    "b3": ("It reads your GitHub and Notion too.", 1.05),
    "b4": ("No account. No server reads your data.", 1.1),
    "b5": ("It runs on Relate, in your browser.", 1.05, "It runs on re-late, in your browser."),
}

# Part 3 is slower and clear.
PART3 = {
    "c1": ("Each decision, fact, or task becomes one small signed event.", 1.05),
    "c2": ("Its ID is a hash of its content.", 1.0),
    "c3": ("The sample project's 129 events build one Relate graph.", 1.0,
           "The sample project's 129 events build one re-late graph."),
    "c4": ("Decisions, facts, tasks, issues, and pages, all linked.", 1.0),
    "c5": ("Two teammates import the same issue.", 1.0),
    "c6": ("It lands on one node, so every agent sees it.", 1.0),
    "c7": ("Now ask: why did we switch to Stripe invoices?", 1.0),
    "c8": ("It's one traversal.", 0.9),
    "c9": ("Back through two older decisions, to issue #9 and four facts.", 0.95,
           "Back through two older decisions, to issue number nine, and four facts."),
    "c10": ("Work offline. A memory is a set of events.", 1.0),
    "c11": ("Merging is just union. Any order, same graph.", 1.0),
    "c12": ("The relay only sees ciphertext.", 1.0),
}

END = {
    "e1": ("Commons, on Relate. One memory for every agent on your team.", 1.0,
           "Commons, on re-late. One memory for every agent on your team."),
}

# Part 4, drafted for the live recording of the site (video/presentation.md). Not voiced yet:
# issue #N is the issue the recorded proposal closes, filled in from the sample when it is recorded.
PART4_DRAFT = {
    "d1": ("This is the real site, on the sample project.", 1.05),
    "d2": ("Agents, GitHub, and Notion, together on one board.", 1.05),
    "d3": ("Open an issue. See the decision it led to, and why.", 1.05),
    "d4": ("An agent finished the task, so Commons proposes closing issue #N.", 1.05),
    "d5": ("Nothing is sent on its own. A person approves each update.", 1.05),
    "d6": ("Approve it, and the issue closes on GitHub.", 1.05),
}

SCRIPTS = {"part1": PART1, "part2": PART2, "part3": PART3, "end": END}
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
