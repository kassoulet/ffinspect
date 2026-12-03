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
  items: [],
  nextId: 1,
  template: null,
  busy: false,
};

const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v != null) node.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) node.append(kid);
  return node;
};

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function status(msg) {
  $("#status").textContent = msg;
}

function setProgress(fraction) {
  const bar = $("#barfill");
  if (fraction == null) {
    bar.style.width = "100%";
    bar.style.opacity = "0.35";
  } else {
    bar.style.opacity = "1";
    bar.style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
  }
}

function showError(err) {
  $("#error").hidden = false;
  $("#error-text").textContent = String(err.message || err);
  $("#error-log").textContent = tail(engine.lines, 14);
  $("#progress-wrap").hidden = false;
  setProgress(null);
  status("stopped");
}

const reportFileName = (name) => `${name.replace(/\.[^.]+$/, "") || "report"}.ffinspect.html`;

function summaryLine(report, size, seconds) {
  const frames = report.gop.i_frames + report.gop.p_frames + report.gop.b_frames;
  return [
    fmtSecs(report.file.duration_s),
    `${frames.toLocaleString()} frames`,
    plural(Math.max(0, report.scenes.length - 1), "cut"),
    `${fmtBytes(size)} report`,
    `${seconds.toFixed(1)} s`,
  ].join(" · ");
}

/* ---------- queue ---------- */

function addFiles(fileList) {
  let added = 0;
  for (const file of Array.from(fileList || [])) {
    if (!(file instanceof File)) continue;
    const duplicate = ui.items.some(
      (it) =>
        it.file.name === file.name &&
        it.file.size === file.size &&
        it.file.lastModified === file.lastModified,
    );
    if (duplicate) continue;
    ui.items.push({
      id: ui.nextId++,
      file,
      state: "queued",
      report: null,
      html: null,
      url: null,
      size: 0,
      info: "",
      error: "",
    });
    added++;
  }
  if (added) {
    $("#error").hidden = true;
    status(`${plural(added, "file")} added to the queue`);
  }
  render();
}

function itemRow(item) {
  const ready = item.state === "done";
  const label =
    item.state === "running"
      ? "analysing…"
      : ready
        ? "ready"
        : item.state === "failed"
          ? "failed"
          : "queued";

  const actions = el("div", { class: "rowactions" });
  if (ready) {
    actions.append(
      el("button", { type: "button", "data-act": "preview", onclick: () => openPreview(item) }, "Preview"),
      el(
        "a",
        { class: "btn", "data-act": "download", href: item.url, download: reportFileName(item.file.name) },
        "Download",
      ),
      el("a", { class: "btn", "data-act": "open", href: item.url, target: "_blank", rel: "noopener" }, "Open"),
    );
  }
  if (item.state === "failed") {
    actions.append(
      el(
        "button",
        {
          type: "button",
          "data-act": "retry",
          onclick: () => {
            item.state = "queued";
            item.error = "";
            item.info = "";
            render();
          },
        },
        "Retry",
      ),
    );
  }
  if (item.state !== "running") {
    actions.append(
      el(
        "button",
        {
          type: "button",
          "data-act": "remove",
          onclick: () => {
            if (item.url) URL.revokeObjectURL(item.url);
            ui.items = ui.items.filter((it) => it !== item);
            render();
          },
        },
        "Remove",
      ),
    );
  }

  return el(
    "li",
    { class: "item", "data-id": String(item.id), "data-state": item.state },
    el(
      "div",
      { class: "meta" },
      el("span", { class: "fname", text: item.file.name }),
      el("span", { class: "sub", text: item.info || `${fmtBytes(item.file.size)} · ${item.file.type || "media file"}` }),
    ),
    el("span", { class: "state", text: label }),
    actions,
    item.error ? el("p", { class: "item-error", text: item.error }) : null,
  );
}

