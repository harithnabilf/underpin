#!/usr/bin/env bash
# Usage: scripts/video/build.sh [all|mux]   needs ffmpeg, Playwright and Kokoro (see TTS_DIR)
set -euo pipefail
cd "$(dirname "$0")/../.."
export VIDEO_TMP="${VIDEO_TMP:-/tmp/claude-0/s/448880549621/scratchpad/video}"
TTS_DIR="${TTS_DIR:-/tmp/claude-0/s/448880549621/scratchpad/tts}"
mkdir -p "$VIDEO_TMP" submission
if [ "${1:-all}" = all ]; then
  node scripts/video/fill.mjs
  "$TTS_DIR/venv/bin/python" scripts/video/tts.py "$VIDEO_TMP" "$TTS_DIR"
  node scripts/video/record.mjs
fi
node scripts/video/captions.mjs
mapfile -t wavs < <(cat "$VIDEO_TMP/audio.inputs"; echo)
inputs=(); for w in "${wavs[@]}"; do [ -n "$w" ] && inputs+=(-i "$w"); done
len=$(cat "$VIDEO_TMP/length")
ffmpeg -y -v error "${inputs[@]}" -filter_complex_script "$VIDEO_TMP/audio.graph" -map '[a]' -t "$len" "$VIDEO_TMP/voice.wav"
# Two passes so the file lands under 9 MB whatever the length.
kbps=$(awk -v l="$len" 'BEGIN{b=int(8.4*8*1000/l-100); print (b>2500?2500:b)}')
vf="fps=30,scale=1920:980:flags=lanczos:out_color_matrix=bt709:out_range=tv,pad=1920:1080:0:0:color=0x14181C,ass=$VIDEO_TMP/captions.ass,format=yuv420p"
enc=(-f concat -safe 0 -i "$VIDEO_TMP/frames.ffconcat")
x264=(-c:v libx264 -preset slow -tune animation -b:v "${kbps}k" -maxrate "$((kbps*4))k" -bufsize "$((kbps*8))k" -g 150 -colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv -passlogfile "$VIDEO_TMP/x264")
ffmpeg -y -v error "${enc[@]}" -vf "$vf" "${x264[@]}" -pass 1 -an -t "$len" -f null /dev/null
ffmpeg -y -v error "${enc[@]}" -i "$VIDEO_TMP/voice.wav" -map 0:v -map 1:a -vf "$vf" "${x264[@]}" -pass 2 -c:a aac -b:a 96k -t "$len" -movflags +faststart submission/video.mp4
ffprobe -v error -show_entries format=duration,size:stream=codec_name,width,height,pix_fmt,r_frame_rate -of default=nw=1 submission/video.mp4
size=$(stat -c %s submission/video.mp4); [ "$size" -lt 9000000 ] || { echo "video is over 9 MB"; exit 1; }
