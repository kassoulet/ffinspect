#!/usr/bin/env python3
"""Build the static examples site from ffinspect reports.

usage: scripts/build-site.py OUT_DIR --group LABEL DIR [--group LABEL DIR ...] [--source-url URL]

Each DIR holds ffinspect HTML reports (the data is read from the embedded
payload). OUT_DIR gets index.html, one section per group, plus
examples/<name>.html. Local paths in the reports are reduced to the sample's
repository-relative path, or to the bare file name.
"""

import argparse
import html
import json
import re
from pathlib import Path


def fmt_duration(s: float) -> str:
    s = max(0.0, s)
    m, sec = divmod(int(round(s)), 60)
    h, m = divmod(m, 60)
    return f"{h}:{m:02d}:{sec:02d}" if h else f"{m}:{sec:02d}"


def fmt_rate(bps: int) -> str:
    if not bps:
        return "–"
    return f"{bps / 1e6:.2f} Mb/s" if bps >= 1e6 else f"{bps / 1e3:.0f} kb/s"


def relative_sample_path(path: str) -> str:
    """'/abs/.../samples/x/y.mp4' -> 'samples/x/y.mp4' (no local paths on the web)."""
    m = re.search(r"(samples/.+)$", path.replace("\\", "/"))
    return m.group(1) if m else Path(path).name


def card(name: str, d: dict) -> str:
    video = next((s for s in d["streams"] if s["type"] == "video"), None)
    audio = next((s for s in d["streams"] if s["type"] == "audio"), None)
    # Cover: the most detailed thumbnail (largest JPEG); fades, black frames
    # and credits compress to almost nothing.
    thumbs = [s["thumb_data_uri"] for s in d["scenes"] if s.get("thumb_data_uri")]
    thumb = max(thumbs, key=len) if thumbs else None
    g = d["gop"]
    frames = g["i_frames"] + g["p_frames"] + g["b_frames"]
    codecs = " + ".join(
        x for x in [
            video and f'{video["codec"]} {video["width"]}×{video["height"]}'
            + (f' @ {video["fps"]:g} fps' if video["fps"] else ""),
            audio and audio["codec"],
        ] if x
    )
    facts = [
        ("container", d["file"]["container"].split(",")[0]),
        ("duration", fmt_duration(d["file"]["duration_s"])),
        ("bitrate", fmt_rate(d["file"]["bitrate_bps"])),
        ("frames", f"{frames:,}" if frames else "–"),
        ("scenes", str(len(d["scenes"])) if d["scenes"] else "–"),
        ("avg GOP", f'{g["avg_gop_frames"]:.4g}' if frames else "–"),
    ]
    m = d["motion"]
    notes = []
    if m["series"] and m["mode"] != "fast":
        notes.append(f'{m["mode"]} motion')
    if d["scenes"]:
        a, b = d["scenes"][0]["start_s"], d["scenes"][-1]["end_s"]
        if a > 0.5 or (d["file"]["duration_s"] and b < d["file"]["duration_s"] - 1):
            notes.append(f"window {fmt_duration(a)}–{fmt_duration(b)}")
    note = f'<p class="note">{html.escape(" · ".join(notes))}</p>' if notes else ""
    img = (
        f'<img src="{thumb}" alt="" loading="lazy">'
        if thumb
        else '<div class="noimg">no video</div>'
    )
    dl = "".join(f"<div><dt>{k}</dt><dd>{html.escape(v)}</dd></div>" for k, v in facts)
    return f"""<a class="card" href="examples/{html.escape(name)}.html">
  {img}
  <div class="body">
    <h3>{html.escape(d["file"]["name"])}</h3>
    <p class="codecs">{html.escape(codecs)}</p>{note}
    <dl>{dl}</dl>
  </div>
</a>"""


PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ffinspect examples</title>
<meta name="description" content="Example ffinspect reports: codecs, GOP, motion, frame sizes, audio and scene cuts of sample media.">
<style>
:root{{--bg:#f5f6f8;--panel:#fff;--panel2:#eef0f4;--border:#dcdfe6;--fg:#1a1e26;--muted:#5c6575;--accent:#1d6ce0;color-scheme:light}}
@media (prefers-color-scheme: dark){{:root{{--bg:#0e1015;--panel:#161920;--panel2:#1d212a;--border:#2a2f3b;--fg:#e7e9ef;--muted:#949cad;--accent:#5b9dff;color-scheme:dark}}}}
*{{box-sizing:border-box}}
body{{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}}
main{{max-width:1180px;margin:0 auto;padding:40px 16px 56px}}
header h1{{font-size:28px;margin:0 0 6px}} header h1 span{{color:var(--accent)}}
header p{{margin:0 0 6px;color:var(--muted);max-width:760px}}
header a{{color:var(--accent)}}
code{{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;background:var(--panel2);padding:1px 5px;border-radius:5px}}
.grid{{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:16px;margin-top:14px}}
.card{{display:flex;flex-direction:column;background:var(--panel);border:1px solid var(--border);border-radius:12px;overflow:hidden;color:inherit;text-decoration:none;transition:transform .12s,border-color .12s}}
.card:hover{{transform:translateY(-2px);border-color:var(--accent)}}
.card img,.noimg{{width:100%;aspect-ratio:16/9;object-fit:cover;display:block;background:var(--panel2)}}
.noimg{{display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:13px}}
.body{{padding:12px 14px 14px}}
h3{{margin:0;font-size:15px;overflow-wrap:anywhere}}
.codecs{{margin:2px 0 10px;color:var(--muted);font-size:13px}}
.note{{margin:-6px 0 10px;color:var(--accent);font-size:12.5px}}
h2{{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:36px 0 0}}
dl{{display:grid;grid-template-columns:repeat(3,1fr);gap:6px 10px;margin:0}}
dt{{font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}}
dd{{margin:0 0 4px;font-size:13px;font-weight:600;font-variant-numeric:tabular-nums}}
footer{{margin-top:36px;color:var(--muted);font-size:13px}}
footer a{{color:var(--accent)}}
</style>
</head>
<body>
<main>
<header>
  <h1><span>ffinspect</span> examples</h1>
  <p>Self-contained reports generated by <code>ffinspect --thumbs</code> from sample media:
  stream specs, GOP structure, motion timeline, frame sizes, audio waveform and scene cuts.
  Each report is a single HTML file with its data embedded.</p>
  {tool}
  {source}
</header>
{sections}
<footer>Open samples: <a href="https://github.com/mediaelement/mediaelement-files">mediaelement/mediaelement-files</a>
and <a href="https://github.com/imageio/test_images">imageio/test_images</a>; see each project for media licenses.
Generated with ffinspect {version}, ffmpeg {ffmpeg}.</footer>
</main>
</body>
</html>
"""


PAYLOAD = re.compile(
    r'(<script id="ffinspect-data" type="application/json">)(.*?)(</script>)', re.S
)


def load_report(page: Path) -> tuple[dict, str]:
    """Return (data, html) with file.path redacted in both."""
    text = page.read_text(encoding="utf-8")
    m = PAYLOAD.search(text)
    if not m:
        raise SystemExit(f"{page}: no ffinspect payload")
    d = json.loads(m.group(2))
    d["file"]["path"] = relative_sample_path(d["file"]["path"])
    # Same escaping as ffinspect: keep the payload inert inside <script>.
    payload = (
        json.dumps(d, ensure_ascii=False, separators=(",", ":"))
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
    )
    text = text[: m.start(2)] + payload + text[m.end(2) :]
    return d, text


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("out", type=Path)
    ap.add_argument("--group", nargs=2, action="append", metavar=("LABEL", "DIR"), required=True)
    ap.add_argument("--source-url", default="")
    ap.add_argument("--tool-url", default="", help="link to the in-browser version")
    a = ap.parse_args()

    ex = a.out / "examples"
    ex.mkdir(parents=True, exist_ok=True)
    sections, tool, total, seen = [], {}, 0, set()
    for label, directory in a.group:
        cards = []
        for page in sorted(Path(directory).glob("*.html")):
            if page.stem in seen:
                raise SystemExit(f"duplicate report name: {page.stem}")
            seen.add(page.stem)
            d, text = load_report(page)
            tool = d["tool"]
            (ex / page.name).write_text(text, encoding="utf-8")
            cards.append((d["file"]["name"].lower() + page.stem, card(page.stem, d)))
        if cards:
            total += len(cards)
            sections.append(
                f'<h2>{html.escape(label)}</h2>\n<div class="grid">\n'
                + "\n".join(c for _, c in sorted(cards))
                + "\n</div>"
            )
    if not total:
        raise SystemExit("no reports found")

    source = (
        f'<p><a href="{html.escape(a.source_url)}">Source code and usage</a></p>'
        if a.source_url
        else ""
    )
    tool_link = (
        f'<p><strong><a href="{html.escape(a.tool_url)}">Try it in your browser</a></strong>'
        " — drop a video and get a report; the file never leaves your device.</p>"
        if a.tool_url
        else ""
    )
    (a.out / "index.html").write_text(
        PAGE.format(
            sections="\n".join(sections),
            source=source,
            tool=tool_link,
            version=html.escape(tool.get("version", "")),
            ffmpeg=html.escape(tool.get("ffmpeg_version", "")),
        ),
        encoding="utf-8",
    )
    print(f"wrote {a.out / 'index.html'} with {total} examples")


if __name__ == "__main__":
    main()
