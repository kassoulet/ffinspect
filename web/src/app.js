//! ffinspect in the browser: drives ffmpeg.wasm over a File the user drops,
//! reduces the same telemetry as the CLI, and hands the result to the existing
//! report template. Nothing here talks to a server.

import { FFmpeg, FFFSType } from "./vendor/ffmpeg/index.js";
import {
  audioEnvelope,
  buildFrames,
  frameSizes,
  gopStats,
  meGeometry,
  motionSummary,
  motionUnit,
  parseFrames,
  parsePacketsCsv,
  parseProbe,
  parseTime,
  scenes as splitScenes,
  series,
} from "./analyze.js";

const VERSION = "0.1.0";
// @ffmpeg/core 0.12.10 ships FFmpeg 5.1.4. Asking the binary for `-version`
// breaks per-filter logging in that core for the rest of the session, so the
// build is labelled from its pinned version instead.
const FFMPEG_WASM_VERSION = "5.1.4 (ffmpeg.wasm)";
const PREROLL_S = 5;
const AUDIO_RATE = 8000;
const MAX_POINTS = 2000;
const INPUT_DIR = "/input";

const $ = (sel) => document.querySelector(sel);
const text = (v) => (typeof v === "string" ? v : new TextDecoder().decode(v));
const fmtBytes = (b) => {
  if (!b) return "–";
  const u = ["B", "KiB", "MiB", "GiB"];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) {
    b /= 1024;
    i++;
  }
  return `${b.toFixed(i ? 1 : 0)} ${u[i]}`;
};
const fmtSecs = (s) => {
  if (!Number.isFinite(s) || s <= 0) return "–";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};

/* ---------- engine ---------- */

const engine = {
  ffmpeg: null,
  lines: [],
  commands: [],
  phase: null,
  onProgress: null,
};

async function loadEngine(status) {
  if (engine.ffmpeg) return engine.ffmpeg;
  status("loading ffmpeg.wasm core (about 32 MB, once per session)");
  const ffmpeg = new FFmpeg();
  ffmpeg.on("log", ({ message }) => {
    engine.lines.push(message);
    if (engine.lines.length > 400) engine.lines.shift();
  });
  ffmpeg.on("progress", ({ progress }) => {
    if (engine.phase === "analyzing" && Number.isFinite(progress) && engine.onProgress) {
      engine.onProgress(Math.min(1, Math.max(0, progress)));
    }
  });
  await ffmpeg.load({
    coreURL: new URL("./vendor/core/ffmpeg-core.js", location.href).href,
    wasmURL: new URL("./vendor/core/ffmpeg-core.wasm", location.href).href,
  });
  engine.ffmpeg = ffmpeg;
  return ffmpeg;
}

const tail = (lines, n = 8) =>
  lines
    .map((l) => String(l).trim())
    .filter(Boolean)
    .slice(-n)
    .join(" | ") || "no diagnostic output";

/** Collect the log lines of one command; the session keeps only a short tail. */
async function withLogs(run) {
  const lines = [];
  const handler = ({ message }) => {
    lines.push(message);
    engine.lines.push(message);
    if (engine.lines.length > 400) engine.lines.shift();
  };
  engine.ffmpeg.on("log", handler);
  try {
    return { result: await run(), lines };
  } finally {
    engine.ffmpeg.off("log", handler);
  }
}

async function exec(args, label) {
  engine.commands.push(["ffmpeg", ...args]);
  const { result: code, lines } = await withLogs(() => engine.ffmpeg.exec(args));
  if (code !== 0) throw new Error(`ffmpeg ${label} failed (exit ${code}): ${tail(lines)}`);
  return lines;
}

async function ffprobeJson(args, label) {
  const out = `${label}.json`;
  await engine.ffmpeg.deleteFile(out).catch(() => {});
  engine.commands.push(["ffprobe", ...args, "-o", out]);
  // ffmpeg.wasm returns -1 from ffprobe even on success; the output file is
  // the authoritative result.
  await withLogs(() => engine.ffmpeg.ffprobe([...args, "-o", out]));
  try {
    return JSON.parse(text(await engine.ffmpeg.readFile(out)));
  } catch (e) {
    throw new Error(`ffprobe could not read this file: ${tail(engine.lines, 6)}`);
  } finally {
    await engine.ffmpeg.deleteFile(out).catch(() => {});
  }
}

async function ffprobeText(args, out) {
  await engine.ffmpeg.deleteFile(out).catch(() => {});
  engine.commands.push(["ffprobe", ...args, "-o", out]);
  await withLogs(() => engine.ffmpeg.ffprobe([...args, "-o", out]));
  try {
    return text(await engine.ffmpeg.readFile(out));
  } finally {
    await engine.ffmpeg.deleteFile(out).catch(() => {});
  }
}

