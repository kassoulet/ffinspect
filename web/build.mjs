// Build the static site: web/dist with the page, the report template and the
// vendored ffmpeg.wasm runtime. Nothing here is needed at runtime from npm.
import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const dist = join(here, "dist");

await rm(dist, { recursive: true, force: true });
await mkdir(join(dist, "vendor", "core"), { recursive: true });
await mkdir(join(dist, "vendor", "ffmpeg"), { recursive: true });

for (const f of ["index.html", "app.js", "analyze.js"]) {
  await cp(join(here, "src", f), join(dist, f));
}

// The report renderer is the CLI's template, byte for byte.
await cp(join(root, "src", "report.html"), join(dist, "report-template.html"));

const ffmpegPkg = join(here, "node_modules", "@ffmpeg", "ffmpeg", "dist", "esm");
for (const f of ["classes.js", "const.js", "errors.js", "index.js", "types.js", "utils.js", "worker.js"]) {
  await cp(join(ffmpegPkg, f), join(dist, "vendor", "ffmpeg", f));
}

const corePkg = join(here, "node_modules", "@ffmpeg", "core", "dist", "esm");
for (const f of ["ffmpeg-core.js", "ffmpeg-core.wasm"]) {
  await cp(join(corePkg, f), join(dist, "vendor", "core", f));
}


console.log(`built ${dist}`);
