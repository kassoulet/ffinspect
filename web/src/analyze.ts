//! Browser port of the reduction logic in `src/analysis.rs` and the stderr
//! parsing in `src/ffmpeg.rs`. Everything here is pure: no DOM, no ffmpeg.

export type MotionMode = "fast" | "blockstats" | "mestimate";
export const MOTION_MODES: readonly MotionMode[] = ["fast", "blockstats", "mestimate"];

/** One decoded frame as reported by the analysis filter graph. */
export interface RawFrame {
  ptsTime: number | null;
  key: boolean;
  pict: string;
  md: Record<string, number>;
}

/** A frame with motion, scene score, display duration and packet size. */
export interface Frame {
  t: number;
  dur: number;
  key: boolean;
  pict: string;
  motion: number;
  score: number;
  bits: number | null;
}

/** (pts seconds, size bytes) of one packet. */
export type Packet = [number, number];

export interface FrameContext {
  mode: MotionMode;
  /** Container start_time, subtracted from every timestamp. */
  startTime: number;
  fps: number;
  meSize: [number, number];
  srcWidth: number;
}

export interface GopStats {
  i_frames: number;
  p_frames: number;
  b_frames: number;
  avg_gop_frames: number;
  min_gop_frames: number;
  max_gop_frames: number;
}

export interface SeriesPoint {
  t_s: number;
  value: number;
  pict_type: string;
  bitrate_kbps: number;
}

export interface FrameSize {
  t_s: number;
  bytes: number;
  pict_type: string;
}

export interface Scene {
  index: number;
  start_s: number;
  end_s: number;
  duration_s: number;
  score: number;
  mean_motion: number;
  peak_motion: number;
  thumb_data_uri: string | null;
}

export interface Motion {
  mode: MotionMode;
  unit: string;
  p50: number;
  p90: number;
  max: number;
  series: SeriesPoint[];
}

export interface MotionSummary {
  p50: number;
  p90: number;
  max: number;
}

export interface AudioEnvelope {
  min: number[];
  max: number[];
  rms: number[];
}

export interface AudioWave extends AudioEnvelope {
  stream_index: number;
  t0_s: number;
  dt_s: number;
}

export interface StreamInfo {
  index: number;
  type: "video" | "audio" | "subtitle" | "other";
  codec: string;
  profile: string;
  pix_fmt: string;
  width: number;
  height: number;
  fps: number;
  sample_rate_hz: number;
  channels: number;
  bitrate_bps: number;
  attached_pic: boolean;
}

export interface ProbeFile {
  container: string;
  duration_s: number;
  bitrate_bps: number;
  size_bytes: number;
}

export interface Probe {
  /** Container start_time. */
  startTime: number;
  file: ProbeFile;
  streams: StreamInfo[];
}

export interface ToolInfo {
  name: string;
  version: string;
  ffmpeg_version: string;
  ffprobe_version: string;
}

export interface FileInfo {
  path: string;
  name: string;
  size_bytes: number;
  container: string;
  duration_s: number;
  bitrate_bps: number;
}

/** The payload embedded in the report, mirroring `model.rs`. */
export interface Report {
  tool: ToolInfo;
  file: FileInfo;
  streams: Array<Omit<StreamInfo, "attached_pic">>;
  gop: GopStats;
  motion: Motion;
  scenes: Scene[];
  frame_sizes: FrameSize[];
  audio: AudioWave | null;
}

/** The subset of `ffprobe -print_format json` this module reads. */
export interface ProbeJson {
  format?: {
    format_name?: string;
    duration?: string | number;
    bit_rate?: string | number;
    size?: string | number;
    start_time?: string | number;
  };
  streams?: Array<{
    index?: number;
    codec_type?: string;
    codec_name?: string;
    codec_tag_string?: string;
    profile?: string;
    pix_fmt?: string;
    width?: number;
    height?: number;
    avg_frame_rate?: string;
    r_frame_rate?: string;
    sample_rate?: string | number;
    channels?: number;
    bit_rate?: string | number;
    tags?: Record<string, string | number>;
    disposition?: { attached_pic?: number };
  }>;
}

export function motionUnit(mode: MotionMode): string {
  switch (mode) {
    case "blockstats":
      return "Δ block mean (8-bit)";
    case "mestimate":
      return "px/frame (MV, approx.)";
    default:
      return "% MAFD";
  }
}

export function round(x: number, digits = 4): number {
  if (!Number.isFinite(x)) return 0;
  const m = 10 ** digits;
  const v = x * m;
  // Rust's f64::round is half away from zero; Math.round is half towards +∞.
  return (v < 0 ? -Math.round(-v) : Math.round(v)) / m;
}