function render() {
  const queue = $("#queue");
  queue.hidden = ui.items.length === 0;
  queue.replaceChildren(...ui.items.map(itemRow));

  const queued = ui.items.filter((it) => it.state === "queued").length;
  const finished = ui.items.filter((it) => it.state === "done" || it.state === "failed").length;
  const total = ui.items.reduce((sum, it) => sum + it.file.size, 0);

  $("#run").disabled = ui.busy || queued === 0;
  $("#run").textContent = queued ? `Generate ${plural(queued, "report")}` : "Generate reports";
  $("#clear").disabled = ui.busy || finished === 0;
  $("#hint").textContent = ui.items.length
    ? `${plural(ui.items.length, "file")} · ${fmtBytes(total)}`
    : "No file selected";
  $("#filename").textContent = ui.items.length
    ? `${plural(ui.items.length, "file")} queued · ${fmtBytes(total)}`
    : "No file selected";
  $("#drop").classList.toggle("has-file", ui.items.length > 0);
  $("#commands").textContent = engine.commands
    .map((c) => c.map((a) => (/[\s'"]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(" "))
    .join("\n");
}

/* ---------- preview ---------- */

function openPreview(item) {
  if (!item.html || !item.url) return;
  $("#pv-name").textContent = item.file.name;
  const dl = $("#pv-download");
  dl.href = item.url;
  dl.setAttribute("download", reportFileName(item.file.name));
  $("#pv-frame").srcdoc = item.html;
  const dialog = $("#preview");
  if (!dialog.open) dialog.showModal();
}

function closePreview() {
  const dialog = $("#preview");
  if (dialog.open) dialog.close();
}

/* ---------- run ---------- */

function readOptions() {
  const startRaw = $("#opt-start").value.trim();
  const durRaw = $("#opt-duration").value.trim();
  const start = startRaw ? parseTime(startRaw) : null;
  const duration = durRaw ? parseTime(durRaw) : null;
  if (startRaw && start == null) return { error: "start must be seconds or HH:MM:SS" };
  if (durRaw && (duration == null || duration <= 0))
    return { error: "duration must be seconds or HH:MM:SS" };
  return {
    mode: $("#opt-mode").value,
    threshold: Number($("#opt-threshold").value) || 0.35,
    thumbs: $("#opt-thumbs").checked,
    start,
    duration,
  };
}

async function finishItem(item, report) {
  if (!ui.template) {
    const res = await fetch("./report-template.html");
    if (!res.ok) throw new Error(`could not load the report template (HTTP ${res.status})`);
    ui.template = await res.text();
  }
  const html = reportHtml(ui.template, report);
  const blob = new Blob([html], { type: "text/html" });
  item.report = report;
  item.html = html;
  item.size = blob.size;
  item.url = URL.createObjectURL(blob);
  item.state = "done";
  (window.ffinspectReports ||= []).push({ name: item.file.name, report });
  window.ffinspectLastReport = report;
}

async function runQueue() {
  if (ui.busy) return;
  $("#error").hidden = true;
  const opts = readOptions();
  if (opts.error) {
    showError(new Error(opts.error));
    return;
  }
  const todo = ui.items.filter((it) => it.state === "queued");
  if (!todo.length) return;

  ui.busy = true;
  $("#progress-wrap").hidden = false;
  setProgress(0);
  engine.commands = [];
  let done = 0;
  let failed = 0;

  for (let n = 0; n < todo.length; n++) {
    const item = todo[n];
    item.state = "running";
    item.info = "";
    item.error = "";
    render();
    const started = performance.now();
    const hooks = {
      status: (msg) => status(`file ${n + 1} of ${todo.length} · ${msg}`),
      progress: (f) => setProgress((n + f) / todo.length),
    };
    try {
      const report = await analyzeFile(item.file, opts, hooks);
      await finishItem(item, report);
      item.info = summaryLine(report, item.size, (performance.now() - started) / 1000);
      done++;
    } catch (e) {
      failed++;
      item.state = "failed";
      item.error = String(e.message || e);
      item.info = fmtBytes(item.file.size);
    }
    render();
  }

  ui.busy = false;
  setProgress(1);
  status(`${plural(done, "report")} ready${failed ? `, ${failed} failed` : ""}`);
  render();
}

/* ---------- wiring ---------- */

function wire() {
  const input = $("#file-input");
  input.addEventListener("change", () => {
    addFiles(input.files);
    input.value = "";
  });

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
  drop.addEventListener("drop", (e) => addFiles(e.dataTransfer?.files));
  // Never navigate away when files miss the zone.
  for (const ev of ["dragover", "drop"]) {
    window.addEventListener(ev, (e) => e.preventDefault());
  }

  $("#run").addEventListener("click", runQueue);
  $("#clear").addEventListener("click", () => {
    for (const it of ui.items) {
      if ((it.state === "done" || it.state === "failed") && it.url) URL.revokeObjectURL(it.url);
    }
    ui.items = ui.items.filter((it) => it.state !== "done" && it.state !== "failed");
    status(ui.items.length ? "queue trimmed" : "");
    render();
  });

  $("#pv-close").addEventListener("click", closePreview);
  $("#preview").addEventListener("close", () => {
    // Release the iframe document; the HTML stays in the queue item.
    $("#pv-frame").removeAttribute("srcdoc");
  });
}

wire();
render();
