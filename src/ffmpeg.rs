//! Thin wrappers around the external `ffmpeg` / `ffprobe` binaries.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, anyhow, bail};

use crate::cli::MotionMode;

/// Seconds decoded before `--start` so the window start is reached reliably.
const PREROLL_S: f64 = 5.0;

/// Sample rate used for the waveform envelope.
pub const AUDIO_RATE: u32 = 8000;

pub struct Tools {
    pub ffmpeg: String,
    pub ffprobe: String,
    pub verbose: bool,
}

/// One decoded frame as reported by the analysis filter graph.
#[derive(Debug, Clone)]
pub struct RawFrame {
    /// Presentation time in seconds on the container timeline (`-copyts`).
    pub pts_time: Option<f64>,
    pub key: bool,
    pub pict: char,
    /// Frame metadata exported by filters (`lavfi.*` keys).
    pub md: HashMap<String, f64>,
}

pub struct AnalyzeOpts<'a> {
    pub input: &'a str,
    pub stream_index: u32,
    /// Start relative to the beginning of the file.
    pub start: Option<f64>,
    /// Container start_time (absolute timestamp of the file start).
    pub start_time: f64,
    pub duration: Option<f64>,
    pub mode: MotionMode,
    /// Analysis geometry for `mestimate` (even dimensions).
    pub me_size: (u32, u32),
    /// 0 = let ffmpeg decide.
    pub threads: usize,
}

impl Tools {
    pub fn from_env(verbose: bool) -> Self {
        Tools {
            ffmpeg: std::env::var("FFINSPECT_FFMPEG").unwrap_or_else(|_| "ffmpeg".into()),
            ffprobe: std::env::var("FFINSPECT_FFPROBE").unwrap_or_else(|_| "ffprobe".into()),
            verbose,
        }
    }

    fn trace(&self, cmd: &Command) {
        if self.verbose {
            eprintln!("ffinspect: $ {}", render_cmd(cmd));
        }
    }

