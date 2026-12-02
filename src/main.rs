mod analysis;
mod cli;
mod ffmpeg;
mod model;
mod report;

use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use clap::Parser;
use serde_json::Value;

use cli::Args;
use ffmpeg::{AnalyzeOpts, Tools};
use model::*;

const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Error class → exit code.
enum Failure {
    Usage(String),
    Runtime(anyhow::Error),
}

impl From<anyhow::Error> for Failure {
    fn from(e: anyhow::Error) -> Self {
        Failure::Runtime(e)
    }
}

fn main() -> ExitCode {
    let args = Args::parse(); // clap exits with 2 on invalid arguments
    if args.version {
        print_versions();
        return ExitCode::SUCCESS;
    }
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(Failure::Usage(msg)) => {
            eprintln!("ffinspect: error: {msg}");
            ExitCode::from(2)
        }
        Err(Failure::Runtime(e)) => {
            eprintln!("ffinspect: error: {e:#}");
            ExitCode::from(1)
        }
    }
}

fn print_versions() {
    let tools = Tools::from_env(false);
    println!("ffinspect {VERSION}");
    for (label, bin) in [("ffmpeg", &tools.ffmpeg), ("ffprobe", &tools.ffprobe)] {
        match tools.version(bin) {
            Ok(v) => println!("{label} {v}"),
            Err(e) => println!("{label} unavailable ({e:#})"),
        }
    }
}

struct Status {
    quiet: bool,
    verbose: bool,
    t0: Instant,
}

impl Status {
    fn say(&self, msg: impl AsRef<str>) {
        if !self.quiet {
            eprintln!("ffinspect: {}", msg.as_ref());
        }
    }
    fn phase(&self, name: &str, since: Instant) {
        if self.verbose {
            eprintln!(
                "ffinspect: phase {name}: {:.2}s (total {:.2}s)",
                since.elapsed().as_secs_f64(),
                self.t0.elapsed().as_secs_f64()
            );
        }
    }
}

fn is_url(s: &str) -> bool {
    s.contains("://")
}

