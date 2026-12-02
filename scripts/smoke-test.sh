#!/usr/bin/env bash
# End-to-end smoke test: synthesize a clip with known scene cuts, run ffinspect
# on it and check the report, JSON payload and exit codes.
#
# usage: scripts/smoke-test.sh [path/to/ffinspect]   (needs ffmpeg, ffprobe, python3)
set -euo pipefail

BIN=${1:-target/release/ffinspect}
[ -x "$BIN" ] || [ -x "$BIN.exe" ] || { echo "binary not found: $BIN" >&2; exit 1; }
BIN="$(cd "$(dirname "$BIN")" && pwd)/$(basename "$BIN")"   # absolute; we cd later
PY=$(command -v python3 || command -v python)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok   $*"; }

"$BIN" -V

# 3 x 2 s segments at 25 fps -> hard cuts at 2.0 s and 4.0 s, plus a tone.
# mpeg4 is used because it is built into every ffmpeg distribution.
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i "testsrc2=s=320x240:r=25:d=2" \
  -f lavfi -i "mandelbrot=s=320x240:r=25" \
  -f lavfi -i "smptebars=s=320x240:r=25:d=2" \
  -f lavfi -i "sine=f=440:d=6" \
  -filter_complex "[1:v]trim=duration=2,setpts=PTS-STARTPTS,format=yuv420p[m];\
[0:v]format=yuv420p[a];[2:v]format=yuv420p[c];[a][m][c]concat=n=3:v=1:a=0[v]" \
  -map "[v]" -map 3:a -r 25 -c:v mpeg4 -q:v 4 -bf 2 -g 25 -c:a aac -shortest "$WORK/clip.mp4"

check_json() { # file, mode
  "$PY" - "$1" "$2" <<'EOF'
import json, sys
d = json.load(open(sys.argv[1]))
mode = sys.argv[2]
assert d["tool"]["name"] == "ffinspect", d["tool"]
assert d["tool"]["ffmpeg_version"], "ffmpeg version missing"
assert {s["type"] for s in d["streams"]} == {"video", "audio"}, d["streams"]
g = d["gop"]
assert g["i_frames"] > 0 and g["p_frames"] > 0, g
assert g["i_frames"] + g["p_frames"] + g["b_frames"] == 150, g
m = d["motion"]
assert m["mode"] == mode, m["mode"]
assert len(m["series"]) == 150, len(m["series"])
assert 0 <= m["p50"] <= m["p90"] <= m["max"], m
cuts = [s["start_s"] for s in d["scenes"][1:]]
assert len(cuts) == 2 and abs(cuts[0] - 2.0) < 0.05 and abs(cuts[1] - 4.0) < 0.05, cuts
assert abs(d["scenes"][-1]["end_s"] - 6.0) < 0.05, d["scenes"][-1]
fs = d["frame_sizes"]
assert len(fs) == 150 and all(f["bytes"] > 0 for f in fs), len(fs)
i_avg = sum(f["bytes"] for f in fs if f["pict_type"] == "I") / max(1, sum(f["pict_type"] == "I" for f in fs))
b_avg = sum(f["bytes"] for f in fs if f["pict_type"] == "B") / max(1, sum(f["pict_type"] == "B" for f in fs))
assert i_avg > b_avg, (i_avg, b_avg)
a = d["audio"]
assert a and a["dt_s"] > 0 and len(a["min"]) == len(a["max"]) == len(a["rms"]) > 100, a and len(a["min"])
assert 0.05 < max(a["max"]) <= 1.0 and min(a["min"]) < -0.05, (max(a["max"]), min(a["min"]))
assert abs(a["t0_s"] + a["dt_s"] * len(a["max"]) - 6.0) < 0.1
EOF
}

for mode in fast blockstats mestimate; do
  "$BIN" "$WORK/clip.mp4" -q --motion-mode "$mode" --thumbs \
    -o "$WORK/r-$mode.html" --json "$WORK/r-$mode.json" || fail "$mode run exited $?"
  check_json "$WORK/r-$mode.json" "$mode" || fail "$mode JSON checks"
  grep -q 'id="ffinspect-data"' "$WORK/r-$mode.html" || fail "$mode HTML payload missing"
  grep -q 'data:image/jpeg;base64,' "$WORK/r-$mode.html" || fail "$mode thumbnails missing"
  pass "motion mode $mode"
done

# Windowed run: 1.5 s .. 3.5 s contains only the 2.0 s cut.
"$BIN" "$WORK/clip.mp4" -q -s 00:00:01.5 -d 2 --json "$WORK/w.json" -o "$WORK/w.html"
"$PY" -c "
import json, sys
d = json.load(open(sys.argv[1]))
s = d['scenes']
assert len(s) == 2 and abs(s[1]['start_s'] - 2.0) < 0.05, s
assert abs(s[0]['start_s'] - 1.5) < 0.05 and abs(s[-1]['end_s'] - 3.5) < 0.05, s
" "$WORK/w.json" || fail "window checks"
pass "analysis window"

# Default output name is <stem>.ffinspect.html in the working directory.
(cd "$WORK" && "$BIN" clip.mp4 -q) || fail "default output run"
[ -s "$WORK/clip.ffinspect.html" ] || fail "default output file missing"
pass "default output name"

# Audio-only input: waveform but no video analysis.
ffmpeg -hide_banner -loglevel error -y -i "$WORK/clip.mp4" -vn -c:a copy "$WORK/audio.m4a"
"$BIN" "$WORK/audio.m4a" -q --json "$WORK/a.json" -o "$WORK/a.html"
"$PY" -c "
import json, sys
d = json.load(open(sys.argv[1]))
assert d['audio'] and not d['motion']['series'] and not d['frame_sizes'] and not d['scenes'], d.keys()
" "$WORK/a.json" || fail "audio-only checks"
pass "audio-only input"

expect_exit() { # code, args...
  local want=$1; shift
  set +e; "$BIN" "$@" >/dev/null 2>&1; local got=$?; set -e
  [ "$got" = "$want" ] || fail "expected exit $want, got $got for: $*"
  pass "exit $want for: $*"
}
expect_exit 2 "$WORK/does-not-exist.mp4"
expect_exit 2 "$WORK/clip.mp4" --motion-mode bogus
expect_exit 2 "$WORK/clip.mp4" -s 1:99
expect_exit 2
echo "not media" > "$WORK/bad.mp4"
expect_exit 1 "$WORK/bad.mp4" -o "$WORK/bad.html"

echo "smoke test passed"