/** Text after `[Parsed_xxx_N @ 0x...] ` for a line from that filter. */
export function filterBody(line: string, prefix: string): string | null {
  const p = line.indexOf(prefix);
  if (p < 0) return null;
  const rest = line.slice(p);
  const close = rest.indexOf("] ");
  if (close < 0) return null;
  return rest.slice(close + 2);
}

/** Parse `key: value key2:value2 ...` (ffmpeg pads values after the colon). */
export function parseKv(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  const toks = body.split(/\s+/).filter(Boolean);
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    const c = tok.indexOf(":");
    if (c <= 0) continue;
    const k = tok.slice(0, c);
    let v = tok.slice(c + 1);
    if (v === "") {
      const next = toks[i + 1];
      if (next !== undefined && !next.includes(":")) {
        v = next;
        i++;
      }
    }
    out[k] = v;
  }
  return out;
}

const numOrNull = (v: unknown): number | null => {
  if (v === undefined || v === "" || v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Incremental parser for ffmpeg's analysis stderr, joined by pts when
 * possible. `showinfo` lines carry the frame table, `metadata=mode=print`
 * blocks carry the per-frame values; a long analysis emits several lines per
 * frame, so they are consumed as they arrive instead of being buffered.
 */
export class FrameParser {
  frames: RawFrame[] = [];
  ptsOf: Array<number | undefined> = [];
  mdByPts = new Map<number, Record<string, number>>();
  mdSeq: Array<Record<string, number>> = [];
  cur: { pts: number | undefined; md: Record<string, number> } | null = null;

  flush(): void {
    if (!this.cur) return;
    if (this.cur.pts !== undefined) this.mdByPts.set(this.cur.pts, this.cur.md);
    this.mdSeq.push(this.cur.md);
    this.cur = null;
  }

  /** Feed one stderr line. */
  push(raw: string): void {
    const line = String(raw).replace(/\r$/, "");
    const info = filterBody(line, "[Parsed_showinfo_");
    if (info !== null) {
      if (info.startsWith("n:")) {
        const kv = parseKv(info);
        const pts = numOrNull(kv.pts);
        this.frames.push({
          ptsTime: numOrNull(kv.pts_time),
          key: kv.iskey === "1",
          pict: (kv.type || "?").charAt(0),
          md: {},
        });
        this.ptsOf.push(pts === null ? undefined : pts);
      }
      return;
    }

    const meta = filterBody(line, "[Parsed_metadata_");
    if (meta === null) return;
    if (meta.startsWith("frame:")) {
      this.flush();
      const pts = numOrNull(parseKv(meta).pts);
      this.cur = { pts: pts === null ? undefined : pts, md: {} };
      return;
    }
    if (!this.cur) return;
    const eq = meta.indexOf("=");
    if (eq <= 0) return;
    const value = meta.slice(eq + 1).trim();
    if (value === "") return;
    const v = Number(value);
    if (Number.isFinite(v)) this.cur.md[meta.slice(0, eq).trim()] = v;
  }

  /** Join metadata to frames by pts, or by sequence order as a fallback. */
  finish(): RawFrame[] {
    this.flush();
    const { frames, ptsOf, mdByPts, mdSeq } = this;
    const usePts = ptsOf.every((p) => p !== undefined) && mdByPts.size === mdSeq.length;
    frames.forEach((f, i) => {
      f.md = (usePts ? mdByPts.get(ptsOf[i]) : mdSeq[i]) || {};
    });
    return frames;
  }
}

/** Convenience wrapper over `FrameParser` for an already-collected log. */
export function parseFrames(lines: readonly string[]): RawFrame[] {
  const parser = new FrameParser();
  for (const raw of lines) parser.push(raw);
  return parser.finish();
}

/**
 * Average codecview ink (luma level sum) per 16x16 block vector versus true
 * motion in px/frame, measured on uniformly scrolled `testsrc` (ffmpeg 7.1).
 * A zero vector still draws a dot (200); arrow heads appear above ~3 px.
 */
const ME_CALIBRATION: ReadonlyArray<readonly [number, number]> = [
  [200, 0],
  [335, 1],
  [470, 2],
  [905, 4],
  [1060, 6],
];

export function inkToPx(ink: number): number {
  const c = ME_CALIBRATION;
  if (ink <= c[0][0]) return 0;
  for (let i = 1; i < c.length; i++) {
    const [i1, p1] = c[i];
    if (ink <= i1) {
      const [i0, p0] = c[i - 1];
      return p0 + ((ink - i0) / (i1 - i0)) * (p1 - p0);
    }
  }
  const [i0, p0] = c[c.length - 2];
  const [i1, p1] = c[c.length - 1];
  return p1 + ((ink - i1) * (p1 - p0)) / (i1 - i0);
}

/** Downscaled, even-sized geometry used by mestimate (<= 320 px wide). */
export function meGeometry(w: number, h: number): [number, number] {
  if (!w || !h) return [320, 180];
  const tw = Math.min(Math.max(w, 32), 320) & ~1;
  const th = Math.max(Math.round((((tw * h) / w) / 2)) * 2, 32);
  return [tw, th];
}

/** Attach motion + scene score, fix timestamps and join packet sizes. */
export function buildFrames(raw: RawFrame[], packets: Packet[], ctx: FrameContext): Frame[] {
  const nominal = ctx.fps > 0 ? 1 / ctx.fps : 1 / 25;
  const [mw, mh] = ctx.meSize;
  const nVec = Math.max(1, Math.floor(mw / 16) * Math.floor(mh / 16));
  const meScale = mw > 0 ? Math.max(1, ctx.srcWidth) / mw : 1;
  const frames: Frame[] = [];

  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    const t =
      r.ptsTime !== null
        ? r.ptsTime - ctx.startTime
        : frames.length
          ? frames[frames.length - 1].t + nominal
          : i * nominal;
    const md = r.md || {};
    let motion = 0;
    if (ctx.mode === "blockstats") {
      motion = md["lavfi.signalstats.YDIF"] ?? 0;
    } else if (ctx.mode === "mestimate") {
      const yavg = md["lavfi.signalstats.YAVG"];
      if (yavg != null) {
        // codecview draws every forward vector onto a black luma plane; the
        // total "ink" per vector maps back to a vector length.
        const inkPerVec = (yavg * mw * mh) / nVec;
        motion = inkToPx(inkPerVec) * meScale;
      }
    } else {
      motion = md["lavfi.scd.mafd"] ?? 0;
    }
    const score = Math.min(Math.max(md["lavfi.scene_score"] ?? 0, 0), 1);
    frames.push({
      t,
      dur: nominal,
      key: r.key,
      pict: r.pict,
      motion,
      score,
      bits: null,
    });
  }

  frames.sort((a, b) => a.t - b.t);

  // Durations from successive timestamps; the last frame takes the median.
  const deltas = frames
    .slice(1)
    .map((f, i) => f.t - frames[i].t)
    .filter((d) => d > 0)
    .sort((a, b) => a - b);
  const median = deltas.length ? deltas[Math.floor(deltas.length / 2)] : nominal;
  for (let i = 0; i < frames.length; i++) {
    const d = frames[i + 1] ? frames[i + 1].t - frames[i].t : median;
    frames[i].dur = d > 0 ? d : median;
  }

  // Attach packet sizes by nearest presentation timestamp.
  const pk = packets
    .map<Packet>(([t, size]) => [t - ctx.startTime, size])
    .sort((a, b) => a[0] - b[0]);
  if (pk.length) {
    for (const f of frames) {
      // first packet with t >= frame time
      let lo = 0;
      let hi = pk.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pk[mid][0] < f.t) lo = mid + 1;
        else hi = mid;
      }
      let best = -1;
      for (const j of [lo - 1, lo]) {
        if (j < 0 || j >= pk.length) continue;
        if (best < 0 || Math.abs(pk[j][0] - f.t) < Math.abs(pk[best][0] - f.t)) best = j;
      }
      if (best >= 0 && Math.abs(pk[best][0] - f.t) <= f.dur * 0.5) f.bits = pk[best][1] * 8;
    }
  }
  return frames;
}

