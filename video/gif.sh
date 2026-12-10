#!/bin/sh
# Builds the README's animations from their Manim scenes:
#   assets/intro.gif  from video/intro_scene.py (Intro), the hero: what Commons is
#   assets/why.gif    from video/why_scene.py (Why), the "why" graph example
#
#   sh video/gif.sh            # both
#   sh video/gif.sh intro      # one: intro or why
#
# Needs ffmpeg, uv, the Cairo and Pango libraries that Manim uses, and
# `npm ci` (the fonts come from @fontsource-variable/inter and
# @fontsource-variable/newsreader). uv runs Manim Community Edition in a
# throwaway environment, so nothing is installed for good.
#
# Each scene renders at twice the GIF's size, 2400x1350 at 24 fps, to a
# lossless QuickTime file with a transparent background, which ffmpeg lays
# on the paper color. The GIF is 1200x675 at 24 fps with one palette made
# from the frames' changes, and loops forever.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
ASSETS="$HERE/../assets"
FPS=24
RENDER_SIZE=2400,1350
GIF_WIDTH=1200
PAPER=0xfaf9f6 # the scenes' background, PAPER in why_scene.py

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

# build NAME SCENE_FILE SCENE_CLASS: renders the scene and writes assets/NAME.gif.
build() {
  (cd "$WORK" && COMMONS_FONTS="$WORK/fonts" run manim render --format mov --transparent \
    --fps "$FPS" -r "$RENDER_SIZE" --media_dir "$WORK/media" \
    --disable_caching --progress_bar none "$HERE/$2" "$3")
  mov=$(find "$WORK/media" -name "$3.mov")
  mkdir -p "$ASSETS"
  ffmpeg -v error -y -i "$mov" -filter_complex "
    color=c=$PAPER:s=${RENDER_SIZE%,*}x${RENDER_SIZE#*,}:r=$FPS[bg];[bg][0:v]overlay=shortest=1,
    scale=$GIF_WIDTH:-1:flags=lanczos,split[a][b];
    [a]palettegen=stats_mode=diff[p];
    [b][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle" \
    -loop 0 "$ASSETS/$1.gif"
  ls -l "$ASSETS/$1.gif"
}

run python "$HERE/gif_fonts.py" "$WORK/fonts"
case "${1:-all}" in
  intro) build intro intro_scene.py Intro ;;
  why) build why why_scene.py Why ;;
  all)
    build intro intro_scene.py Intro
    build why why_scene.py Why
    ;;
  *)
    echo "usage: sh video/gif.sh [intro|why]" >&2
    exit 2
    ;;
esac
