//! ffinspect in the browser: drives ffmpeg.wasm over a File the user drops,
//! reduces the same telemetry as the CLI, and hands the result to the existing
//! report template. Nothing here talks to a server.

import { FFmpeg, FFFSType } from "@ffmpeg/ffmpeg";
import type { LogEvent } from "@ffmpeg/ffmpeg";
import {
  audioEnvelope,
  buildFrames,
  frameSizes,
  FrameParser,
  gopStats,
  meGeometry,
  MOTION_MODES,
  motionSummary,
  motionUnit,
  parsePacketsCsv,
  parseProbe,
  parseTime,
  scenes as splitScenes,
  series,
} from "./analyze.js";
import type {
  AudioWave,
  Frame,
  FrameSize,
  Motion,
  MotionMode,
  Packet,
  ProbeJson,
  Report,
  Scene,
} from "./analyze.js";

declare global {
  interface Window {
    ffinspectReports?: Array<{ name: string; report: Report }>;
    ffinspectLastReport?: Report;
  }
}

const VERSION = "0.1.0";
// @ffmpeg/core 0.12.10 ships FFmpeg 5.1.4. Asking the binary for `-version`
// breaks per-filter logging in that core for the rest of the session, so the
// build is labelled from its pinned version instead.
const FFMPEG_WASM_VERSION = "5.1.4 (ffmpeg.wasm)";
const PREROLL_S = 5;
const AUDIO_RATE = 8000;
const MAX_POINTS = 2000;
const INPUT_DIR = "/input";

function $<T extends Element = HTMLElement>(sel: string): T {
  const node = document.querySelector<T>(sel);
  if (!node) throw new Error(`missing element ${sel}`);
  return node;
}
const text = (v: string | Uint8Array): string =>
  typeof v === "string" ? v : new TextDecoder().decode(v);
const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const fmtBytes = (b: number): string => {
  if (!b) return "–";
  const u = ["B", "KiB", "MiB", "GiB"];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) {
    b /= 1024;
    i++;
  }
  return `${b.toFixed(i ? 1 : 0)} ${u[i]}`;
};
const fmtSecs = (s: number): string => {
  if (!Number.isFinite(s) || s <= 0) return "–";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};

/* ---------- engine ---------- */

export interface RunOptions {
  mode: MotionMode;
  threshold: number;
  thumbs: boolean;
  start: number | null;
  duration: number | null;
}

export interface Hooks {
  status: (message: string) => void;
  /** Enter a named step; the row shows it while it runs. */
  phase?: (phase: string) => void;
  progress: (fraction: number, phase?: string) => void;
  /** Core download fraction and status line, separate from analysis progress. */
  engineProgress?: (fraction: number | null, message: string) => void;
}

interface Engine {
  ffmpeg: FFmpeg | null;
  lines: string[];
  commands: string[][];
  phase: "analyzing" | null;
  onProgress: ((fraction: number) => void) | null;
}

interface AttachedInput {
  path: string;
  mounted: boolean;
}

const engine: Engine = {
  ffmpeg: null,
  lines: [],
  commands: [],
  phase: null,
  onProgress: null,
};

/** The loaded instance, or a clear error if a helper ran too early. */
function ff(): FFmpeg {
  if (!engine.ffmpeg) throw new Error("ffmpeg.wasm is not loaded");
  return engine.ffmpeg;
}

type EngineProgress = (fraction: number | null, message: string) => void;

