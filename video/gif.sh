#!/bin/sh
# Builds assets/why.gif, the README's animation, from the rendered video.
#
#   sh video/gif.sh path/to/commons-video.mp4
#
# It cuts the "why" scene (part 3d): the off-path nodes fade, and the
# traversal lights the decision chain back to issue #9 and its facts.
# It covers the on-screen time with the background color, because the
# README gives the time measured on main. It drops the burned-in captions
# and holds the last frame before the loop restarts.
#
# Needs ffmpeg. The times below match the render of Dec 8, 2026. A new
# render can move the scene, so check START and END against its captions:
# the scene runs from "Now ask: why did we switch to Stripe invoices?"
# to "Work offline."
set -eu

SRC=${1:?usage: sh video/gif.sh path/to/commons-video.mp4}
OUT=$(dirname "$0")/../assets/why.gif

START=55.1 # seconds into the video: the graph has faded in
END=66.5   # seconds: the chain is lit, just before the scene fades out
HOLD=1.5   # seconds to hold the last frame
FPS=12
WIDTH=960
BG=0xfbf9f7 # the video's background color
# The clock line, in 1920x1080 pixels, and when it is safe to cover it
# (after the off-path nodes have faded, in seconds from START).
CLOCK="x=400:y=820:w=1120:h=100"
COVER_FROM=3.3

mkdir -p "$(dirname "$OUT")"
ffmpeg -v error -y -ss "$START" -to "$END" -i "$SRC" -filter_complex "
  [0:v]drawbox=$CLOCK:color=$BG:t=fill:enable='gte(t,$COVER_FROM)',
  crop=1920:960:0:0,fps=$FPS,scale=$WIDTH:-1:flags=lanczos,
  tpad=stop_mode=clone:stop_duration=$HOLD,split[a][b];
  [a]palettegen=max_colors=128:stats_mode=diff[p];
  [b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle" \
  -loop 0 "$OUT"

ls -l "$OUT"
