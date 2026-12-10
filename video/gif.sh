#!/bin/sh
# Builds the README's animation, assets/why.gif, and its video twin,
# assets/why.mp4, from the Manim scene in video/why_scene.py.
#
#   sh video/gif.sh
#
# Needs ffmpeg, uv, the Cairo and Pango libraries that Manim uses, and
# `npm ci` (the fonts come from @fontsource-variable/inter and
# @fontsource-variable/newsreader). uv runs Manim Community Edition in a
# throwaway environment, so nothing is installed for good.
#
# The scene renders at twice the GIF's size, 2400x1350 at 24 fps, to a
# lossless QuickTime file with a transparent background, which ffmpeg lays
# on the paper color. The GIF is 1200x675 at 24 fps with one palette made
# from the frames' changes, and loops forever. The MP4 is 1920x1080.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
ASSETS="$HERE/../assets"
GIF="$ASSETS/why.gif"
MP4="$ASSETS/why.mp4"
FPS=24
RENDER_SIZE=2400,1350
GIF_WIDTH=1200
MP4_WIDTH=1920
PAPER=0xfaf9f6 # the scene's background, PAPER in why_scene.py

MANIM_VERSION=0.22.1
FONTTOOLS_VERSION=4.69.1
BROTLI_VERSION=1.2.1

export PYTHONDONTWRITEBYTECODE=1
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

run() {
  uv run --quiet --no-project --python 3.12 \
    --with "manim==$MANIM_VERSION" \
    --with "fonttools==$FONTTOOLS_VERSION" \
    --with "brotli==$BROTLI_VERSION" "$@"
}

run python "$HERE/gif_fonts.py" "$WORK/fonts"
(cd "$WORK" && COMMONS_FONTS="$WORK/fonts" run manim render --format mov --transparent \
  --fps "$FPS" -r "$RENDER_SIZE" --media_dir "$WORK/media" \
  --disable_caching --progress_bar none "$HERE/why_scene.py" Why)

MOV=$(find "$WORK/media" -name 'Why.mov')
mkdir -p "$ASSETS"
# The rendered frames laid on paper, before scaling.
ON_PAPER="color=c=$PAPER:s=${RENDER_SIZE%,*}x${RENDER_SIZE#*,}:r=$FPS[bg];[bg][0:v]overlay=shortest=1"

ffmpeg -v error -y -i "$MOV" -filter_complex "
  $ON_PAPER,scale=$GIF_WIDTH:-1:flags=lanczos,split[a][b];
  [a]palettegen=stats_mode=diff[p];
  [b][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle" \
  -loop 0 "$GIF"

ffmpeg -v error -y -i "$MOV" \
  -filter_complex "$ON_PAPER,scale=$MP4_WIDTH:-2:flags=lanczos,format=yuv420p" \
  -c:v libx264 -preset slow -crf 20 -movflags +faststart "$MP4"

ls -l "$GIF" "$MP4"