export function gopStats(frames: Frame[]): GopStats {
  const g: GopStats = {
    i_frames: 0,
    p_frames: 0,
    b_frames: 0,
    avg_gop_frames: 0,
    min_gop_frames: 0,
    max_gop_frames: 0,
  };
  for (const f of frames) {
    if (f.pict === "I" || f.pict === "i") g.i_frames++;
    else if (f.pict === "P" || f.pict === "p" || f.pict === "S") g.p_frames++;
    else if (f.pict === "B" || f.pict === "b") g.b_frames++;
  }
  const keys: number[] = [];
  frames.forEach((f, i) => f.key && keys.push(i));
  // Complete GOPs only: keyframe to next keyframe.
  let lens = keys.slice(1).map((k, i) => k - keys[i]);
  if (!lens.length && frames.length) {
    // Zero or one keyframe in the window: one open-ended GOP.
    lens.push(frames.length - (keys.length ? keys[0] : 0));
  }
  if (lens.length) {
    g.min_gop_frames = Math.min(...lens);
    g.max_gop_frames = Math.max(...lens);
    g.avg_gop_frames = round(lens.reduce((a, b) => a + b, 0) / lens.length, 3);
  }
  return g;
}

/** Linear-interpolated percentile of an ascending array. */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const pos = Math.min(Math.max(p, 0), 1) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function motionSummary(frames: Frame[]): MotionSummary {
  const v = frames.map((f) => f.motion).sort((a, b) => a - b);
  return {
    p50: round(percentile(v, 0.5), 4),
    p90: round(percentile(v, 0.9), 4),
    max: round(v.length ? v[v.length - 1] : 0, 4),
  };
}

