// End-to-end check of the browser build in headless Chromium: queue two
// samples, generate both reports, preview one in the dialog, download it,
// reopen it, and compare the reduced telemetry with the CLI's JSON.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { copyFile, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { assertParity } from "./parity.mjs";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const sample = fileURLToPath(
  new URL(
    process.env.SAMPLE || "../../samples/imageio-test-images/realshort.mp4",
    import.meta.url,
  ),
);
const sample2 = fileURLToPath(
  new URL(process.env.SAMPLE2 || "../../samples/imageio-test-images/test.webm", import.meta.url),
);
const cliJson = process.env.CLI_JSON || "";
const fixture = fileURLToPath(new URL("./fixtures/parity.mp4", import.meta.url));
const fixtureJson = fileURLToPath(new URL("./fixtures/parity.cli.json", import.meta.url));

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
};

const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
  const file = join(dist, path === "/" ? "index.html" : path);
  if (!existsSync(file)) {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, {
    "content-type": types[extname(file)] || "application/octet-stream",
    // GitHub Pages sends this; the core download progress needs it.
    "content-length": statSync(file).size,
  });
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
await page.setInputFiles("#file-input", [sample, sample2]);
assert.equal(await page.locator(".item").count(), 2, "both files queued");
assert.equal(await page.isEnabled("#run"), true);

await page.click(".opts > summary");
await page.check("#opt-thumbs");
await page.click("#run");
await page.waitForFunction(
  () => document.querySelectorAll('.item[data-state="done"]').length === 2,
  null,
  { timeout: 300000 },
);

const reports = await page.evaluate(() => window.ffinspectReports);
assert.equal(reports.length, 2, "one report per queued file");
assert.equal(reports[0].name, basename(sample));
assert.equal(reports[1].name, basename(sample2));

const report = reports[0].report;
if (process.env.BROWSER_JSON) {
  await writeFile(process.env.BROWSER_JSON, JSON.stringify(report, null, 2));
}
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
assert.equal(await page.locator(".item").nth(0).locator(".state").textContent(), "ready");
assert.equal(await page.locator(".item").nth(1).locator(".state").textContent(), "ready");

// In-page preview: the report template renders inside the sandboxed iframe.
await page.locator(".item").nth(0).locator('[data-act="preview"]').click();
await page.waitForSelector("#preview[open]");
const frame = page.frameLocator("#pv-frame");
assert.ok(await frame.locator("#gop .bar").count(), "preview drew the GOP bar");
assert.equal(await frame.locator("#streams .card").count(), report.streams.length);
assert.equal(await frame.locator("#stable tbody tr").count(), Math.max(1, report.scenes.length));
await page.click("#pv-close");
assert.equal(await page.locator("#preview[open]").count(), 0, "preview closed");

// The downloaded report must be a single self-contained HTML file.
const dir = await mkdtemp(join(tmpdir(), "ffinspect-web-"));
const [download] = await Promise.all([
  page.waitForEvent("download"),
  page.locator(".item").nth(0).locator('[data-act="download"]').click(),
]);
assert.equal(
  download.suggestedFilename(),
  `${basename(sample).replace(/\.[^.]+$/, "")}.ffinspect.html`,
);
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

// Regression: a queued file removed before the run must be skipped, and a
// scene threshold of 0 must be accepted rather than coerced to the default.
const removed = join(dir, `removed-${basename(sample)}`);
await copyFile(sample, removed);
await page.goto(base, { waitUntil: "load" });
await page.setInputFiles("#file-input", [sample, removed]);
assert.equal(await page.locator(".item").count(), 2);
await page.locator(".item").nth(1).locator('[data-act="remove"]').click();
assert.equal(await page.locator(".item").count(), 1, "removed file leaves the queue");
await page.click(".opts > summary");
await page.fill("#opt-threshold", "0");
await page.click("#run");
await page.waitForFunction(
  () => document.querySelectorAll('.item[data-state="done"]').length === 1,
  null,
  { timeout: 300000 },
);
const rerun = await page.evaluate(() => window.ffinspectReports);
assert.equal(rerun.length, 1, "only the remaining file is analysed");
assert.equal(rerun[0].name, basename(sample));
assert.ok(rerun[0].report.scenes.length >= 1, "threshold 0 produces scenes");
assert.equal(await page.locator("#error").isHidden(), true, "threshold 0 is accepted");

// The committed fixture pins the whole reduced payload (streams, GOP, motion,
// scenes, frame sizes, audio) to a CLI-generated report, so porting drift is
// caught without needing the CLI or the sample submodules at test time.
await page.goto(base, { waitUntil: "load" });
await page.setInputFiles("#file-input", fixture);
await page.click("#run");
await page.waitForFunction(
  () => document.querySelectorAll('.item[data-state="done"], .item[data-state="failed"]').length === 1,
  null,
  { timeout: 300000 },
);
assert.equal(await page.locator(".item").getAttribute("data-state"), "done", "fixture analysed");
const fixtureReport = (await page.evaluate(() => window.ffinspectReports))[0].report;
assertParity(fixtureReport, JSON.parse(await readFile(fixtureJson, "utf8")));
console.log(
  `Fixture parity: ${fixtureReport.gop.i_frames}I/${fixtureReport.gop.p_frames}P/` +
    `${fixtureReport.gop.b_frames}B, ${fixtureReport.scenes.length} scenes, ` +
    `${fixtureReport.frame_sizes.length} size buckets`,
);

if (cliJson) {
  const cli = JSON.parse(await readFile(cliJson, "utf8"));
  assertParity(report, cli);
  console.log(
    `CLI parity: ${cli.gop.i_frames}I/${cli.gop.p_frames}P/${cli.gop.b_frames}B, ` +
      `${cli.scenes.length} scenes`,
  );
}

assert.deepEqual(errors, []);
console.log(
  `ok: queued 2, previewed, downloaded; ${report.streams.length} streams, ` +
    `${report.gop.i_frames}/${report.gop.p_frames}/${report.gop.b_frames} I/P/B, ` +
    `${report.scenes.length} scenes, ${report.frame_sizes.length} size buckets, ` +
    `${report.audio ? report.audio.max.length : 0} audio buckets, ${report.tool.ffmpeg_version}`,
);

await browser.close();
server.close();
