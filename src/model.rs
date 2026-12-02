//! Normalized telemetry schema, serialized as the report's JSON payload.

use serde::Serialize;

use crate::cli::MotionMode;

#[derive(Serialize, Debug, Clone)]
pub struct Report {
    pub tool: ToolInfo,
    pub file: FileInfo,
    pub streams: Vec<StreamInfo>,
    pub gop: GopStats,
    pub motion: Motion,
    pub scenes: Vec<Scene>,
    /// Extension: per-frame compressed size (bucket peaks when downsampled).
    pub frame_sizes: Vec<FrameSize>,
    /// Extension: waveform peaks of the first audio stream.
    pub audio: Option<AudioWave>,
}

#[derive(Serialize, Debug, Clone)]
pub struct ToolInfo {
    pub name: String,
    pub version: String,
    pub ffmpeg_version: String,
    pub ffprobe_version: String,
}

#[derive(Serialize, Debug, Clone, Default)]
pub struct FileInfo {
    pub path: String,
    pub name: String,
    pub size_bytes: u64,
    pub container: String,
    pub duration_s: f64,
    pub bitrate_bps: u64,
}

#[derive(Serialize, Debug, Clone, Default)]
pub struct StreamInfo {
    pub index: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub codec: String,
    pub profile: String,
    pub pix_fmt: String,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub sample_rate_hz: u32,
    pub channels: u32,
    pub bitrate_bps: u64,
}

#[derive(Serialize, Debug, Clone, Default)]
pub struct GopStats {
    pub i_frames: u64,
    pub p_frames: u64,
    pub b_frames: u64,
    pub avg_gop_frames: f64,
    pub min_gop_frames: u64,
    pub max_gop_frames: u64,
}

#[derive(Serialize, Debug, Clone)]
pub struct Motion {
    pub mode: MotionMode,
    pub unit: String,
    pub p50: f64,
    pub p90: f64,
    pub max: f64,
    pub series: Vec<SeriesPoint>,
}

#[derive(Serialize, Debug, Clone)]
pub struct SeriesPoint {
    pub t_s: f64,
    pub value: f64,
    pub pict_type: String,
    pub bitrate_kbps: f64,
}

#[derive(Serialize, Debug, Clone)]
pub struct Scene {
    pub index: u32,
    pub start_s: f64,
    pub end_s: f64,
    pub duration_s: f64,
    pub score: f64,
    pub mean_motion: f64,
    pub peak_motion: f64,
    pub thumb_data_uri: Option<String>,
}

#[derive(Serialize, Debug, Clone)]
pub struct FrameSize {
    pub t_s: f64,
    pub bytes: u64,
    pub pict_type: String,
}

/// Waveform envelope: bucket `i` covers `[t0_s + i*dt_s, t0_s + (i+1)*dt_s)`.
/// Values are normalized to -1..1 (full scale).
#[derive(Serialize, Debug, Clone)]
pub struct AudioWave {
    pub stream_index: u32,
    pub t0_s: f64,
    pub dt_s: f64,
    pub min: Vec<f32>,
    pub max: Vec<f32>,
    pub rms: Vec<f32>,
}
