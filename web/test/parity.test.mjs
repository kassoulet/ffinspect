// Unit tests for the parity comparator itself: ignored runtime fields pass,
// while any drift in reduced telemetry fails with its path.
import assert from "node:assert/strict";
import test from "node:test";
import { assertParity } from "./parity.mjs";

const report = () => ({
  tool: { name: "ffinspect", version: "0.1.0", ffmpeg_version: "8.0.1" },
  file: {
    path: "/media/clip.mp4",
    name: "clip.mp4",
    size_bytes: 100,
    container: "mp4",
    duration_s: 1.0002,
    bitrate_bps: 800,
  },
  streams: [{ index: 0, type: "video", codec: "h264", fps: 30 }],
  gop: { i_frames: 1, p_frames: 2, b_frames: 0 },
  motion: {
    mode: "fast",
    unit: "%",
    p50: 1.5,
    p90: 2.5,
    max: 3,
    series: [{ t_s: 0, value: 1.5, pict_type: "I", bitrate_kbps: 2100.1 }],
  },
  scenes: [
    {
      index: 1,
      start_s: 0,
      end_s: 1,
      duration_s: 1,
      score: 0,
      mean_motion: 1,
      peak_motion: 2,
      thumb_data_uri: "data:image/jpeg;base64,AAAA",
    },
  ],
  frame_sizes: [{ t_s: 0, bytes: 50, pict_type: "I" }],
  audio: { stream_index: 1, t0_s: 0, dt_s: 0.01, min: [-1], max: [1], rms: [0.5] },
});

test("accepts matching telemetry with runtime fields and thumbnails differing", () => {
  const cli = report();
  const browser = report();
  browser.tool = { name: "ffinspect", version: "web 0.1.0", ffmpeg_version: "5.1.4 (ffmpeg.wasm)" };
  browser.file.path = "clip.mp4";
  browser.file.duration_s = 1.0; // inside the container-field tolerance
  browser.scenes[0].thumb_data_uri = "data:image/jpeg;base64,BBBB";
  assertParity(browser, cli);
});

test("rejects drifted counts, codecs, lengths and missing fields", () => {
  const cli = report();
  const mutations = [
    (r) => (r.gop.p_frames = 3),
    (r) => (r.streams[0].codec = "hevc"),
    (r) => r.audio.max.push(1),
    (r) => delete r.motion.p50,
    (r) => (r.scenes[0].mean_motion = 9),
  ];
  for (const mutate of mutations) {
    const browser = report();
    mutate(browser);
    assert.throws(() => assertParity(browser, cli), /parity failed/);
  }
});

test("compares large counts exactly, not within a relative tolerance", () => {
  const cli = report();
  cli.gop.i_frames = 1000;
  const browser = report();
  browser.gop.i_frames = 1001;
  assert.throws(() => assertParity(browser, cli), /\/gop\/i_frames/);
});

test("names the failing path", () => {
  const cli = report();
  const browser = report();
  browser.frame_sizes[0].bytes = 51;
  assert.throws(() => assertParity(browser, cli), /\/frame_sizes\[0\]\/bytes/);
});
