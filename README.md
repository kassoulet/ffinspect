# ffinspect

Single-binary Rust CLI that drives the system `ffmpeg`/`ffprobe` and writes one
self-contained HTML report (inline CSS/JS, data embedded as
`<script id="ffinspect-data" type="application/json">`) covering:

- **Codecs & GOP** – stream specs, I/P/B counts, keyframe interval stats
- **Motion timeline** – canvas plot with p50/p90/max, bitrate overlay, scene-cut markers, I-frame ticks, hover readout
- **Frame size timeline** – per-frame compressed size coloured by I/P/B, linear or log scale
- **Audio waveform** – min/max/RMS envelope of the first audio stream with peak and RMS dBFS
- **Scene cuts** – proportional segment strip + sortable table, optional JPEG thumbnails

All timelines share one time axis and a synchronized hover cursor. Sections
without data (e.g. motion for an audio-only file) are hidden.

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
| audio | `ffmpeg -map 0:a -ac 1 -ar 8000 -f s16le -` | streamed into ≈`--max-points` min/max/RMS buckets; concurrent with video |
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

## JSON extensions

Besides the documented schema, the payload carries two additive fields:

- `frame_sizes`: `[{t_s, bytes, pict_type}]`, one per frame, or the largest
  frame per bucket when there are more frames than `--max-points`
- `audio`: `{stream_index, t0_s, dt_s, min[], max[], rms[]}` normalized to
  full scale, or `null` without an audio stream

## Tests and sample media

```sh
scripts/smoke-test.sh target/release/ffinspect   # synthetic clip, run in CI on Linux/macOS/Windows
git submodule update --init --depth 1            # optional real-world samples (~300 MB)
scripts/sample-reports.sh                        # reports for every sample video into demo/
```

The submodules are the test media of two open-source projects:
[`mediaelement/mediaelement-files`](https://github.com/mediaelement/mediaelement-files)
(MediaElement.js: Big Buck Bunny and other clips as H.264 MP4, VP8 WebM, Theora OGV
and FLV) and [`imageio/test_images`](https://github.com/imageio/test_images)
(imageio: short MP4 and WebM clips). FFmpeg's own
[FATE suite](https://fate-suite.ffmpeg.org/) is the most comprehensive sample set,
but it is distributed over rsync/HTTP, not git, so it isn't included as a submodule.

## Examples site

`.github/workflows/pages.yml` renders a report for every sample in the
submodules on each push to `main` and publishes them, plus the pre-rendered
reports in `examples/`, on GitHub Pages behind an index page (`scripts/build-site.py`). Local file paths are reduced to
`samples/...` before publishing. Enable it once with
**Settings → Pages → Source: GitHub Actions**. To preview locally:

```sh
OUT=reports scripts/sample-reports.sh
scripts/build-site.py site --group "Open sample media" reports --group "More examples" examples
```

`examples/` holds pre-rendered reports of local media that CI cannot
regenerate. Add one by running ffinspect, then passing the report through
`build-site.py` (which strips the local path) and copying the result from
`site/examples/` into `examples/`.

## Browser version

`web/` is a static page that runs the same analysis with
[ffmpeg.wasm](https://ffmpegwasm.netlify.app/): drop one or more videos, preview
each report in the page, then open or download the same self-contained HTML
report. Decoding happens inside the tab — the files are never uploaded, there
is no server component and no logging.

```sh
cd web && npm install && npm run build
cd dist && python3 -m http.server 8000     # http://localhost:8000
```

The page is TypeScript (`web/src/app.ts`, `web/src/analyze.ts`); `npm run build`
type-checks it with `tsc`, then emits `web/dist`. Asset URLs carry a content
hash, so a redeployed page cannot load a cached module from an older build.

`npm test` (after `npx playwright install chromium`) builds, runs the parser and
parity-comparator unit tests, then drives the page in headless Chromium. Besides
previewing, downloading and reopening a report, it analyses the committed
fixture pair in `web/test/fixtures/` and deep-compares the entire reduced
payload with the CLI-generated JSON (`tool` versions, input path and thumbnail
bytes aside; container duration/bitrate allow a 0.1% tolerance). When `CLI_JSON`
is set, the same comparison runs against the CLI output for the queued samples.
The CI `web` job runs the suite on two generated clips, so it does not need the
sample submodules.

Notes for maintenance: it uses the single-threaded `@ffmpeg/core` build (32 MB,
loaded once), so no `SharedArrayBuffer` or COOP/COEP headers are needed and it
can be hosted on GitHub Pages. Tab memory (roughly 1–2 GB) bounds the input, so
long files are best analysed with a start/duration window. ffprobe comes from
the same core and writes with `-o` because its stdout is not exposed. Calling
`-version` on `@ffmpeg/core` 0.12.10 disables per-filter log output for the rest
of the session, so the page labels its FFmpeg 5.1.4 build instead of asking it.
The analysis pass must leave ffmpeg's stats enabled: `-nostats` also suppresses
the lines ffmpeg.wasm turns into `progress` events, leaving the queue row and
progress bar frozen. The core is prefetched with a streaming reader so the
status line can show `x / y MB (n%)`; it reaches the worker as blob URLs, with
direct URLs as the fallback when streaming is unavailable. The queue row names
the current phase (metadata, packet scan, decoding video, thumbnails, audio).
