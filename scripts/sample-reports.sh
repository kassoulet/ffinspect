#!/usr/bin/env bash
# Render a report for every video in the sample-media submodules into $OUT (default demo/).
#
#   git submodule update --init --depth 1
#   scripts/sample-reports.sh [path/to/ffinspect] [extra ffinspect args...]
set -euo pipefail
cd "$(dirname "$0")/.."
BIN=${1:-target/release/ffinspect}; shift || true
[ -d samples/mediaelement-files/.git ] || [ -f samples/mediaelement-files/.git ] ||
  { echo "samples not checked out: git submodule update --init --depth 1" >&2; exit 1; }
OUT=${OUT:-demo}   # output directory
mkdir -p "$OUT"
status=0
while IFS= read -r -d '' f; do
  name=$(basename "${f%.*}")-${f##*.}
  start=$(date +%s)
  if "$BIN" "$f" -q --thumbs -o "$OUT/$name.html" --json "$OUT/$name.json" "$@"; then
    printf 'ok    %-32s %4ss\n' "$name" $(( $(date +%s) - start ))
  else
    printf 'FAIL  %s\n' "$f"; status=1
  fi
done < <(find samples -type f \( -iname '*.mp4' -o -iname '*.webm' -o -iname '*.ogv' -o -iname '*.mkv' \
          -o -iname '*.mov' -o -iname '*.avi' -o -iname '*.flv' -o -iname '*.m4v' -o -iname '*.ts' \) \
          -not -path '*/.git/*' -print0 | sort -z)
exit $status
