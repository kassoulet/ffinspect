use std::path::PathBuf;

use clap::{Parser, ValueEnum};
use serde::Serialize;

/// Inspect codecs, GOP structure, motion and scene cuts of a media file and
/// render a single self-contained HTML report.
#[derive(Parser, Debug)]
#[command(name = "ffinspect", disable_version_flag = true)]
pub struct Args {
    /// Input media file path or stream URL
    #[arg(value_name = "INPUT", required_unless_present = "version")]
    pub input: Option<String>,

    /// Output HTML path [default: <input_stem>.ffinspect.html]
    #[arg(short = 'o', long, value_name = "PATH")]
    pub output: Option<PathBuf>,

    /// Also write the raw normalized telemetry JSON to this path
    #[arg(long, value_name = "PATH")]
    pub json: Option<PathBuf>,

    /// Open the generated HTML report in the system browser on success
    #[arg(long)]
    pub open: bool,

    /// Start timestamp (<seconds> or HH:MM:SS[.ms])
    #[arg(short = 's', long, value_name = "TIME", value_parser = parse_time)]
    pub start: Option<f64>,

    /// Analysis window duration (<seconds> or HH:MM:SS[.ms])
    #[arg(short = 'd', long, value_name = "TIME", value_parser = parse_duration)]
    pub duration: Option<f64>,

    /// Scene change score threshold (0..1)
    #[arg(long, value_name = "FLOAT", default_value_t = 0.35, value_parser = parse_threshold)]
    pub scene_threshold: f64,

    /// Motion metric
    #[arg(long, value_name = "MODE", value_enum, default_value_t = MotionMode::Fast)]
    pub motion_mode: MotionMode,

    /// Target maximum plotted time-series samples
    #[arg(long, value_name = "N", default_value_t = 2000,
          value_parser = clap::value_parser!(u32).range(2..))]
    pub max_points: u32,

    /// Embed base64 JPEG thumbnails for detected scenes
    #[arg(long)]
    pub thumbs: bool,

    /// Thumbnail width in pixels when --thumbs is enabled
    #[arg(long, value_name = "PX", default_value_t = 160,
          value_parser = clap::value_parser!(u32).range(16..=3840))]
    pub thumb_width: u32,

    /// Worker thread count (0 = automatic)
    #[arg(short = 'j', long, value_name = "N", default_value_t = 0)]
    pub jobs: usize,

    /// Suppress non-error stderr status output
    #[arg(short = 'q', long, conflicts_with = "verbose")]
    pub quiet: bool,

    /// Print invoked ffmpeg/ffprobe commands and phase durations
    #[arg(short = 'v', long)]
    pub verbose: bool,

    /// Print ffinspect version and detected ffmpeg/ffprobe versions
    #[arg(short = 'V', long)]
    pub version: bool,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, ValueEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MotionMode {
    /// Mean absolute frame difference (scdet MAFD), cheapest
    Fast,
    /// Frame difference of ~16x16 block means (noise-robust)
    Blockstats,
    /// Block motion estimation (mestimate), mean vector length
    Mestimate,
}

/// Parse `<seconds>` or `[[HH:]MM:]SS[.ms]` into seconds.
pub fn parse_time(s: &str) -> Result<f64, String> {
    let s = s.trim();
    let bad = || format!("invalid time `{s}` (expected <seconds> or HH:MM:SS[.ms])");
    if s.is_empty() {
        return Err(bad());
    }
    let is_num = |p: &str, frac: bool| {
        !p.is_empty()
            && p.chars().all(|c| c.is_ascii_digit() || (frac && c == '.'))
            && p.chars().filter(|&c| c == '.').count() <= 1
            && p != "."
    };
    let v = if s.contains(':') {
        let parts: Vec<&str> = s.split(':').collect();
        if parts.len() > 3 {
            return Err(bad());
        }
        let mut total = 0.0;
        for (i, p) in parts.iter().enumerate() {
            let last = i == parts.len() - 1;
            if !is_num(p, last) {
                return Err(bad());
            }
            let x: f64 = p.parse().map_err(|_| bad())?;
            // minutes and seconds fields must be < 60 (leading field is unbounded)
            if i > 0 && x >= 60.0 {
                return Err(bad());
            }
            total = total * 60.0 + x;
        }
        total
    } else {
        if !is_num(s, true) {
            return Err(bad());
        }
        s.parse::<f64>().map_err(|_| bad())?
    };
    if !v.is_finite() || v < 0.0 {
        return Err(bad());
    }
    Ok(v)
}

fn parse_duration(s: &str) -> Result<f64, String> {
    let v = parse_time(s)?;
    if v <= 0.0 {
        return Err("duration must be greater than zero".into());
    }
    Ok(v)
}

fn parse_threshold(s: &str) -> Result<f64, String> {
    let v: f64 = s
        .trim()
        .parse()
        .map_err(|_| format!("invalid number `{s}`"))?;
    if !(0.0..=1.0).contains(&v) {
        return Err("scene threshold must be within 0..1".into());
    }
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times() {
        assert_eq!(parse_time("12").unwrap(), 12.0);
        assert_eq!(parse_time("12.5").unwrap(), 12.5);
        assert_eq!(parse_time("01:02:03.250").unwrap(), 3723.25);
        assert_eq!(parse_time("2:03").unwrap(), 123.0);
        assert_eq!(parse_time("100:00:00").unwrap(), 360000.0);
        for bad in [
            "", "-1", "abc", "1:60", "1:2:3:4", "inf", "nan", "1e3", "1:", ":5", ".",
        ] {
            assert!(parse_time(bad).is_err(), "{bad}");
        }
        assert!(parse_duration("0").is_err());
    }
}
