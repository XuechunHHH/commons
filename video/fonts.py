"""Makes the Newsreader font files Manim needs, from the copy the web app bundles.

The web app ships Newsreader (OFL-1.1) as WOFF2 through @fontsource-variable/newsreader. Pango
reads TTF, so this writes static TTF instances to ~/.cache/commons-video/fonts. Nothing is committed.

    uv run --no-project --with fonttools --with brotli python video/fonts.py
"""

from __future__ import annotations

from pathlib import Path

HERE = Path(__file__).parent
SRC = HERE.parent / "node_modules" / "@fontsource-variable" / "newsreader" / "files" / "newsreader-latin-opsz-normal.woff2"
OUT = Path.home() / ".cache" / "commons-video" / "fonts"
# Each static instance: (file name, weight). Pango picks the family "Newsreader" by weight.
INSTANCES = (("Newsreader-Regular.ttf", 400), ("Newsreader-Medium.ttf", 500))


def main() -> None:
    from fontTools.ttLib import TTFont
    from fontTools.varLib import instancer

    OUT.mkdir(parents=True, exist_ok=True)
    for name, weight in INSTANCES:
        font = TTFont(SRC)
        axes = {a.axisTag: a for a in font["fvar"].axes}
        limits = {"wght": weight}
        if "opsz" in axes:
            limits["opsz"] = min(max(36, axes["opsz"].minValue), axes["opsz"].maxValue)
        static = instancer.instantiateVariableFont(font, limits)
        static.flavor = None
        style = "Regular" if weight == 400 else "Medium"
        names = static["name"]
        for rec in list(names.names):
            if rec.nameID in (16, 17, 25):
                names.removeNames(nameID=rec.nameID)
        for name_id, value in ((1, "Newsreader"), (2, style), (4, f"Newsreader {style}"), (6, f"Newsreader-{style}")):
            names.setName(value, name_id, 3, 1, 0x409)
            names.setName(value, name_id, 1, 0, 0)
        static["OS/2"].usWeightClass = weight
        static.save(OUT / name)
        print(f"wrote {OUT / name}")


if __name__ == "__main__":
    main()