/* ---------- input ---------- */

async function attachInput(file) {
  const ffmpeg = engine.ffmpeg;
  const ext = (file.name.match(/\.([a-z0-9]{1,5})$/i) || [])[1] || "bin";
  try {
    await ffmpeg.createDir(INPUT_DIR).catch(() => {});
    await ffmpeg.mount(FFFSType.WORKERFS, { files: [file] }, INPUT_DIR);
    return { path: `${INPUT_DIR}/${file.name}`, mounted: true };
  } catch (e) {
    // WORKERFS keeps the file out of wasm memory; fall back to a copy.
    const path = `input.${ext}`;
    await ffmpeg.writeFile(path, new Uint8Array(await file.arrayBuffer()));
    return { path, mounted: false };
  }
}

async function detachInput(input) {
  if (!input) return;
  if (input.mounted) await engine.ffmpeg.unmount(INPUT_DIR).catch(() => {});
  else await engine.ffmpeg.deleteFile(input.path).catch(() => {});
}

/* ---------- report ---------- */

async function analyzeFile(file, opts, ui) {
  const ffmpeg = await loadEngine(ui.status);
  engine.onProgress = (p) => ui.progress(p);
  const input = await attachInput(file);
  try {
    ui.status("reading container and stream metadata");
    const probeRaw = await ffprobeJson(
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", input.path],
      "probe",
    );
    const probe = parseProbe(probeRaw);
    // Some WebM/MKV files carry no duration in their header; the CLI reports 0
    // as well and simply analyses until EOF, so do the same.
    const video = probe.streams.find((s) => s.type === "video" && !s.attached_pic);
    const audio = probe.streams.find((s) => s.type === "audio");
    if (!video && !audio) throw new Error("no audio or video stream found in this file");

    let frames = [];
    let gop = gopStats([]);
    let motion = { mode: opts.mode, unit: motionUnit(opts.mode), p50: 0, p90: 0, max: 0, series: [] };
    let sceneList = [];
    let sizes = [];
    let audioWave = null;

    if (video) {
      const meSize = meGeometry(video.width, video.height);
      const readIv = (() => {
        if (opts.start == null && opts.duration == null) return null;
        const s =
          opts.start != null
            ? Math.max(opts.start + probe.startTime - 1, probe.startTime).toFixed(6)
            : "";
        const d = opts.duration != null ? `+${(opts.duration + 2).toFixed(6)}` : "";
        return `${s}%${d}`;
      })();

      ui.status("scanning packet sizes");
      let packets = [];
      try {
        const csv = await ffprobeText(
          [
            "-v", "error", "-select_streams", String(video.index),
            "-show_entries", "packet=pts_time,dts_time,size",
            "-of", "csv=p=0",
            ...(readIv ? ["-read_intervals", readIv] : []),
            input.path,
          ],
          "packets.csv",
        );
        packets = parsePacketsCsv(csv);
      } catch (e) {
        engine.lines.push(`packet scan skipped: ${e.message}`);
      }

      const seek = opts.start != null ? Math.max(0, opts.start - PREROLL_S) : null;
      const absStart = opts.start != null ? probe.startTime + opts.start : null;
      const absEnd =
        opts.duration != null ? probe.startTime + (opts.start ?? 0) + opts.duration : null;
      const trim =
        absStart != null || absEnd != null
          ? `trim=${[absStart != null ? `start=${absStart.toFixed(6)}` : null, absEnd != null ? `end=${absEnd.toFixed(6)}` : null]
              .filter(Boolean)
              .join(":")},`
          : "";
      const head = `select='gte(scene,0)',${trim}showinfo=checksum=0`;
      const chain =
        opts.mode === "blockstats"
          ? `${head},format=gray,scale=w='max(2,trunc(iw/32)*2)':h='max(2,trunc(ih/32)*2)':flags=area,signalstats,metadata=mode=print`
          : opts.mode === "mestimate"
            ? `${head},scale=${meSize[0]}:${meSize[1]}:flags=bilinear,format=gray,mestimate=method=epzs:mb_size=16:search_param=7,lutyuv=y=0,codecview=mv_type=fp,signalstats,metadata=mode=print`
            : `${head},scdet=threshold=100,metadata=mode=print`;

      engine.phase = "analyzing";
      ui.progress(0);
      ui.status(
        `analyzing stream #${video.index} (${video.codec} ${video.width}×${video.height}, ${opts.mode} motion)`,
      );
      const args = [
        "-hide_banner", "-nostdin", "-nostats", "-loglevel", "info", "-copyts",
        ...(seek != null ? ["-ss", seek.toFixed(6)] : []),
        ...(opts.duration != null
          ? ["-t", ((opts.start ?? 0) - (seek ?? 0) + opts.duration + 1).toFixed(6)]
          : []),
        "-i", input.path,
        "-map", `0:${video.index}`,
        "-vf", chain,
        "-f", "null", "-",
      ];
      let lines;
      try {
        lines = await exec(args, "analysis pass");
      } finally {
        engine.phase = null;
      }
      const raw = parseFrames(lines);
      if (!raw.length) throw new Error("no video frames decoded in the analysis window");

      frames = buildFrames(raw, packets, {
        mode: opts.mode,
        startTime: probe.startTime,
        fps: video.fps,
        meSize,
        srcWidth: video.width,
      });
      gop = gopStats(frames);
      const summary = motionSummary(frames);
      motion = {
        mode: opts.mode,
        unit: motionUnit(opts.mode),
        ...summary,
        series: series(frames, MAX_POINTS),
      };
      sceneList = splitScenes(frames, opts.threshold);
      sizes = frameSizes(frames, MAX_POINTS);

      if (opts.thumbs && sceneList.length) {
        ui.status(`extracting ${sceneList.length} scene thumbnail${sceneList.length === 1 ? "" : "s"}`);
        const width = 160;
        for (let i = 0; i < sceneList.length; i++) {
          const s = sceneList[i];
          const t = s.start_s + Math.min(Math.max(s.duration_s * 0.5, 0), 1);
          const out = "thumb.jpg";
          const args = [
            "-hide_banner", "-nostdin", "-loglevel", "error",
            "-ss", t.toFixed(6),
            "-i", input.path,
            "-map", `0:${video.index}`,
            "-frames:v", "1",
            "-vf", `scale=${width}:-2:flags=bicubic`,
            "-c:v", "mjpeg", "-q:v", "4",
            "-f", "image2pipe", out,
          ];
          engine.commands.push(["ffmpeg", ...args]);
          const code = await ffmpeg.exec(args);
          if (code === 0) {
            try {
              s.thumb_data_uri = `data:image/jpeg;base64,${base64(await ffmpeg.readFile(out))}`;
            } catch {
              /* thumbnail is optional */
            }
          }
          await ffmpeg.deleteFile(out).catch(() => {});
          ui.progress((i + 1) / sceneList.length, "thumbnails");
        }
      }
    }

    if (audio) {
      const windowLen = opts.duration ?? Math.max(0, probe.file.duration_s - (opts.start ?? 0));
      const spb = windowLen > 0 ? Math.max(1, Math.ceil((windowLen * AUDIO_RATE) / MAX_POINTS)) : AUDIO_RATE / 20;
      ui.status("decoding the audio waveform");
      const out = "audio.pcm";
      const args = [
        "-hide_banner", "-nostdin", "-loglevel", "error",
        ...(opts.start != null ? ["-ss", opts.start.toFixed(6)] : []),
        ...(opts.duration != null ? ["-t", opts.duration.toFixed(6)] : []),
        "-i", input.path,
        "-map", `0:${audio.index}`,
        "-vn", "-ac", "1", "-ar", String(AUDIO_RATE),
        "-f", "s16le", "-acodec", "pcm_s16le", out,
      ];
      engine.commands.push(["ffmpeg", ...args]);
      const code = await ffmpeg.exec(args);
      if (code === 0) {
        try {
          const pcm = await ffmpeg.readFile(out);
          const env = audioEnvelope(pcm, spb);
          if (env.min.length) {
            audioWave = {
              stream_index: audio.index,
              t0_s: Math.round((opts.start ?? 0) * 10000) / 10000,
              dt_s: spb / AUDIO_RATE,
              ...env,
            };
          }
        } catch (e) {
          engine.lines.push(`waveform skipped: ${e.message}`);
        }
      }
      await ffmpeg.deleteFile(out).catch(() => {});
    }

    const report = {
      tool: {
        name: "ffinspect",
        version: `web ${VERSION}`,
        ffmpeg_version: FFMPEG_WASM_VERSION,
        ffprobe_version: FFMPEG_WASM_VERSION,
      },
      file: {
        path: file.name,
        name: file.name,
        size_bytes: file.size,
        container: probe.file.container,
        duration_s: probe.file.duration_s,
        bitrate_bps: probe.file.bitrate_bps,
      },
      streams: probe.streams.map(({ attached_pic, ...s }) => s),
      gop,
      motion,
      scenes: sceneList,
      frame_sizes: sizes,
      audio: audioWave,
    };
    return report;
  } finally {
    engine.onProgress = null;
    await detachInput(input);
  }
}