fn run(args: &Args) -> Result<(), Failure> {
    let st = Status {
        quiet: args.quiet,
        verbose: args.verbose,
        t0: Instant::now(),
    };
    let tools = Tools::from_env(args.verbose);
    let input = args.input.as_deref().expect("clap enforces INPUT");

    // ---- input validation (exit 2) -------------------------------------
    let url = is_url(input);
    let mut local_size = None;
    let mut display_path = input.to_string();
    let ff_input = if url {
        input.to_string()
    } else {
        let p = Path::new(input);
        let meta = std::fs::metadata(p)
            .map_err(|e| Failure::Usage(format!("cannot access input `{input}`: {e}")))?;
        if !meta.is_file() {
            return Err(Failure::Usage(format!(
                "input `{input}` is not a regular file"
            )));
        }
        std::fs::File::open(p)
            .map_err(|e| Failure::Usage(format!("cannot read input `{input}`: {e}")))?;
        local_size = Some(meta.len());
        if let Ok(abs) = std::fs::canonicalize(p) {
            display_path = abs.to_string_lossy().into_owned();
        }
        // Keep paths like "-foo.mp4" from being parsed as ffmpeg options.
        if input.starts_with('-') {
            format!("./{input}")
        } else {
            input.to_string()
        }
    };
    let name = input_name(input, url);
    let output = args
        .output
        .clone()
        .unwrap_or_else(|| PathBuf::from(format!("{}.ffinspect.html", stem_of(&name))));

    // ---- tool versions --------------------------------------------------
    let t = Instant::now();
    let ffmpeg_version = tools.version(&tools.ffmpeg)?;
    let ffprobe_version = tools.version(&tools.ffprobe)?;
    st.phase("versions", t);

    // ---- probe ------------------------------------------------------------
    st.say(format!("probing {name}"));
    let t = Instant::now();
    let probe = tools.probe(&ff_input)?;
    st.phase("probe", t);

    let fmt = &probe["format"];
    let start_time = num(&fmt["start_time"]).unwrap_or(0.0);
    let file = FileInfo {
        path: display_path,
        name: name.clone(),
        size_bytes: local_size
            .or_else(|| num(&fmt["size"]).map(|v| v as u64))
            .unwrap_or(0),
        container: str_of(&fmt["format_name"]),
        duration_s: analysis::round(num(&fmt["duration"]).unwrap_or(0.0), 4),
        bitrate_bps: num(&fmt["bit_rate"]).unwrap_or(0.0) as u64,
    };
    let raw_streams = probe["streams"].as_array().cloned().unwrap_or_default();
    let streams: Vec<StreamInfo> = raw_streams.iter().map(stream_info).collect();

    if let Some(s) = args.start {
        if file.duration_s > 0.0 && s >= file.duration_s {
            return Err(Failure::Usage(format!(
                "--start {s}s is beyond the input duration ({:.3}s)",
                file.duration_s
            )));
        }
    }

    // First real video stream (skip cover art).
    let video = raw_streams.iter().zip(&streams).find(|(r, s)| {
        s.kind == "video" && r["disposition"]["attached_pic"].as_i64().unwrap_or(0) == 0
    });

    let mut gop = GopStats::default();
    let mut motion = Motion {
        mode: args.motion_mode,
        unit: analysis::motion_unit(args.motion_mode).to_string(),
        p50: 0.0,
        p90: 0.0,
        max: 0.0,
        series: Vec::new(),
    };
    let mut scenes = Vec::new();
    let jobs = if args.jobs == 0 {
        std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
    } else {
        args.jobs
    };

    // Waveform of the first audio stream, decoded concurrently with video.
    let audio_stream = streams.iter().find(|s| s.kind == "audio").map(|s| s.index);
    let audio_job = audio_stream.map(|idx| {
        let window = args
            .duration
            .unwrap_or_else(|| (file.duration_s - args.start.unwrap_or(0.0)).max(0.0));
        let rate = ffmpeg::AUDIO_RATE as f64;
        let spb = if window > 0.0 {
            ((window * rate) / args.max_points as f64).ceil().max(1.0) as usize
        } else {
            (rate / 20.0) as usize // unknown length (live stream): 50 ms buckets
        };
        let (input, start, dur, verbose) =
            (ff_input.clone(), args.start, args.duration, args.verbose);
        let t0 = start.unwrap_or(0.0);
        let handle = std::thread::spawn(move || {
            Tools::from_env(verbose).audio_envelope(&input, idx, start, dur, spb)
        });
        (idx, t0, spb as f64 / rate, handle)
    });

    let mut frame_sizes = Vec::new();
    if let Some((_, vs)) = video {
        let me_size = me_geometry(vs.width, vs.height);
        let opts = AnalyzeOpts {
            input: &ff_input,
            stream_index: vs.index,
            start: args.start,
            start_time,
            duration: args.duration,
            mode: args.motion_mode,
            me_size,
            threads: args.jobs,
        };

        // Packet sizes (demux only) run concurrently with the decode pass.
        let read_iv = match (args.start, args.duration) {
            (None, None) => None,
            (s, d) => {
                let s = s.map(|s| format!("{:.6}", (s + start_time - 1.0).max(start_time)));
                let d = d.map(|d| format!("+{:.6}", d + 2.0));
                Some(format!(
                    "{}%{}",
                    s.unwrap_or_default(),
                    d.unwrap_or_default()
                ))
            }
        };

        let window_len = args
            .duration
            .unwrap_or_else(|| (file.duration_s - args.start.unwrap_or(0.0)).max(0.0));
        let win_start = start_time + args.start.unwrap_or(0.0);
        let show_progress = !args.quiet && std::io::stderr().is_terminal() && window_len > 0.0;

        st.say(format!(
            "analyzing video stream #{} ({} {}x{}, motion mode {:?})",
            vs.index, vs.codec, vs.width, vs.height, args.motion_mode
        ));
        let t = Instant::now();
        let (raw, packets) = std::thread::scope(|s| {
            let pk = s.spawn(|| tools.packets(&ff_input, vs.index, read_iv.clone()));
            let mut last = Instant::now() - Duration::from_secs(1);
            let raw = tools.analyze(&opts, |pts| {
                if show_progress && last.elapsed() >= Duration::from_millis(200) {
                    last = Instant::now();
                    let pct = ((pts - win_start) / window_len * 100.0).clamp(0.0, 100.0);
                    eprint!("\rffinspect: decoding {pct:5.1}%  ");
                    let _ = std::io::stderr().flush();
                }
            });
            if show_progress {
                eprint!("\r\x1b[2K");
            }
            (raw, pk.join().expect("packet thread panicked"))
        });
        let raw = raw?;
        let packets = packets.unwrap_or_else(|e| {
            st.say(format!(
                "warning: packet scan failed, bitrate unavailable ({e:#})"
            ));
            Vec::new()
        });
        st.phase("analysis", t);

        let t = Instant::now();
        let frames = analysis::build_frames(
            raw,
            &packets,
            &analysis::FrameContext {
                mode: args.motion_mode,
                start_time,
                fps: vs.fps,
                me_size,
                src_width: vs.width,
            },
        );
        if frames.is_empty() {
            st.say("warning: no video frames decoded in the analysis window");
        } else if let Some(s) = args.start {
            let late = frames[0].t - s;
            if late > 0.5 {
                st.say(format!(
                    "warning: first decoded frame is at {:.3}s, {late:.2}s after --start \
                     (demuxer seek landed late)",
                    frames[0].t
                ));
            }
        }
        gop = analysis::gop_stats(&frames);
        let (p50, p90, max) = analysis::motion_summary(&frames);
        motion.p50 = p50;
        motion.p90 = p90;
        motion.max = max;
        motion.series = analysis::series(&frames, args.max_points as usize);
        scenes = analysis::scenes(&frames, args.scene_threshold);
        frame_sizes = analysis::frame_sizes(&frames, args.max_points as usize);
        st.phase("reduce", t);
        st.say(format!(
            "{} frames, {} scene cut(s), motion p50 {} / p90 {} {}",
            frames.len(),
            scenes.len().saturating_sub(1),
            motion.p50,
            motion.p90,
            motion.unit
        ));

        if args.thumbs && !scenes.is_empty() {
            st.say(format!("extracting {} thumbnail(s)", scenes.len()));
            let t = Instant::now();
            extract_thumbs(
                &tools,
                &ff_input,
                vs.index,
                args.thumb_width,
                jobs,
                &mut scenes,
                &st,
            );
            st.phase("thumbnails", t);
        }
    } else {
        st.say("warning: no video stream found; skipping GOP, motion and scene analysis");
    }

    let audio = audio_job.and_then(|(idx, t0, dt, handle)| {
        let t = Instant::now();
        let res = handle.join().expect("audio thread panicked");
        st.phase("audio", t);
        match res {
            Ok((min, max, rms)) if !min.is_empty() => Some(AudioWave {
                stream_index: idx,
                t0_s: analysis::round(t0, 4),
                dt_s: dt,
                min,
                max,
                rms,
            }),
            Ok(_) => None,
            Err(e) => {
                st.say(format!("warning: waveform unavailable ({e:#})"));
                None
            }
        }
    });

    let report = Report {
        tool: ToolInfo {
            name: "ffinspect".into(),
            version: VERSION.into(),
            ffmpeg_version,
            ffprobe_version,
        },
        file,
        streams,
        gop,
        motion,
        scenes,
        frame_sizes,
        audio,
    };

    // ---- outputs ------------------------------------------------------------
    let t = Instant::now();
    if let Some(json_path) = &args.json {
        let json = serde_json::to_string_pretty(&report).context("serializing JSON")?;
        std::fs::write(json_path, json + "\n")
            .with_context(|| format!("writing {}", json_path.display()))?;
        st.say(format!("wrote {}", json_path.display()));
    }
    let html = report::render_html(&report)?;
    std::fs::write(&output, html).with_context(|| format!("writing {}", output.display()))?;
    st.phase("write", t);
    st.say(format!("wrote {}", output.display()));

    if args.open {
        if let Err(e) = open_in_browser(&output) {
            st.say(format!("warning: could not open browser: {e:#}"));
        }
    }
    Ok(())
}

