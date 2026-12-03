// End-to-end check of the browser build in headless Chromium:
// drop a sample, generate the report, download it, reopen it, and compare the
// reduced telemetry with the CLI's JSON for the same file.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync } from "node:fs";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const sample = process.env.SAMPLE
  ? fileURLToPath(new URL(process.env.SAMPLE, import.meta.url))
  : fileURLToPath(new URL("../../samples/imageio-test-images/realshort.mp4", import.meta.url));
const cliJson = process.env.CLI_JSON || "";

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
};

const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
  let file = join(dist, path === "/" ? "index.html" : path);
  if (!existsSync(file)) {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, { "content-type": types[extname(file)] || "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("requestfailed", (r) => errors.push(`request failed: ${r.url()}`));

await page.goto(base, { waitUntil: "load" });
await page.setInputFiles("#file-input", sample);
assert.equal(await page.isEnabled("#run"), true);
await page.click(".opts > summary");
await page.check("#opt-thumbs");
await page.click("#run");
await page.waitForSelector("#result:not([hidden])", { timeout: 300000 });

const report = await page.evaluate(() => window.ffinspectLastReport);
assert.ok(report, "report exposed for verification");
assert.equal(report.tool.name, "ffinspect");
assert.equal(report.file.name, basename(sample));
assert.ok(report.streams.length >= 1, "streams present");
assert.ok(report.gop.i_frames + report.gop.p_frames + report.gop.b_frames > 0, "frames analysed");
assert.ok(report.motion.series.length > 0, "motion series");
assert.ok(report.frame_sizes.length > 0, "frame sizes from packet scan");
assert.ok(report.scenes.length >= 1, "scenes");
assert.ok(report.audio === null || report.audio.max.length > 0, "audio waveform");
assert.ok(
  report.scenes.some((s) => s.thumb_data_uri?.startsWith("data:image/jpeg;base64,")),
  "scene thumbnail embedded",
);

// The report must be a single self-contained HTML file, and must render.
const dir = await mkdtemp(join(tmpdir(), "ffinspect-web-"));
const [download] = await Promise.all([page.waitForEvent("download"), page.click("#download")]);
const saved = join(dir, "saved.html");
await download.saveAs(saved);
const html = await readFile(saved, "utf8");
assert.ok(html.includes('id="ffinspect-data"'), "embedded payload");
assert.ok(!html.includes("__FFINSPECT_DATA__"), "template placeholder replaced");
const embedded = JSON.parse(html.match(/<script id="ffinspect-data" type="application\/json">(.*?)<\/script>/s)[1]);
assert.deepEqual(embedded.gop, report.gop);
assert.deepEqual(embedded.motion.p50, report.motion.p50);
assert.equal(embedded.scenes.length, report.scenes.length);
assert.ok((await stat(saved)).size > 10_000, "report has content");

const reportPage = await browser.newPage();
const reportErrors = [];
reportPage.on("pageerror", (e) => reportErrors.push(String(e)));
await reportPage.goto(`file://${saved}`);
assert.equal(await reportPage.locator("#streams .card").count(), report.streams.length);
assert.ok(await reportPage.locator("#gop .bar").count(), "GOP bar drawn");
assert.equal(await reportPage.locator("#stable tbody tr").count(), Math.max(1, report.scenes.length));
assert.deepEqual(reportErrors, []);

if (cliJson) {
  const cli = JSON.parse(await readFile(cliJson, "utf8"));
  assert.equal(report.gop.i_frames, cli.gop.i_frames, "I frames match CLI");
  assert.equal(report.gop.p_frames, cli.gop.p_frames, "P frames match CLI");
  assert.equal(report.gop.b_frames, cli.gop.b_frames, "B frames match CLI");
  assert.equal(report.frame_sizes.length, cli.frame_sizes.length, "frame size buckets match CLI");
  assert.equal(report.scenes.length, cli.scenes.length, "scene count matches CLI");
  console.log(`CLI parity: ${cli.gop.i_frames}I/${cli.gop.p_frames}P/${cli.gop.b_frames}B, ${cli.scenes.length} scenes`);
}

assert.deepEqual(errors, []);
console.log(
  `ok: ${report.streams.length} streams, ${report.gop.i_frames}/${report.gop.p_frames}/${report.gop.b_frames} I/P/B, ` +
    `${report.scenes.length} scenes, ${report.frame_sizes.length} size buckets, ` +
    `${report.audio ? report.audio.max.length : 0} audio buckets, ffmpeg ${report.tool.ffmpeg_version}`,
);

await browser.close();
server.close();
