# ffinspect

Single-binary Rust CLI that drives the system `ffmpeg`/`ffprobe` and writes one
self-contained HTML report (inline CSS/JS, data embedded as
`<script id="ffinspect-data" type="application/json">`) covering:

- **Codecs & GOP** – stream specs, I/P/B counts, keyframe interval stats
- **Motion timeline** – canvas plot with p50/p90/max, bitrate overlay, scene-cut markers, I-frame ticks, hover readout
- **Scene cuts** – proportional segment strip + sortable table, optional JPEG thumbnails

```sh
cargo build --release
ffinspect clip.mp4                              # -> clip.ffinspect.html
ffinspect clip.mkv -s 00:01:00 -d 30 --thumbs --open
ffinspect https://host/live.m3u8 -d 60 --json telemetry.json
ffinspect -V
```

Run `ffinspect --help` for all options. Exit codes: `0` success, `1` runtime /
subprocess / parse / I/O error, `2` invalid arguments or inaccessible input.
Override the binaries with `FFINSPECT_FFMPEG` / `FFINSPECT_FFPROBE`.

## How it works

| Phase | Command | Notes |
|---|---|---|
| probe | `ffprobe -show_format -show_streams` | file + stream table |
| packets | `ffprobe -show_entries packet=pts_time,size` | demux only; per-frame bitrate; runs concurrently with the decode pass |
| analysis | one `ffmpeg … -f null -` pass | `select` (scene score) → `trim` → `showinfo` → motion filter → `metadata=print`, parsed from stderr |
| thumbs | `ffmpeg -ss T -frames:v 1 -c:v mjpeg` per scene | parallel over `--jobs` workers |

Windows (`-s`/`-d`) seek with 5 s of pre-roll and are cut exactly with `trim`
on `-copyts` timestamps, so MPEG-TS seeking that lands late does not shift the
window. All times in the report are relative to the container `start_time`.

Scene score is `select`'s `scene` value (`lavfi.scene_score`, 0..1) on
full-resolution frames, so the usual 0.3–0.4 thresholds apply. `scdet`'s score
is ~2.5× lower for the same cuts; on Big Buck Bunny's first 2 min, `select`
puts 17 of 18 cuts above 0.35, and `scdet` puts none above it. Each scene's mean/peak motion excludes its cut frame,
whose difference spike belongs to the transition.

### Motion modes

| Mode | Filter chain | Unit |
|---|---|---|
| `fast` | `scdet` MAFD | % mean absolute frame difference |
| `blockstats` | gray → area-downscale to ~16×16 px block means → `signalstats` YDIF | mean \|Δ\| of block means, 8-bit levels (noise-robust) |
| `mestimate` | 320 px gray → `mestimate` (EPZS, 16×16, range 7) → vectors drawn by `codecview` on a blanked plane → `signalstats` YAVG | approx. mean vector length, source px/frame |

ffmpeg's CLI cannot print `mestimate`'s motion vectors (`ffprobe`/`showinfo`
only report that the side data exists). So the vectors are rendered, and the
"ink" per vector is mapped back to a length with a calibration table measured on
uniformly scrolled `testsrc` (`ME_CALIBRATION` in `src/analysis.rs`). It reads
0 on a static picture and is monotonic in motion. Treat it as an index rather
than an exact measurement, especially above ~6 px/frame at 320 px analysis width.
