// Unit tests for the streaming stderr parser: they run against the compiled
// module in dist/, i.e. the code the page actually ships.
import assert from "node:assert/strict";
import test from "node:test";
import { FrameParser, parseFrames, parseTime, round, series } from "../dist/analyze.js";

const showinfo = (n, pts, time, type, key) =>
  `[Parsed_showinfo_1 @ 0x10433e0] n:${String(n).padStart(4)} pts:${String(pts).padStart(8)} ` +
  `pts_time:${time} duration:3000 duration_time:0.04 fmt:yuv420p sar:1/1 s:320x240 ` +
  `i:P iskey:${key} type:${type} `;

const metadata = (n, pts, time, score) => [
  `[Parsed_metadata_3 @ 0x1043a20] frame:${n}   pts:${pts}  pts_time:${time}`,
  `[Parsed_metadata_3 @ 0x1043a20] lavfi.scene_score=${score.toFixed(6)}`,
  `[Parsed_metadata_3 @ 0x1043a20] lavfi.scd.mafd=0.000`,
  `[Parsed_metadata_3 @ 0x1043a20] lavfi.scd.score=0.000`,
];

const log = [
  showinfo(0, 0, 0, "I", 1),
  ...metadata(0, 0, 0, 0),
  showinfo(1, 3000, 0.04, "P", 0),
  ...metadata(1, 3000, 0.04, 0.12),
  showinfo(2, 6000, 0.08, "B", 0),
  ...metadata(2, 6000, 0.08, 0),
];

test("parses showinfo and metadata incrementally", () => {
  const parser = new FrameParser();
  for (const line of log) parser.push(line);
  const frames = parser.finish();
  assert.equal(frames.length, 3);
  assert.deepEqual(
    frames.map((f) => f.pict),
    ["I", "P", "B"],
  );
  assert.deepEqual(
    frames.map((f) => f.key),
    [true, false, false],
  );
  assert.equal(frames[0].ptsTime, 0);
  assert.equal(frames[1].ptsTime, 0.04);
  assert.equal(frames[1].md["lavfi.scene_score"], 0.12);
  assert.equal(frames[2].md["lavfi.scd.mafd"], 0);
});

test("line-at-a-time streaming matches the batched wrapper", () => {
  const parser = new FrameParser();
  for (const line of log) parser.push(line);
  assert.deepEqual(parser.finish(), parseFrames(log));
});

test("ignores empty metadata values instead of storing zero", () => {
  const frames = parseFrames([
    showinfo(0, 0, 0, "I", 1),
    `[Parsed_metadata_3 @ 0x1043a20] frame:0   pts:0  pts_time:0`,
    `[Parsed_metadata_3 @ 0x1043a20] lavfi.blank=`,
    `[Parsed_metadata_3 @ 0x1043a20] lavfi.scene_score=0.5`,
  ]);
  assert.equal(frames[0].md["lavfi.blank"], undefined);
  assert.equal(frames[0].md["lavfi.scene_score"], 0.5);
});

test("falls back to sequence order when showinfo carries no pts", () => {
  const frames = parseFrames([
    `[Parsed_showinfo_1 @ 0x1] n:0 pts_time:0 iskey:1 type:I `,
    `[Parsed_showinfo_1 @ 0x1] n:1 pts_time:0.04 iskey:0 type:P `,
    ...metadata(0, 100, 1, 0.5),
    ...metadata(1, 200, 1.04, 0.25),
  ]);
  assert.deepEqual(
    frames.map((f) => f.md["lavfi.scene_score"]),
    [0.5, 0.25],
  );
});

test("rounds negative halves away from zero, like Rust", () => {
  // An audio sample of -0.6875 is exactly representable and used to land on
  // -0.687 in the browser versus -0.688 in the CLI.
  assert.equal(round(-0.6875, 3), -0.688);
  assert.equal(round(0.6875, 3), 0.688);
});

test("parseTime matches the CLI's accepted forms", () => {
  assert.equal(parseTime("12"), 12);
  assert.equal(parseTime("12.5"), 12.5);
  assert.equal(parseTime(".5"), 0.5);
  assert.equal(parseTime("1."), 1);
  assert.equal(parseTime(" 01:02:03.250 "), 3723.25);
  assert.equal(parseTime("2:03"), 123);
  assert.equal(parseTime("1:02.5"), 62.5);
  for (const bad of ["", "-1", "abc", "1:60", "1:2:3:4", "inf", "nan", "1e3", "1:", ":5", "."]) {
    assert.equal(parseTime(bad), null, bad);
  }
});

test("series keeps the last picture type on a tie, like Rust's max_by_key", () => {
  const frame = (t, pict, motion) => ({
    t,
    dur: 0.04,
    key: false,
    pict,
    motion,
    score: 0,
    bits: 100,
  });
  const out = series([frame(0, "P", 1), frame(0.04, "B", 3)], 1);
  assert.equal(out.length, 1);
  assert.equal(out[0].pict_type, "B");
  assert.equal(out[0].value, 2);
});