fn extract_thumbs(
    tools: &Tools,
    input: &str,
    stream_index: u32,
    width: u32,
    jobs: usize,
    scenes: &mut [Scene],
    st: &Status,
) {
    let times: Vec<f64> = scenes
        .iter()
        .map(|s| s.start_s + (s.duration_s * 0.5).clamp(0.0, 1.0))
        .collect();
    let results: Mutex<Vec<Option<String>>> = Mutex::new(vec![None; times.len()]);
    let next = AtomicUsize::new(0);
    std::thread::scope(|sc| {
        for _ in 0..jobs.clamp(1, times.len()) {
            sc.spawn(|| {
                loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    if i >= times.len() {
                        break;
                    }
                    match tools.thumbnail(input, stream_index, times[i], width) {
                        Ok(jpg) => {
                            let uri = format!("data:image/jpeg;base64,{}", report::base64(&jpg));
                            results.lock().unwrap()[i] = Some(uri);
                        }
                        Err(e) => st.say(format!("warning: scene {}: {e:#}", i + 1)),
                    }
                }
            });
        }
    });
    for (s, uri) in scenes.iter_mut().zip(results.into_inner().unwrap()) {
        s.thumb_data_uri = uri;
    }
}

/// Downscaled, even-sized geometry used by mestimate (<= 320 px wide).
fn me_geometry(w: u32, h: u32) -> (u32, u32) {
    if w == 0 || h == 0 {
        return (320, 180);
    }
    let tw = w.clamp(32, 320) & !1;
    let th = ((tw as f64 * h as f64 / w as f64 / 2.0).round() as u32 * 2).max(32);
    (tw, th)
}