/** Bucket frames down to at most `maxPoints` samples. */
export function series(frames: Frame[], maxPoints: number): SeriesPoint[] {
  if (!frames.length) return [];
  const bucket = Math.max(Math.ceil(frames.length / Math.max(1, maxPoints)), 1);
  const out: SeriesPoint[] = [];
  for (let i = 0; i < frames.length; i += bucket) {
    const c = frames.slice(i, i + bucket);
    const value = c.reduce((a, f) => a + f.motion, 0) / c.length;
    let pict: string;
    if (c.length === 1) pict = c[0].pict;
    else if (c.some((f) => f.pict === "I")) pict = "I";
    else {
      const count = (p: string) => c.filter((f) => f.pict === p).length;
      // Rust's `max_by_key` returns the last maximum on ties.
      pict = ["P", "B", "?"].reduce((a, b) => (count(b) >= count(a) ? b : a));
    }
    if (!["I", "P", "B"].includes(pict)) pict = "?";
    const span = c.reduce((a, f) => a + f.dur, 0);
    const bits = c.reduce((a, f) => a + (f.bits || 0), 0);
    out.push({
      t_s: round(c[0].t, 4),
      value: round(value, 4),
      pict_type: pict,
      bitrate_kbps: round(span > 0 ? bits / span / 1000 : 0, 1),
    });
  }
  return out;
}

/** Per-frame compressed sizes; each bucket keeps its largest frame. */
export function frameSizes(frames: Frame[], maxPoints: number): FrameSize[] {
  const sized = frames.filter((f) => f.bits != null);
  if (!sized.length) return [];
  const bucket = Math.max(Math.ceil(sized.length / Math.max(1, maxPoints)), 1);
  const out: FrameSize[] = [];
  for (let i = 0; i < sized.length; i += bucket) {
    const c = sized.slice(i, i + bucket);
    const f = c.reduce((a, b) => ((b.bits ?? 0) > (a.bits ?? 0) ? b : a));
    out.push({
      t_s: round(f.t, 4),
      bytes: Math.round((f.bits ?? 0) / 8),
      pict_type: ["I", "P", "B"].includes(f.pict) ? f.pict : "?",
    });
  }
  return out;
}

