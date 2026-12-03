// Shared CLI-vs-browser parity check. The browser reduction is a port of the
// Rust one, so the two payloads must agree field for field; only runtime
// identity (tool versions, input path) and embedded thumbnail bytes are
// ignored. A small relative tolerance absorbs container duration/bitrate
// differences between the system ffprobe and ffmpeg.wasm's 5.1.4 build.

const IGNORED = [
  /^\/tool(?:\/|$)/,
  /^\/file\/path$/,
  /^\/scenes\[\d+\]\/thumb_data_uri$/,
];

// The two ffmpeg builds differ slightly in container duration/bitrate, and
// their per-frame timestamps differ by a few ticks, which shows up in
// single-frame bitrate buckets. Everything else, counts included, is exact.
const TOLERANT = [
  [/^\/file\/duration_s$/, (a, b) => 1e-3 * Math.max(1, Math.abs(a), Math.abs(b))],
  [/^\/file\/bitrate_bps$/, (a, b) => 1e-3 * Math.max(1, Math.abs(a), Math.abs(b))],
  [
    /^\/motion\/series\[\d+\]\/bitrate_kbps$/,
    // A tick of timestamp difference is ~0.2% of one frame's duration.
    (a, b) => Math.max(5, 5e-3 * Math.max(Math.abs(a), Math.abs(b))),
  ],
];

/**
 * Throw with the first differences if `actual` (browser) and `expected` (CLI)
 * do not reduce to the same telemetry.
 */
export function assertParity(actual, expected, { tolerance = 1e-3 } = {}) {
  const diffs = [];

  const walk = (path, a, b) => {
    if (IGNORED.some((re) => re.test(path))) return;

    if (typeof a === "number" && typeof b === "number") {
      const rule = TOLERANT.find(([re]) => re.test(path));
      const ok =
        Number.isFinite(a) &&
        Number.isFinite(b) &&
        (rule ? Math.abs(a - b) <= rule[1](a, b) : a === b);
      if (!ok) diffs.push(`${path || "/"}: ${a} != ${b}`);
      return;
    }

    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b)) {
        diffs.push(`${path || "/"}: array mismatch`);
        return;
      }
      if (a.length !== b.length) diffs.push(`${path}/length: ${a.length} != ${b.length}`);
      for (let i = 0; i < Math.min(a.length, b.length); i++) {
        walk(`${path}[${i}]`, a[i], b[i]);
      }
      return;
    }

    if (a && b && typeof a === "object" && typeof b === "object") {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const k of [...keys].sort()) {
        if (!(k in a)) diffs.push(`${path}/${k}: missing in browser output`);
        else if (!(k in b)) diffs.push(`${path}/${k}: unexpected in browser output`);
        else walk(`${path}/${k}`, a[k], b[k]);
      }
      return;
    }

    if (a !== b) diffs.push(`${path || "/"}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
  };

  walk("", actual, expected);

  if (diffs.length) {
    const shown = diffs.slice(0, 20).join("\n  ");
    const more = diffs.length > 20 ? `\n  … ${diffs.length - 20} more` : "";
    throw new Error(
      `browser/CLI parity failed (${diffs.length} difference${diffs.length === 1 ? "" : "s"}):\n  ${shown}${more}`,
    );
  }
}