/** Read a response while reporting how many bytes have arrived. */
async function fetchBlob(
  url: URL,
  onBytes?: (loaded: number, total: number) => void,
): Promise<Blob> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url.pathname}`);
  const total = Number(res.headers.get("content-length")) || 0;
  if (!res.body) {
    const blob = await res.blob();
    onBytes?.(blob.size, blob.size);
    return blob;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    chunks.push(value);
    loaded += value.byteLength;
    onBytes?.(loaded, total);
  }
  const type = url.pathname.endsWith(".wasm") ? "application/wasm" : "text/javascript";
  return new Blob(chunks as BlobPart[], { type });
}

/**
 * Prefetch the core so its download reports bytes, then hand ffmpeg.wasm blob
 * URLs. Blob URLs are revoked after `load()`, when the worker has read both.
 */
async function downloadCore(
  status: (message: string) => void,
  onProgress?: EngineProgress,
): Promise<{ coreURL: string; wasmURL: string; revoke: () => void }> {
  const mb = (n: number) => (n / 1048576).toFixed(1);
  status("loading the ffmpeg core loader");
  const coreBlob = await fetchBlob(new URL("./vendor/core/ffmpeg-core.js", location.href));
  onProgress?.(0, "downloading the ffmpeg.wasm core (about 32 MB, once per session)");
  const wasmBlob = await fetchBlob(
    new URL("./vendor/core/ffmpeg-core.wasm", location.href),
    (loaded, total) => {
      if (total > 0) {
        onProgress?.(
          loaded / total,
          `downloading the ffmpeg.wasm core — ${mb(loaded)} / ${mb(total)} MB (${Math.round((loaded / total) * 100)}%)`,
        );
      } else {
        onProgress?.(null, `downloading the ffmpeg.wasm core — ${mb(loaded)} MB`);
      }
    },
  );
  const coreURL = URL.createObjectURL(coreBlob);
  const wasmURL = URL.createObjectURL(wasmBlob);
  return {
    coreURL,
    wasmURL,
    revoke: () => {
      URL.revokeObjectURL(coreURL);
      URL.revokeObjectURL(wasmURL);
    },
  };
}

async function loadEngine(
  status: (message: string) => void,
  onProgress?: EngineProgress,
): Promise<FFmpeg> {
  if (engine.ffmpeg) return engine.ffmpeg;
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
  const direct = {
    coreURL: new URL("./vendor/core/ffmpeg-core.js", location.href).href,
    wasmURL: new URL("./vendor/core/ffmpeg-core.wasm", location.href).href,
  };
  let prefetched: { coreURL: string; wasmURL: string; revoke: () => void } | null = null;
  try {
    prefetched = await downloadCore(status, onProgress);
  } catch (e) {
    // A proxy without streaming, or an opaque response: the worker can still
    // load the URLs directly, just without byte progress.
    engine.lines.push(`core prefetch skipped: ${errMessage(e)}`);
    onProgress?.(null, "loading the ffmpeg.wasm core (about 32 MB, once per session)");
  }
  try {
    await ffmpeg.load({
      coreURL: prefetched?.coreURL ?? direct.coreURL,
      wasmURL: prefetched?.wasmURL ?? direct.wasmURL,
    });
  } finally {
    prefetched?.revoke();
  }
  engine.ffmpeg = ffmpeg;
  return ffmpeg;
}

const tail = (lines: readonly string[], n = 8): string =>
  lines
    .map((l) => String(l).trim())
    .filter(Boolean)
    .slice(-n)
    .join(" | ") || "no diagnostic output";

/**
 * Stream one command's log lines to `onLine` and keep only a short ring for
 * diagnostics: long analyses emit several lines per frame, so buffering the
 * whole stderr would be the largest allocation in the tab.
 */
async function withLogs<T>(
  run: () => Promise<T>,
  onLine?: (line: string) => void,
): Promise<{ result: T; ring: string[] }> {
  const ring: string[] = [];
  const handler = ({ message }: LogEvent) => {
    ring.push(message);
    if (ring.length > 40) ring.shift();
    engine.lines.push(message);
    if (engine.lines.length > 400) engine.lines.shift();
    onLine?.(message);
  };
  const ffmpeg = ff();
  ffmpeg.on("log", handler);
  try {
    return { result: await run(), ring };
  } finally {
    ffmpeg.off("log", handler);
  }
}

async function exec(
  args: string[],
  label: string,
  onLine?: (line: string) => void,
): Promise<void> {
  engine.commands.push(["ffmpeg", ...args]);
  const { result: code, ring } = await withLogs(() => ff().exec(args), onLine);
  if (code !== 0) throw new Error(`ffmpeg ${label} failed (exit ${code}): ${tail(ring)}`);
}

async function ffprobeJson(args: string[], label: string): Promise<ProbeJson> {
  const out = `${label}.json`;
  const ffmpeg = ff();
  await ffmpeg.deleteFile(out).catch(() => {});
  engine.commands.push(["ffprobe", ...args, "-o", out]);
  // ffmpeg.wasm returns -1 from ffprobe even on success; the output file is
  // the authoritative result.
  await withLogs(() => ffmpeg.ffprobe([...args, "-o", out]));
  try {
    return JSON.parse(text(await ffmpeg.readFile(out))) as ProbeJson;
  } catch {
    throw new Error(`ffprobe could not read this file: ${tail(engine.lines, 6)}`);
  } finally {
    await ffmpeg.deleteFile(out).catch(() => {});
  }
}

async function ffprobeText(args: string[], out: string): Promise<string> {
  const ffmpeg = ff();
  await ffmpeg.deleteFile(out).catch(() => {});
  engine.commands.push(["ffprobe", ...args, "-o", out]);
  await withLogs(() => ffmpeg.ffprobe([...args, "-o", out]));
  try {
    return text(await ffmpeg.readFile(out));
  } finally {
    await ffmpeg.deleteFile(out).catch(() => {});
  }
}

/* ---------- input ---------- */

async function attachInput(file: File): Promise<AttachedInput> {
  const ffmpeg = ff();
  const ext = (file.name.match(/\.([a-z0-9]{1,5})$/i) || [])[1] || "bin";
  try {
    await ffmpeg.createDir(INPUT_DIR).catch(() => {});
    await ffmpeg.mount(FFFSType.WORKERFS, { files: [file] }, INPUT_DIR);
    return { path: `${INPUT_DIR}/${file.name}`, mounted: true };
  } catch {
    // WORKERFS keeps the file out of wasm memory; fall back to a copy.
    const path = `input.${ext}`;
    await ffmpeg.writeFile(path, new Uint8Array(await file.arrayBuffer()));
    return { path, mounted: false };
  }
}

async function detachInput(input: AttachedInput | null): Promise<void> {
  if (!input) return;
  const ffmpeg = ff();
  if (input.mounted) await ffmpeg.unmount(INPUT_DIR).catch(() => {});
  else await ffmpeg.deleteFile(input.path).catch(() => {});
}

/* ---------- report ---------- */

async function analyzeFile(file: File, opts: RunOptions, ui: Hooks): Promise<Report> {
  const ffmpeg = await loadEngine(ui.status, ui.engineProgress);
  engine.onProgress = (p) => ui.progress(p, "decoding video");
  const input = await attachInput(file);
  try {
    ui.phase?.("reading metadata");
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

    let frames: Frame[] = [];
    let gop = gopStats([]);
    let motion: Motion = {
      mode: opts.mode,
      unit: motionUnit(opts.mode),
      p50: 0,
      p90: 0,
      max: 0,
      series: [],
    };
    let sceneList: Scene[] = [];
    let sizes: FrameSize[] = [];
    let audioWave: AudioWave | null = null;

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

      ui.phase?.("scanning packets");
      ui.status("scanning packet sizes");
      let packets: Packet[] = [];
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
        engine.lines.push(`packet scan skipped: ${errMessage(e)}`);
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
      ui.progress(0, "decoding video");
      ui.status(
        `analyzing stream #${video.index} (${video.codec} ${video.width}×${video.height}, ${opts.mode} motion)`,
      );
      const args = [
        // No `-nostats`: ffmpeg.wasm turns those lines into progress events.
        "-hide_banner", "-nostdin", "-loglevel", "info", "-copyts",
        ...(seek != null ? ["-ss", seek.toFixed(6)] : []),
        ...(opts.duration != null
          ? ["-t", ((opts.start ?? 0) - (seek ?? 0) + opts.duration + 1).toFixed(6)]
          : []),
        "-i", input.path,
        "-map", `0:${video.index}`,
        "-vf", chain,
        "-f", "null", "-",
      ];
      const parser = new FrameParser();
      try {
        await exec(args, "analysis pass", (line) => parser.push(line));
      } finally {
        engine.phase = null;
      }
      const raw = parser.finish();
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
        ui.phase?.("thumbnails");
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
          if (code !== 0) {
            engine.lines.push(`thumbnail skipped for scene ${i + 1}: ffmpeg exited ${code}`);
          } else {
            try {
              s.thumb_data_uri = `data:image/jpeg;base64,${base64(await ffmpeg.readFile(out))}`;
            } catch (e) {
              engine.lines.push(`thumbnail skipped for scene ${i + 1}: ${errMessage(e)}`);
            }
          }
          await ffmpeg.deleteFile(out).catch(() => {});
          ui.progress((i + 1) / sceneList.length, "thumbnails");
        }
      }
    }

    if (audio) {
      ui.phase?.("decoding audio");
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
          const env = audioEnvelope(
            typeof pcm === "string" ? new TextEncoder().encode(pcm) : pcm,
            spb,
          );
          if (env.min.length) {
            audioWave = {
              stream_index: audio.index,
              t0_s: Math.round((opts.start ?? 0) * 10000) / 10000,
              dt_s: spb / AUDIO_RATE,
              ...env,
            };
          }
        } catch (e) {
          engine.lines.push(`waveform skipped: ${errMessage(e)}`);
        }
      }
      await ffmpeg.deleteFile(out).catch(() => {});
    }

    ui.phase?.("building report");
    const report: Report = {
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

function base64(data: string | Uint8Array): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

function reportHtml(template: string, report: Report): string {
  // Same escaping as report.rs: keep the payload inert inside <script>.
  const json = JSON.stringify(report).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
  return template.replace("__FFINSPECT_DATA__", () => json);
}

/* ---------- UI ---------- */

type QueueState = "queued" | "running" | "done" | "failed";

interface QueueItem {
  id: number;
  file: File;
  state: QueueState;
  report: Report | null;
  url: string | null;
  /** Furthest overall fraction reached (drives the progress bar). */
  progress: number | null;
  /** Current step, shown on the row. */
  phase: string | null;
  /** Fraction within the current phase, for the row's percentage. */
  phaseProgress: number | null;
  size: number;
  info: string;
  error: string;
}

const ui: { items: QueueItem[]; nextId: number; template: string | null; busy: boolean } = {
  items: [],
  nextId: 1,
  template: null,
  busy: false,
};

type Child = Node | string | null | undefined | false;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...kids: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = String(v);
    else if (k === "text") node.textContent = String(v);
    else if (k === "onclick" && typeof v === "function")
      node.addEventListener("click", v as EventListener);
    else if (v != null) node.setAttribute(k, String(v));
  }
  for (const kid of kids) if (kid != null && kid !== false) node.append(kid);
  return node;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