/** Split the analysed window into scenes at frames whose score >= threshold. */
export function scenes(frames: Frame[], threshold: number): Scene[] {
  if (!frames.length) return [];
  const last = frames[frames.length - 1];
  const windowEnd = last.t + last.dur;

  // (frame index where the scene starts, cut score)
  const starts: Array<[number, number]> = [[0, 0]];
  for (let i = 1; i < frames.length; i++) {
    const f = frames[i];
    if (f.score > 0 && f.score >= threshold) starts.push([i, f.score]);
  }

  return starts.map(([si, score], n) => {
    const ei = n + 1 < starts.length ? starts[n + 1][0] : frames.length;
    const startS = frames[si].t;
    const endS = ei < frames.length ? frames[ei].t : windowEnd;
    // The cut frame's own difference spike belongs to the transition, not the
    // scene content.
    const body = n > 0 && ei - si > 1 ? frames.slice(si + 1, ei) : frames.slice(si, ei);
    const mean = body.reduce((a, f) => a + f.motion, 0) / Math.max(1, body.length);
    const peak = body.reduce((a, f) => Math.max(a, f.motion), 0);
    return {
      index: n + 1,
      start_s: round(startS, 4),
      end_s: round(endS, 4),
      duration_s: round(endS - startS, 4),
      score: round(score, 4),
      mean_motion: round(mean, 4),
      peak_motion: round(peak, 4),
      thumb_data_uri: null,
    };
  });
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseRatio(s: unknown): number | null {
  if (typeof s !== "string") return null;
  const [n, d] = s.split("/").map(Number);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return null;
  return n / d;
}

/** ffprobe JSON -> file/stream info, same fields as `stream_info` in main.rs. */
export function parseProbe(probe: ProbeJson): Probe {
  const fmt = probe.format || {};
  const streams = (probe.streams || []).map((s): StreamInfo => {
    const kind: StreamInfo["type"] =
      s.codec_type === "video" || s.codec_type === "audio" || s.codec_type === "subtitle"
        ? s.codec_type
        : "other";
    const fps =
      [s.avg_frame_rate, s.r_frame_rate].map(parseRatio).find((f) => f && f > 0) || 0;
    const bitrate =
      num(s.bit_rate) ?? num(s.tags?.BPS) ?? num(s.tags?.["BPS-eng"]) ?? 0;
    const codec =
      [s.codec_name, s.codec_tag_string].map(str).find((c) => c && !c.startsWith("[")) || "";
    return {
      index: s.index ?? 0,
      type: kind,
      codec,
      profile: str(s.profile),
      pix_fmt: str(s.pix_fmt),
      width: s.width ?? 0,
      height: s.height ?? 0,
      fps: kind === "video" ? round(fps, 3) : 0,
      sample_rate_hz: Math.round(Number(s.sample_rate) || 0),
      channels: s.channels ?? 0,
      bitrate_bps: Math.round(bitrate),
      attached_pic: s.disposition?.attached_pic === 1,
    };
  });
  return {
    startTime: num(fmt.start_time) ?? 0,
    file: {
      container: str(fmt.format_name),
      duration_s: round(num(fmt.duration) ?? 0, 4),
      bitrate_bps: Math.round(num(fmt.bit_rate) ?? 0),
      size_bytes: Math.round(num(fmt.size) ?? 0),
    },
    streams,
  };
}

/** `pts_time,dts_time,size` CSV from `ffprobe -of csv=p=0`. */
export function parsePacketsCsv(text: string): Packet[] {
  const out: Packet[] = [];
  for (const line of text.split("\n")) {
    const f = line.trim().split(",");
    if (f.length < 3) continue;
    const t = Number(f[0]);
    const size = Number(f[2]);
    const time = Number.isFinite(t) ? t : Number(f[1]);
    if (Number.isFinite(time) && Number.isFinite(size)) out.push([time, size]);
  }
  return out;
}

/**
 * Fold 8 kHz mono s16le PCM into (min, max, rms) buckets normalized to full
 * scale. Mirrors `Tools::audio_envelope`.
 */
export function audioEnvelope(bytes: Uint8Array, samplesPerBucket: number): AudioEnvelope {
  const spb = Math.max(1, samplesPerBucket);
  const n = Math.floor(bytes.length / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const min: number[] = [];
  const max: number[] = [];
  const rms: number[] = [];
  const q = (x: number) => round(x, 3);
  let lo = 32767;
  let hi = -32768;
  let sq = 0;
  let count = 0;
  const push = () => {
    min.push(q(lo / 32768));
    max.push(q(hi / 32768));
    rms.push(q(Math.sqrt(sq / count) / 32768));
    lo = 32767;
    hi = -32768;
    sq = 0;
    count = 0;
  };
  for (let i = 0; i < n; i++) {
    const v = view.getInt16(i * 2, true);
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
    sq += v * v;
    if (++count === spb) push();
  }
  if (count > 0) push();
  return { min, max, rms };
}

/**
 * `[[HH:]MM:]SS[.ms]` or plain seconds, mirroring `parse_time` in cli.rs:
 * only the last field may be fractional, and `.5` / `1.` are valid numbers.
 */
export function parseTime(input: string): number | null {
  const s = input.trim();
  if (!s) return null;
  const isNum = (p: string, frac: boolean): boolean =>
    p !== "" && (frac ? /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(p) : /^\d+$/.test(p));
  let total: number;
  if (s.includes(":")) {
    const parts = s.split(":");
    if (parts.length > 3) return null;
    total = 0;
    for (let i = 0; i < parts.length; i++) {
      const last = i === parts.length - 1;
      if (!isNum(parts[i], last)) return null;
      const x = Number(parts[i]);
      if (i > 0 && x >= 60) return null;
      total = total * 60 + x;
    }
  } else {
    if (!isNum(s, true)) return null;
    total = Number(s);
  }
  return Number.isFinite(total) && total >= 0 ? total : null;
}