    /// Return the version token from `<bin> -version`.
    pub fn version(&self, bin: &str) -> Result<String> {
        let mut cmd = Command::new(bin);
        cmd.arg("-version").stdin(Stdio::null());
        self.trace(&cmd);
        let out = cmd.output().map_err(|e| spawn_err(bin, e))?;
        if !out.status.success() {
            bail!("`{bin} -version` exited with {}", out.status);
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let first = text.lines().next().unwrap_or_default();
        let mut it = first.split_whitespace();
        while let Some(tok) = it.next() {
            if tok == "version" {
                if let Some(v) = it.next() {
                    return Ok(v.to_string());
                }
            }
        }
        Ok(first.trim().to_string())
    }

    /// `ffprobe -show_format -show_streams` as JSON.
    pub fn probe(&self, input: &str) -> Result<serde_json::Value> {
        let mut cmd = Command::new(&self.ffprobe);
        cmd.args([
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
        ])
        .arg(input)
        .stdin(Stdio::null());
        self.trace(&cmd);
        let out = cmd.output().map_err(|e| spawn_err(&self.ffprobe, e))?;
        if !out.status.success() {
            bail!(
                "ffprobe failed to read input: {}",
                last_lines(&String::from_utf8_lossy(&out.stderr), 6)
            );
        }
        serde_json::from_slice(&out.stdout).context("could not parse ffprobe JSON output")
    }

    /// Packet (pts seconds, size bytes) list of one stream, container timeline.
    /// Demux only, no decoding: cheap.
    pub fn packets(
        &self,
        input: &str,
        stream_index: u32,
        read_intervals: Option<String>,
    ) -> Result<Vec<(f64, u64)>> {
        let mut cmd = Command::new(&self.ffprobe);
        cmd.args(["-v", "error", "-select_streams"])
            .arg(stream_index.to_string())
            .args([
                "-show_entries",
                "packet=pts_time,dts_time,size",
                "-of",
                "csv=p=0",
            ]);
        if let Some(iv) = read_intervals {
            cmd.arg("-read_intervals").arg(iv);
        }
        cmd.arg(input)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        self.trace(&cmd);
        let mut child = cmd.spawn().map_err(|e| spawn_err(&self.ffprobe, e))?;
        let stderr = child.stderr.take().unwrap();
        let err_thread = std::thread::spawn(move || {
            let mut s = String::new();
            let _ = BufReader::new(stderr).read_to_string(&mut s);
            s
        });
        let mut pkts = Vec::new();
        let reader = BufReader::new(child.stdout.take().unwrap());
        for line in reader.split(b'\n') {
            let line = line?;
            let line = String::from_utf8_lossy(&line);
            let f: Vec<&str> = line.trim().split(',').collect();
            if f.len() < 3 {
                continue;
            }
            let t = f[0]
                .parse::<f64>()
                .ok()
                .or_else(|| f[1].parse::<f64>().ok());
            if let (Some(t), Ok(sz)) = (t, f[2].parse::<u64>()) {
                pkts.push((t, sz));
            }
        }
        let status = child.wait()?;
        let err = err_thread.join().unwrap_or_default();
        if !status.success() {
            bail!("ffprobe packet scan failed: {}", last_lines(&err, 6));
        }
        Ok(pkts)
    }

    /// Single decode pass: frame types + scene scores + motion metric.
    pub fn analyze(&self, o: &AnalyzeOpts, mut progress: impl FnMut(f64)) -> Result<Vec<RawFrame>> {
        // Seek with pre-roll (some demuxers, e.g. MPEG-TS, land after the
        // target) and cut the exact window with `trim` on absolute timestamps.
        // select's scene scorer sits before trim so a cut on the first window frame still
        // scores against its predecessor. The motion metric follows.
        let seek = o.start.map(|s| (s - PREROLL_S).max(0.0));
        let abs_start = o.start.map(|s| o.start_time + s);
        let abs_end = o
            .duration
            .map(|d| o.start_time + o.start.unwrap_or(0.0) + d);
        let trim = match (abs_start, abs_end) {
            (None, None) => String::new(),
            (a, b) => {
                let mut parts = Vec::new();
                if let Some(a) = a {
                    parts.push(format!("start={a:.6}"));
                }
                if let Some(b) = b {
                    parts.push(format!("end={b:.6}"));
                }
                format!("trim={},", parts.join(":"))
            }
        };
        // `select` (not scdet) provides the scene score: its scale is the one the
        // conventional 0.3-0.4 thresholds refer to (scdet's is ~2.5x lower).
        let head = format!("select='gte(scene,0)',{trim}showinfo=checksum=0");
        let chain = match o.mode {
            MotionMode::Fast => format!("{head},scdet=threshold=100,metadata=mode=print"),
            MotionMode::Blockstats => format!(
                "{head},format=gray,\
                 scale=w='max(2,trunc(iw/32)*2)':h='max(2,trunc(ih/32)*2)':flags=area,\
                 signalstats,metadata=mode=print"
            ),
            MotionMode::Mestimate => {
                let (w, h) = o.me_size;
                // Vectors are rendered by codecview onto a blanked luma plane and
                // the "ink" is measured with signalstats (see analysis.rs).
                format!(
                    "{head},scale={w}:{h}:flags=bilinear,format=gray,\
                     mestimate=method=epzs:mb_size=16:search_param=7,\
                     lutyuv=y=0,codecview=mv_type=fp,signalstats,metadata=mode=print"
                )
            }
        };

        let mut cmd = Command::new(&self.ffmpeg);
        cmd.args(["-hide_banner", "-nostdin", "-nostats", "-loglevel", "info"]);
        if o.threads > 0 {
            cmd.arg("-threads").arg(o.threads.to_string());
        }
        cmd.arg("-copyts");
        if let Some(ss) = seek {
            cmd.arg("-ss").arg(format!("{ss:.6}"));
        }
        if let Some(d) = o.duration {
            // read past the window end; trim does the exact cut
            let lead = o.start.unwrap_or(0.0) - seek.unwrap_or(0.0);
            cmd.arg("-t").arg(format!("{:.6}", lead + d + 1.0));
        }
        cmd.arg("-i").arg(o.input);
        cmd.arg("-map").arg(format!("0:{}", o.stream_index));
        if o.threads > 0 {
            cmd.arg("-filter_threads").arg(o.threads.to_string());
        }
        cmd.arg("-vf").arg(chain).args(["-f", "null", "-"]);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        self.trace(&cmd);

        let mut child = cmd.spawn().map_err(|e| spawn_err(&self.ffmpeg, e))?;
        let reader = BufReader::new(child.stderr.take().unwrap());

        let mut frames: Vec<RawFrame> = Vec::new();
        let mut pts_of: Vec<Option<i64>> = Vec::new();
        let mut md_by_pts: HashMap<i64, HashMap<String, f64>> = HashMap::new();
        let mut md_seq: Vec<HashMap<String, f64>> = Vec::new();
        let mut cur_md: Option<(Option<i64>, HashMap<String, f64>)> = None;
        let mut other: Vec<String> = Vec::new();

        let flush = |cur: &mut Option<(Option<i64>, HashMap<String, f64>)>,
                     md_by_pts: &mut HashMap<i64, HashMap<String, f64>>,
                     md_seq: &mut Vec<HashMap<String, f64>>| {
            if let Some((pts, md)) = cur.take() {
                if let Some(p) = pts {
                    md_by_pts.insert(p, md.clone());
                }
                md_seq.push(md);
            }
        };

        for line in reader.split(b'\n') {
            let line = line?;
            let line = String::from_utf8_lossy(&line);
            let line = line.trim_end_matches('\r');
            if let Some(body) = filter_body(line, "[Parsed_showinfo_") {
                if body.starts_with("n:") {
                    let kv = parse_kv(body);
                    let pts = kv.get("pts").and_then(|v| v.parse::<i64>().ok());
                    let pts_time = kv.get("pts_time").and_then(|v| v.parse::<f64>().ok());
                    let key = kv.get("iskey").map(|v| v == "1").unwrap_or(false);
                    let pict = kv.get("type").and_then(|v| v.chars().next()).unwrap_or('?');
                    if let Some(t) = pts_time {
                        progress(t);
                    }
                    frames.push(RawFrame {
                        pts_time,
                        key,
                        pict,
                        md: HashMap::new(),
                    });
                    pts_of.push(pts);
                }
            } else if let Some(body) = filter_body(line, "[Parsed_metadata_") {
                if body.starts_with("frame:") {
                    flush(&mut cur_md, &mut md_by_pts, &mut md_seq);
                    let kv = parse_kv(body);
                    let pts = kv.get("pts").and_then(|v| v.parse::<i64>().ok());
                    cur_md = Some((pts, HashMap::new()));
                } else if let Some((k, v)) = body.trim().split_once('=') {
                    if let (Some((_, md)), Ok(x)) = (cur_md.as_mut(), v.trim().parse::<f64>()) {
                        if x.is_finite() {
                            md.insert(k.to_string(), x);
                        }
                    }
                }
            } else if !line.starts_with('[') || line.contains("rror") {
                other.push(line.to_string());
                if other.len() > 40 {
                    other.remove(0);
                }
            }
        }
        flush(&mut cur_md, &mut md_by_pts, &mut md_seq);
        let status = child.wait()?;
        if !status.success() {
            bail!(
                "ffmpeg analysis pass failed ({status}): {}",
                last_lines(&other.join("\n"), 8)
            );
        }

        // Join filter metadata to frames by pts; fall back to sequence order.
        let use_pts = pts_of.iter().all(|p| p.is_some()) && md_by_pts.len() == md_seq.len();
        for (i, f) in frames.iter_mut().enumerate() {
            let md = if use_pts {
                md_by_pts.remove(&pts_of[i].unwrap())
            } else {
                md_seq.get(i).cloned()
            };
            if let Some(md) = md {
                f.md = md;
            }
        }
        Ok(frames)
    }

    /// Decode one audio stream to 8 kHz mono s16 and fold it into
    /// `samples_per_bucket`-sample (min, max, rms) envelopes, streaming.
    pub fn audio_envelope(
        &self,
        input: &str,
        stream_index: u32,
        start: Option<f64>,
        duration: Option<f64>,
        samples_per_bucket: usize,
    ) -> Result<(Vec<f32>, Vec<f32>, Vec<f32>)> {
        let mut cmd = Command::new(&self.ffmpeg);
        cmd.args(["-hide_banner", "-nostdin", "-loglevel", "error"]);
        if let Some(s) = start {
            cmd.arg("-ss").arg(format!("{s:.6}"));
        }
        if let Some(d) = duration {
            cmd.arg("-t").arg(format!("{d:.6}"));
        }
        cmd.arg("-i")
            .arg(input)
            .arg("-map")
            .arg(format!("0:{stream_index}"))
            .args(["-vn", "-ac", "1", "-ar"])
            .arg(AUDIO_RATE.to_string())
            .args(["-f", "s16le", "-acodec", "pcm_s16le", "-"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        self.trace(&cmd);
        let mut child = cmd.spawn().map_err(|e| spawn_err(&self.ffmpeg, e))?;
        let stderr = child.stderr.take().unwrap();
        let err_thread = std::thread::spawn(move || {
            let mut s = String::new();
            let _ = BufReader::new(stderr).read_to_string(&mut s);
            s
        });

        let spb = samples_per_bucket.max(1);
        let (mut mins, mut maxs, mut rmss) = (Vec::new(), Vec::new(), Vec::new());
        let (mut lo, mut hi, mut sq, mut n) = (i16::MAX, i16::MIN, 0f64, 0usize);
        let mut push = |lo: i16, hi: i16, sq: f64, n: usize| {
            let q = |x: f64| ((x * 1000.0).round() / 1000.0) as f32;
            mins.push(q(lo as f64 / 32768.0));
            maxs.push(q(hi as f64 / 32768.0));
            rmss.push(q((sq / n as f64).sqrt() / 32768.0));
        };
        let mut reader = BufReader::with_capacity(1 << 16, child.stdout.take().unwrap());
        let mut buf = vec![0u8; 1 << 16];
        let mut carry: Option<u8> = None;
        loop {
            let got = reader.read(&mut buf)?;
            if got == 0 {
                break;
            }
            let mut bytes = &buf[..got];
            let mut first = None;
            if let Some(c) = carry.take() {
                first = Some(i16::from_le_bytes([c, bytes[0]]));
                bytes = &bytes[1..];
            }
            let pairs = bytes.chunks_exact(2);
            carry = pairs.remainder().first().copied();
            for v in first
                .into_iter()
                .chain(pairs.map(|p| i16::from_le_bytes([p[0], p[1]])))
            {
                lo = lo.min(v);
                hi = hi.max(v);
                sq += (v as f64) * (v as f64);
                n += 1;
                if n == spb {
                    push(lo, hi, sq, n);
                    (lo, hi, sq, n) = (i16::MAX, i16::MIN, 0.0, 0);
                }
            }
        }
        if n > 0 {
            push(lo, hi, sq, n);
        }
        let status = child.wait()?;
        let err = err_thread.join().unwrap_or_default();
        if !status.success() {
            bail!("audio decode failed: {}", last_lines(&err, 4));
        }
        Ok((mins, maxs, rmss))
    }

    /// Grab one JPEG frame at `t` seconds (relative to file start).
    pub fn thumbnail(&self, input: &str, stream_index: u32, t: f64, width: u32) -> Result<Vec<u8>> {
        let mut cmd = Command::new(&self.ffmpeg);
        cmd.args(["-hide_banner", "-nostdin", "-loglevel", "error"])
            .arg("-ss")
            .arg(format!("{t:.6}"))
            .arg("-i")
            .arg(input)
            .arg("-map")
            .arg(format!("0:{stream_index}"))
            .args(["-frames:v", "1", "-vf"])
            .arg(format!("scale={width}:-2:flags=bicubic"))
            .args(["-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "-"])
            .stdin(Stdio::null());
        self.trace(&cmd);
        let out = cmd.output().map_err(|e| spawn_err(&self.ffmpeg, e))?;
        if !out.status.success() || out.stdout.is_empty() {
            bail!(
                "thumbnail at {t:.3}s failed: {}",
                last_lines(&String::from_utf8_lossy(&out.stderr), 3)
            );
        }
        Ok(out.stdout)
    }
}

/// Return the text after `[Parsed_xxx_N @ 0x...] ` when the line comes from that filter.
fn filter_body<'a>(line: &'a str, prefix: &str) -> Option<&'a str> {
    let p = line.find(prefix)?;
    let rest = &line[p..];
    let close = rest.find("] ")?;
    Some(&rest[close + 2..])
}

/// Parse `key: value key2:value2 ...` (ffmpeg pads values after the colon).
fn parse_kv(body: &str) -> HashMap<&str, String> {
    let mut out = HashMap::new();
    let mut toks = body.split_whitespace().peekable();
    while let Some(tok) = toks.next() {
        if let Some((k, v)) = tok.split_once(':') {
            if v.is_empty() {
                // value was separated by padding spaces
                if let Some(next) = toks.peek() {
                    if !next.contains(':') {
                        out.insert(k, toks.next().unwrap().to_string());
                        continue;
                    }
                }
                out.insert(k, String::new());
            } else {
                out.insert(k, v.to_string());
            }
        }
    }
    out
}

fn spawn_err(bin: &str, e: std::io::Error) -> anyhow::Error {
    if e.kind() == std::io::ErrorKind::NotFound {
        anyhow!(
            "`{bin}` not found in PATH (install FFmpeg, or set FFINSPECT_FFMPEG / FFINSPECT_FFPROBE)"
        )
    } else {
        anyhow!(e).context(format!("failed to run `{bin}`"))
    }
}

fn last_lines(s: &str, n: usize) -> String {
    let lines: Vec<&str> = s.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let start = lines.len().saturating_sub(n);
    let joined = lines[start..].join(" | ");
    if joined.is_empty() {
        "no diagnostic output".into()
    } else {
        joined
    }
}

fn render_cmd(cmd: &Command) -> String {
    let quote = |s: &str| {
        if !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "_./:=+,-@%".contains(c))
        {
            s.to_string()
        } else {
            format!("'{}'", s.replace('\'', r"'\''"))
        }
    };
    std::iter::once(cmd.get_program())
        .chain(cmd.get_args())
        .map(|a| quote(&a.to_string_lossy()))
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn showinfo_line() {
        let line = "[Parsed_showinfo_0 @ 0x7f17] n:   1 pts:  40000 pts_time:0.04    duration:      0 duration_time:0       fmt:yuv420p cl:left sar:1/1 s:640x360 i:P iskey:0 type:B ";
        let body = filter_body(line, "[Parsed_showinfo_").unwrap();
        let kv = parse_kv(body);
        assert_eq!(kv["n"], "1");
        assert_eq!(kv["pts"], "40000");
        assert_eq!(kv["pts_time"], "0.04");
        assert_eq!(kv["iskey"], "0");
        assert_eq!(kv["type"], "B");
    }

    #[test]
    fn metadata_line() {
        let line = "[Parsed_metadata_2 @ 0x7f1774002b00] frame:12   pts:480000  pts_time:0.48";
        let kv = parse_kv(filter_body(line, "[Parsed_metadata_").unwrap());
        assert_eq!(kv["pts"], "480000");
        assert_eq!(kv["pts_time"], "0.48");
    }
}