fn stream_info(s: &Value) -> StreamInfo {
    let kind = match s["codec_type"].as_str().unwrap_or("") {
        k @ ("video" | "audio" | "subtitle") => k.to_string(),
        _ => "other".to_string(),
    };
    let fps = [&s["avg_frame_rate"], &s["r_frame_rate"]]
        .into_iter()
        .filter_map(|v| v.as_str().and_then(parse_ratio))
        .find(|f| *f > 0.0)
        .unwrap_or(0.0);
    let bitrate = num(&s["bit_rate"])
        .or_else(|| num(&s["tags"]["BPS"]))
        .or_else(|| num(&s["tags"]["BPS-eng"]))
        .unwrap_or(0.0);
    StreamInfo {
        index: s["index"].as_u64().unwrap_or(0) as u32,
        codec: [&s["codec_name"], &s["codec_tag_string"]]
            .into_iter()
            .map(str_of)
            .find(|c| !c.is_empty() && !c.starts_with('['))
            .unwrap_or_default(),
        profile: str_of(&s["profile"]),
        pix_fmt: str_of(&s["pix_fmt"]),
        width: s["width"].as_u64().unwrap_or(0) as u32,
        height: s["height"].as_u64().unwrap_or(0) as u32,
        fps: if kind == "video" {
            analysis::round(fps, 3)
        } else {
            0.0
        },
        sample_rate_hz: num(&s["sample_rate"]).unwrap_or(0.0) as u32,
        channels: s["channels"].as_u64().unwrap_or(0) as u32,
        bitrate_bps: bitrate as u64,
        kind,
    }
}

fn parse_ratio(s: &str) -> Option<f64> {
    let (n, d) = s.split_once('/')?;
    let (n, d): (f64, f64) = (n.parse().ok()?, d.parse().ok()?);
    (d != 0.0).then(|| n / d)
}

/// ffprobe emits most numbers as strings.
fn num(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
    .filter(|x| x.is_finite())
}

fn str_of(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn input_name(input: &str, url: bool) -> String {
    if url {
        let rest = input.split_once("://").map(|x| x.1).unwrap_or(input);
        let path = rest.split(['?', '#']).next().unwrap_or(rest);
        let seg = path.trim_end_matches('/').rsplit('/').next().unwrap_or("");
        if seg.is_empty() || !path.contains('/') {
            "stream".into()
        } else {
            seg.to_string()
        }
    } else {
        Path::new(input)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| input.to_string())
    }
}

fn stem_of(name: &str) -> String {
    let stem = Path::new(name)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let clean: String = stem
        .chars()
        .map(|c| {
            if c.is_control() || "/\\:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    if clean.is_empty() {
        "stream".into()
    } else {
        clean
    }
}

fn open_in_browser(path: &Path) -> Result<()> {
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(&path);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", "start", ""]).arg(&path);
        c
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(&path);
        c
    };
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .context("spawning system opener")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(
            input_name("https://ex.com/a/b/clip.m3u8?x=1", true),
            "clip.m3u8"
        );
        assert_eq!(input_name("rtmp://host", true), "stream");
        assert_eq!(stem_of("clip.m3u8"), "clip");
        assert_eq!(input_name("/x/y/movie.mkv", false), "movie.mkv");
        assert_eq!(me_geometry(1920, 1080), (320, 180));
        assert_eq!(me_geometry(640, 360), (320, 180));
    }

    #[test]
    fn mode_names() {
        use crate::cli::MotionMode;
        use clap::ValueEnum;
        let names: Vec<_> = MotionMode::value_variants()
            .iter()
            .map(|v| v.to_possible_value().unwrap().get_name().to_string())
            .collect();
        assert_eq!(names, ["fast", "blockstats", "mestimate"]);
    }
}