function base64(bytes) {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

function reportHtml(template, report) {
  // Same escaping as report.rs: keep the payload inert inside <script>.
  const json = JSON.stringify(report).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
  return template.replace("__FFINSPECT_DATA__", () => json);
}

/* ---------- UI ---------- */

const ui = {
  file: null,
  template: null,
  busy: false,
  urls: [],
};

function status(msg) {
  $("#status").textContent = msg;
}

function setProgress(fraction, label) {
  const bar = $("#barfill");
  if (fraction == null) {
    bar.style.width = "100%";
    bar.style.opacity = "0.35";
  } else {
    bar.style.opacity = "1";
    bar.style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
  }
  if (label) $("#status").textContent = label;
}

function showError(err) {
  $("#error").hidden = false;
  $("#error-text").textContent = String(err.message || err);
  $("#error-log").textContent = tail(engine.lines, 14);
  setProgress(null);
  status("stopped");
}

function revokeUrls() {
  for (const u of ui.urls) URL.revokeObjectURL(u);
  ui.urls = [];
}

function pickFile(file) {
  if (!file) return;
  ui.file = file;
  $("#filename").textContent = `${file.name} · ${fmtBytes(file.size)}`;
  $("#drop").classList.add("has-file");
  $("#run").disabled = false;
  $("#result").hidden = true;
  $("#error").hidden = true;
  setProgress(null);
  status("ready");
}

async function run() {
  if (!ui.file || ui.busy) return;
  ui.busy = true;
  revokeUrls();
  $("#run").disabled = true;
  $("#result").hidden = true;
  $("#error").hidden = true;
  $("#progress-wrap").hidden = false;
  setProgress(0);
  engine.commands = [];
  const t0 = performance.now();

  const startRaw = $("#opt-start").value.trim();
  const durRaw = $("#opt-duration").value.trim();
  const start = startRaw ? parseTime(startRaw) : null;
  const duration = durRaw ? parseTime(durRaw) : null;
  if (startRaw && start == null) return fail("start must be seconds or HH:MM:SS");
  if (durRaw && (duration == null || duration <= 0)) return fail("duration must be seconds or HH:MM:SS");
  const opts = {
    mode: $("#opt-mode").value,
    threshold: Number($("#opt-threshold").value) || 0.35,
    thumbs: $("#opt-thumbs").checked,
    start,
    duration,
  };

  function fail(msg) {
    ui.busy = false;
    $("#run").disabled = false;
    showError(new Error(msg));
  }

  try {
    const report = await analyzeFile(ui.file, opts, { status, progress: setProgress });
    window.ffinspectLastReport = report;
    if (!ui.template) {
      const res = await fetch("./report-template.html");
      if (!res.ok) throw new Error(`could not load the report template (HTTP ${res.status})`);
      ui.template = await res.text();
    }
    const html = reportHtml(ui.template, report);
    const blob = new Blob([html], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    ui.urls.push(url);
    const stem = ui.file.name.replace(/\.[^.]+$/, "") || "report";
    const a = $("#download");
    a.href = url;
    a.download = `${stem}.ffinspect.html`;
    $("#open").href = url;
    $("#open").target = "_blank";
    $("#open").rel = "noopener";

    const frames = report.gop.i_frames + report.gop.p_frames + report.gop.b_frames;
    $("#summary").textContent = [
      fmtSecs(report.file.duration_s),
      `${frames.toLocaleString()} frames`,
      `${Math.max(0, report.scenes.length - 1)} cut${report.scenes.length === 2 ? "" : "s"}`,
      `${fmtBytes(blob.size)} report`,
      `${((performance.now() - t0) / 1000).toFixed(1)} s`,
    ].join(" · ");
    $("#result").hidden = false;
    $("#progress-wrap").hidden = true;
    status("report ready");
  } catch (e) {
    ui.busy = false;
    $("#run").disabled = false;
    showError(e);
    return;
  }

  ui.busy = false;
  $("#run").disabled = false;
  $("#commands").textContent = engine.commands
    .map((c) => c.map((a) => (/[\s'"]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(" "))
    .join("\n");
}

function wire() {
  const input = $("#file-input");
  input.addEventListener("change", () => pickFile(input.files[0]));

  const drop = $("#drop");
  for (const ev of ["dragenter", "dragover"]) {
    drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.add("over");
    });
  }
  for (const ev of ["dragleave", "drop"]) {
    drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.remove("over");
    });
  }
  drop.addEventListener("drop", (e) => pickFile(e.dataTransfer?.files?.[0]));
  // Never navigate away when a file misses the zone.
  for (const ev of ["dragover", "drop"]) {
    window.addEventListener(ev, (e) => e.preventDefault());
  }

  $("#run").addEventListener("click", run);
  $("#again").addEventListener("click", () => {
    $("#result").hidden = true;
    input.value = "";
    ui.file = null;
    $("#filename").textContent = "No file selected";
    $("#drop").classList.remove("has-file");
    $("#run").disabled = true;
    status("");
    $("#progress-wrap").hidden = true;
  });
}

wire();