function status(msg: string): void {
  $("#status").textContent = msg;
}

function setProgress(fraction: number | null): void {
  const bar = $("#barfill");
  if (fraction == null) {
    bar.style.width = "100%";
    bar.style.opacity = "0.35";
  } else {
    bar.style.opacity = "1";
    bar.style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
  }
}

function showError(err: unknown): void {
  $("#error").hidden = false;
  $("#error-text").textContent = errMessage(err);
  $("#error-log").textContent = tail(engine.lines, 14);
  $("#progress-wrap").hidden = false;
  setProgress(null);
  status("stopped");
}

const reportFileName = (name: string): string =>
  `${name.replace(/\.[^.]+$/, "") || "report"}.ffinspect.html`;

function summaryLine(report: Report, size: number, seconds: number): string {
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

function addFiles(fileList: FileList | null | undefined): void {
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
      url: null,
      progress: null,
      phase: null,
      phaseProgress: null,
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

function stateLabel(item: QueueItem): string {
  if (item.state === "running") {
    const what = item.phase ?? "analysing";
    return item.phaseProgress != null
      ? `${what} ${Math.round(item.phaseProgress * 100)}%`
      : `${what}…`;
  }
  if (item.state === "done") return "ready";
  if (item.state === "failed") return "failed";
  return "queued";
}

/** Update one row's label without rebuilding the whole queue. */
function paintItemState(item: QueueItem): void {
  const row = document.querySelector<HTMLElement>(`.item[data-id="${item.id}"]`);
  if (!row) return;
  const state = row.querySelector<HTMLElement>(".state");
  if (state) state.textContent = stateLabel(item);
}

function itemRow(item: QueueItem): HTMLElement {
  const ready = item.state === "done";
  const label = stateLabel(item);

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
            item.progress = null;
            item.phase = null;
            item.phaseProgress = null;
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

function render(): void {
  const queue = $<HTMLUListElement>("#queue");
  queue.hidden = ui.items.length === 0;
  queue.replaceChildren(...ui.items.map(itemRow));

  const queued = ui.items.filter((it) => it.state === "queued").length;
  const finished = ui.items.filter((it) => it.state === "done" || it.state === "failed").length;
  const total = ui.items.reduce((sum, it) => sum + it.file.size, 0);

  $<HTMLButtonElement>("#run").disabled = ui.busy || queued === 0;
  $("#run").textContent = queued ? `Generate ${plural(queued, "report")}` : "Generate reports";
  $<HTMLButtonElement>("#clear").disabled = ui.busy || finished === 0;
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

function openPreview(item: QueueItem): void {
  if (!item.url) return;
  $("#pv-name").textContent = item.file.name;
  const dl = $<HTMLAnchorElement>("#pv-download");
  dl.href = item.url;
  dl.setAttribute("download", reportFileName(item.file.name));
  // Render from the blob that Download/Open already use, so the report HTML
  // is not kept in memory a second time.
  $<HTMLIFrameElement>("#pv-frame").src = item.url;
  const dialog = $<HTMLDialogElement>("#preview");
  if (!dialog.open) dialog.showModal();
}

function closePreview(): void {
  const dialog = $<HTMLDialogElement>("#preview");
  if (dialog.open) dialog.close();
}

/* ---------- run ---------- */

type OptionsResult = { ok: true; opts: RunOptions } | { ok: false; error: string };

function readOptions(): OptionsResult {
  const startRaw = $<HTMLInputElement>("#opt-start").value.trim();
  const durRaw = $<HTMLInputElement>("#opt-duration").value.trim();
  const start = startRaw ? parseTime(startRaw) : null;
  const duration = durRaw ? parseTime(durRaw) : null;
  if (startRaw && start == null) return { ok: false, error: "start must be seconds or HH:MM:SS" };
  if (durRaw && (duration == null || duration <= 0))
    return { ok: false, error: "duration must be seconds or HH:MM:SS" };
  const thresholdRaw = $<HTMLInputElement>("#opt-threshold").value.trim();
  const threshold = thresholdRaw === "" ? 0.35 : Number(thresholdRaw);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
    return { ok: false, error: "scene cut threshold must be within 0..1" };
  const modeRaw = $<HTMLSelectElement>("#opt-mode").value;
  if (!MOTION_MODES.includes(modeRaw as MotionMode))
    return { ok: false, error: "unknown motion metric" };
  return {
    ok: true,
    opts: {
      mode: modeRaw as MotionMode,
      threshold,
      thumbs: $<HTMLInputElement>("#opt-thumbs").checked,
      start,
      duration,
    },
  };
}

async function finishItem(item: QueueItem, report: Report): Promise<void> {
  if (!ui.template) {
    const res = await fetch("./report-template.html");
    if (!res.ok) throw new Error(`could not load the report template (HTTP ${res.status})`);
    ui.template = await res.text();
  }
  const html = reportHtml(ui.template, report);
  const blob = new Blob([html], { type: "text/html" });
  item.report = report;
  item.size = blob.size;
  item.url = URL.createObjectURL(blob);
  item.state = "done";
  (window.ffinspectReports ||= []).push({ name: item.file.name, report });
  window.ffinspectLastReport = report;
}

async function runQueue(): Promise<void> {
  if (ui.busy) return;
  $("#error").hidden = true;
  const parsed = readOptions();
  if (!parsed.ok) {
    showError(new Error(parsed.error));
    return;
  }
  const opts = parsed.opts;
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
    // The queue can be edited while it runs; removed files are skipped.
    if (!ui.items.includes(item)) continue;
    item.state = "running";
    item.info = "";
    item.error = "";
    item.progress = 0;
    item.phase = null;
    item.phaseProgress = null;
    render();
    const started = performance.now();
    let lastEnginePct: number | null | undefined;
    const hooks: Hooks = {
      status: (msg) => status(`file ${n + 1} of ${todo.length} · ${msg}`),
      engineProgress: (f, msg) => {
        const pct = f == null ? null : Math.round(f * 100);
        if (pct === lastEnginePct) return;
        lastEnginePct = pct;
        item.phase = "loading core";
        item.phaseProgress = f;
        setProgress(f);
        paintItemState(item);
        status(`file ${n + 1} of ${todo.length} · ${msg}`);
      },
      phase: (phase) => {
        item.phase = phase;
        item.phaseProgress = null;
        paintItemState(item);
      },
      progress: (f, phase) => {
        const frac = Math.min(1, Math.max(0, f));
        // The bar keeps the furthest point; the row shows the current phase.
        item.progress = Math.max(item.progress ?? 0, frac);
        item.phaseProgress = frac;
        if (phase) item.phase = phase;
        setProgress((n + item.progress) / todo.length);
        paintItemState(item);
        if (item.phase && item.phase !== "thumbnails") {
          status(
            `file ${n + 1} of ${todo.length} · ${item.phase} — ${Math.round(frac * 100)}%`,
          );
        }
      },
    };
    try {
      const report = await analyzeFile(item.file, opts, hooks);
      if (!ui.items.includes(item)) continue;
      await finishItem(item, report);
      item.progress = null;
      item.phase = null;
      item.phaseProgress = null;
      item.info = summaryLine(report, item.size, (performance.now() - started) / 1000);
      done++;
    } catch (e) {
      failed++;
      item.state = "failed";
      item.progress = null;
      item.phase = null;
      item.phaseProgress = null;
      item.error = errMessage(e);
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

function wire(): void {
  const input = $<HTMLInputElement>("#file-input");
  input.addEventListener("change", () => {
    addFiles(input.files);
    input.value = "";
  });

  const drop = $("#drop");
  for (const ev of ["dragenter", "dragover"] as const) {
    drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.add("over");
    });
  }
  for (const ev of ["dragleave", "drop"] as const) {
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

  $<HTMLButtonElement>("#run").addEventListener("click", runQueue);
  $<HTMLButtonElement>("#clear").addEventListener("click", () => {
    for (const it of ui.items) {
      if ((it.state === "done" || it.state === "failed") && it.url) URL.revokeObjectURL(it.url);
    }
    ui.items = ui.items.filter((it) => it.state !== "done" && it.state !== "failed");
    status(ui.items.length ? "queue trimmed" : "");
    render();
  });

  $("#pv-close").addEventListener("click", closePreview);
  $<HTMLDialogElement>("#preview").addEventListener("close", () => {
    // Release the iframe document; the report stays downloadable via its blob.
    $<HTMLIFrameElement>("#pv-frame").src = "about:blank";
  });
}

wire();
render();
