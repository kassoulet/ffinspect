// Build the static site: compile the TypeScript sources into web/dist, copy
// the page, the report template and the vendored ffmpeg.wasm runtime, and
// stamp the page's asset URLs with a content hash so a redeploy can never mix
// a cached old app.js with a new index.html.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const dist = join(here, "dist");
const src = join(here, "src");

await rm(dist, { recursive: true, force: true });
await mkdir(join(dist, "vendor", "core"), { recursive: true });
await mkdir(join(dist, "vendor", "ffmpeg"), { recursive: true });

// tsc emits dist/app.js and dist/analyze.js; the references to them are
// stamped below, once their content is known.
execFileSync(
  process.execPath,
  [
    join(here, "node_modules", "typescript", "bin", "tsc"),
    "-p",
    join(here, "tsconfig.json"),
  ],
  { stdio: "inherit" },
);

// The report renderer is the CLI's template, byte for byte.
await cp(join(root, "src", "report.html"), join(dist, "report-template.html"));

const ffmpegPkg = join(here, "node_modules", "@ffmpeg", "ffmpeg", "dist", "esm");
for (const f of [
  "classes.js",
  "const.js",
  "errors.js",
  "index.js",
  "types.js",
  "utils.js",
  "worker.js",
]) {
  await cp(join(ffmpegPkg, f), join(dist, "vendor", "ffmpeg", f));
}

const corePkg = join(here, "node_modules", "@ffmpeg", "core", "dist", "esm");
for (const f of ["ffmpeg-core.js", "ffmpeg-core.wasm"]) {
  await cp(join(corePkg, f), join(dist, "vendor", "core", f));
}

const app = await readFile(join(dist, "app.js"), "utf8");
const analyze = await readFile(join(dist, "analyze.js"));
const template = await readFile(join(dist, "report-template.html"));
const version = createHash("sha256")
  .update(app)
  .update(analyze)
  .update(template)
  .digest("hex")
  .slice(0, 10);

const rewrite = (source, pattern, replacement, what) => {
  const out = source.replace(pattern, replacement);
  if (out === source) throw new Error(`build: could not stamp ${what}`);
  return out;
};

// app.js imports analyze.js and fetches the template; both URLs must change
// with the code, or a cached copy can outlive the page that expects it.
let appOut = rewrite(
  app,
  /(["'])\.\/analyze\.js\1/,
  `$1./analyze.js?v=${version}$1`,
  "the analyze import",
);
appOut = rewrite(
  appOut,
  /(["'])\.\/report-template\.html\1/,
  `$1./report-template.html?v=${version}$1`,
  "the report template fetch",
);
await writeFile(join(dist, "app.js"), appOut);

const index = await readFile(join(src, "index.html"), "utf8");
const indexOut = rewrite(
  index,
  /(["'])\.\/app\.js\1/,
  `$1./app.js?v=${version}$1`,
  "the app script",
);
await writeFile(join(dist, "index.html"), indexOut);

console.log(`built ${dist} (v${version})`);
