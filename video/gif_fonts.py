"""Makes static TTF instances of the site's fonts for the Manim scene.

    python video/gif_fonts.py OUT_DIR

Pango, which Manim uses for text, needs TTF files, and the repo has the
fonts only as variable WOFF2 files from npm (@fontsource-variable/inter and
@fontsource-variable/newsreader, both OFL-1.1). This writes one static
instance per weight, each under its own family name, so the scene can ask
for a weight by name. The files stay in OUT_DIR, which gif.sh deletes.
"""

import sys
from pathlib import Path

from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

ROOT = Path(__file__).resolve().parent.parent
FILES = ROOT / "node_modules" / "@fontsource-variable"

# (source file, axis values, family name the scene asks for)
INSTANCES = [
    ("inter/files/inter-latin-wght-normal.woff2", {"wght": 400}, "Commons Sans"),
    ("inter/files/inter-latin-wght-normal.woff2", {"wght": 500}, "Commons Sans Medium"),
    ("inter/files/inter-latin-wght-normal.woff2", {"wght": 600}, "Commons Sans Semibold"),
    (
        "newsreader/files/newsreader-latin-opsz-normal.woff2",
        {"wght": 460, "opsz": 48},
        "Commons Serif",
    ),
    (
        "newsreader/files/newsreader-latin-opsz-italic.woff2",
        {"wght": 420, "opsz": 24},
        "Commons Serif Italic",
    ),
]


def rename(font: TTFont, family: str) -> None:
    """Gives the instance its own family, with the style Regular."""
    names = font["name"]
    for record in list(names.names):
        if record.nameID in (1, 2, 3, 4, 6, 16, 17):
            names.removeNames(nameID=record.nameID)
    postscript = family.replace(" ", "") + "-Regular"
    for name_id, value in ((1, family), (2, "Regular"), (3, postscript), (4, family), (6, postscript)):
        names.setName(value, name_id, 3, 1, 0x409)
        names.setName(value, name_id, 1, 0, 0)


def main() -> None:
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    for source, axes, family in INSTANCES:
        font = instantiateVariableFont(TTFont(FILES / source), axes)
        font.flavor = None
        rename(font, family)
        font["OS/2"].usWeightClass = 400
        font.save(out / (family.replace(" ", "") + ".ttf"))


if __name__ == "__main__":
    main()
