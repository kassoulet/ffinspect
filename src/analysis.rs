//! Turn raw per-frame telemetry into GOP stats, a motion series and scenes.

use crate::cli::MotionMode;
use crate::ffmpeg::RawFrame;
use crate::model::{FrameSize, GopStats, Scene, SeriesPoint};

#[derive(Debug, Clone)]
pub struct Frame {
    /// Seconds from file start.
    pub t: f64,
    /// Display duration in seconds.
    pub dur: f64,
    pub key: bool,
    pub pict: char,
    pub motion: f64,
    /// Scene-change score, 0..1.
    pub score: f64,
    pub bits: Option<u64>,
}

pub struct FrameContext {
    pub mode: MotionMode,
    /// Container start_time, subtracted from every timestamp.
    pub start_time: f64,
    /// Nominal frame rate (fallback for durations).
    pub fps: f64,
    /// mestimate analysis geometry and source width.
    pub me_size: (u32, u32),
    pub src_width: u32,
}

pub fn motion_unit(mode: MotionMode) -> &'static str {
    match mode {
        MotionMode::Fast => "% MAFD",
        MotionMode::Blockstats => "Δ block mean (8-bit)",
        MotionMode::Mestimate => "px/frame (MV, approx.)",
    }
}

pub fn build_frames(raw: Vec<RawFrame>, packets: &[(f64, u64)], ctx: &FrameContext) -> Vec<Frame> {
    let nominal = if ctx.fps > 0.0 {
        1.0 / ctx.fps
    } else {
        1.0 / 25.0
    };
    let (mw, mh) = ctx.me_size;
    let n_vec = ((mw / 16) * (mh / 16)).max(1) as f64;
    let me_scale = if mw > 0 {
        ctx.src_width.max(1) as f64 / mw as f64
    } else {
        1.0
    };

    let mut frames: Vec<Frame> = Vec::with_capacity(raw.len());
    for (i, r) in raw.into_iter().enumerate() {
        let t = match r.pts_time {
            Some(t) => t - ctx.start_time,
            None => frames
                .last()
                .map(|f: &Frame| f.t + nominal)
                .unwrap_or(i as f64 * nominal),
        };
        let g = |k: &str| r.md.get(k).copied();
        let motion = match ctx.mode {
            MotionMode::Fast => g("lavfi.scd.mafd"),
            MotionMode::Blockstats => g("lavfi.signalstats.YDIF"),
            MotionMode::Mestimate => g("lavfi.signalstats.YAVG").map(|yavg| {
                // codecview draws every forward vector onto a black luma plane;
                // the total "ink" per vector maps back to a vector length.
                let ink_per_vec = yavg * mw as f64 * mh as f64 / n_vec;
                ink_to_px(ink_per_vec) * me_scale
            }),
        }
        .unwrap_or(0.0);
        let score = g("lavfi.scene_score").unwrap_or(0.0).clamp(0.0, 1.0);
        frames.push(Frame {
            t,
            dur: nominal,
            key: r.key,
            pict: r.pict,
            motion,
            score,
            bits: None,
        });
    }
    frames.sort_by(|a, b| a.t.total_cmp(&b.t));

    // Durations from successive timestamps; last frame takes the median.
    let mut deltas: Vec<f64> = frames
        .windows(2)
        .map(|w| w[1].t - w[0].t)
        .filter(|d| *d > 0.0)
        .collect();
    deltas.sort_by(f64::total_cmp);
    let median = deltas.get(deltas.len() / 2).copied().unwrap_or(nominal);
    for i in 0..frames.len() {
        let d = frames
            .get(i + 1)
            .map(|n| n.t - frames[i].t)
            .unwrap_or(median);
        frames[i].dur = if d > 0.0 { d } else { median };
    }

    // Attach packet sizes by nearest presentation timestamp.
    let mut pk: Vec<(f64, u64)> = packets
        .iter()
        .map(|&(t, s)| (t - ctx.start_time, s))
        .collect();
    pk.sort_by(|a, b| a.0.total_cmp(&b.0));
    if !pk.is_empty() {
        for f in frames.iter_mut() {
            let i = pk.partition_point(|p| p.0 < f.t);
            let best = [i.checked_sub(1), Some(i)]
                .into_iter()
                .flatten()
                .filter(|&j| j < pk.len())
                .min_by(|&a, &b| (pk[a].0 - f.t).abs().total_cmp(&(pk[b].0 - f.t).abs()));
            if let Some(j) = best {
                if (pk[j].0 - f.t).abs() <= f.dur * 0.5 {
                    f.bits = Some(pk[j].1 * 8);
                }
            }
        }
    }
    frames
}

/// Average codecview ink (luma level sum) per 16x16 block vector versus true
/// motion in px/frame, measured on uniformly scrolled `testsrc` (ffmpeg 7.1).
/// A zero vector still draws a dot (200); arrow heads appear above ~3 px.
const ME_CALIBRATION: [(f64, f64); 5] = [
    (200.0, 0.0),
    (335.0, 1.0),
    (470.0, 2.0),
    (905.0, 4.0),
    (1060.0, 6.0),
];

fn ink_to_px(ink: f64) -> f64 {
    let c = &ME_CALIBRATION;
    if ink <= c[0].0 {
        return 0.0;
    }
    for w in c.windows(2) {
        let ((i0, p0), (i1, p1)) = (w[0], w[1]);
        if ink <= i1 {
            return p0 + (ink - i0) / (i1 - i0) * (p1 - p0);
        }
    }
    let ((i0, p0), (i1, p1)) = (c[c.len() - 2], c[c.len() - 1]);
    p1 + (ink - i1) * (p1 - p0) / (i1 - i0)
}

pub fn gop_stats(frames: &[Frame]) -> GopStats {
    let mut g = GopStats::default();
    for f in frames {
        match f.pict {
            'I' | 'i' => g.i_frames += 1,
            'P' | 'p' | 'S' => g.p_frames += 1,
            'B' | 'b' => g.b_frames += 1,
            _ => {}
        }
    }
    let keys: Vec<usize> = frames
        .iter()
        .enumerate()
        .filter(|(_, f)| f.key)
        .map(|(i, _)| i)
        .collect();
    // Complete GOPs only: keyframe to next keyframe.
    let mut lens: Vec<u64> = keys.windows(2).map(|w| (w[1] - w[0]) as u64).collect();
    if lens.is_empty() && !frames.is_empty() {
        // Zero or one keyframe in the window: one open-ended GOP.
        lens.push((frames.len() - keys.first().copied().unwrap_or(0)) as u64);
    }
    if !lens.is_empty() {
        g.min_gop_frames = *lens.iter().min().unwrap();
        g.max_gop_frames = *lens.iter().max().unwrap();
        g.avg_gop_frames = round(lens.iter().sum::<u64>() as f64 / lens.len() as f64, 3);
    }
    g
}

/// Linear-interpolated percentile of an ascending slice.
pub fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let pos = p.clamp(0.0, 1.0) * (sorted.len() - 1) as f64;
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo as f64)
}

pub fn motion_summary(frames: &[Frame]) -> (f64, f64, f64) {
    let mut v: Vec<f64> = frames.iter().map(|f| f.motion).collect();
    v.sort_by(f64::total_cmp);
    (
        round(percentile(&v, 0.5), 4),
        round(percentile(&v, 0.9), 4),
        round(v.last().copied().unwrap_or(0.0), 4),
    )
}

/// Bucket frames down to at most `max_points` samples.
pub fn series(frames: &[Frame], max_points: usize) -> Vec<SeriesPoint> {
    if frames.is_empty() {
        return Vec::new();
    }
    let bucket = frames.len().div_ceil(max_points.max(1)).max(1);
    frames
        .chunks(bucket)
        .map(|c| {
            let value = c.iter().map(|f| f.motion).sum::<f64>() / c.len() as f64;
            let pict = if c.len() == 1 {
                c[0].pict
            } else if c.iter().any(|f| f.pict == 'I') {
                'I'
            } else {
                let count = |p| c.iter().filter(|f| f.pict == p).count();
                ['P', 'B', '?']
                    .into_iter()
                    .max_by_key(|&p| count(p))
                    .unwrap()
            };
            let pict = if matches!(pict, 'I' | 'P' | 'B') {
                pict
            } else {
                '?'
            };
            let span: f64 = c.iter().map(|f| f.dur).sum();
            let bits: u64 = c.iter().filter_map(|f| f.bits).sum();
            let kbps = if span > 0.0 {
                bits as f64 / span / 1000.0
            } else {
                0.0
            };
            SeriesPoint {
                t_s: round(c[0].t, 4),
                value: round(value, 4),
                pict_type: pict.to_string(),
                bitrate_kbps: round(kbps, 1),
            }
        })
        .collect()
}

/// Per-frame compressed sizes; when downsampled each bucket keeps its largest
/// frame so I-frame spikes survive.
pub fn frame_sizes(frames: &[Frame], max_points: usize) -> Vec<FrameSize> {
    let sized: Vec<&Frame> = frames.iter().filter(|f| f.bits.is_some()).collect();
    if sized.is_empty() {
        return Vec::new();
    }
    let bucket = sized.len().div_ceil(max_points.max(1)).max(1);
    sized
        .chunks(bucket)
        .map(|c| {
            let f = c.iter().max_by_key(|f| f.bits.unwrap_or(0)).unwrap();
            let pict = if matches!(f.pict, 'I' | 'P' | 'B') {
                f.pict
            } else {
                '?'
            };
            FrameSize {
                t_s: round(f.t, 4),
                bytes: f.bits.unwrap_or(0) / 8,
                pict_type: pict.to_string(),
            }
        })
        .collect()
}

/// Split the analysed window into scenes at frames whose score >= threshold.
pub fn scenes(frames: &[Frame], threshold: f64) -> Vec<Scene> {
    let Some(last) = frames.last() else {
        return Vec::new();
    };
    let window_end = last.t + last.dur;

    // (frame index where the scene starts, cut score)
    let mut starts: Vec<(usize, f64)> = vec![(0, 0.0)];
    for (i, f) in frames.iter().enumerate().skip(1) {
        if f.score > 0.0 && f.score >= threshold {
            starts.push((i, f.score));
        }
    }

    starts
        .iter()
        .enumerate()
        .map(|(n, &(si, score))| {
            let ei = starts.get(n + 1).map(|s| s.0).unwrap_or(frames.len());
            let start_s = frames[si].t;
            let end_s = if ei < frames.len() {
                frames[ei].t
            } else {
                window_end
            };
            // The cut frame's own difference spike belongs to the transition,
            // not the scene content.
            let body = if n > 0 && ei - si > 1 {
                &frames[si + 1..ei]
            } else {
                &frames[si..ei]
            };
            let mean = body.iter().map(|f| f.motion).sum::<f64>() / body.len().max(1) as f64;
            let peak = body.iter().map(|f| f.motion).fold(0.0, f64::max);
            Scene {
                index: n as u32 + 1,
                start_s: round(start_s, 4),
                end_s: round(end_s, 4),
                duration_s: round(end_s - start_s, 4),
                score: round(score, 4),
                mean_motion: round(mean, 4),
                peak_motion: round(peak, 4),
                thumb_data_uri: None,
            }
        })
        .collect()
}

pub fn round(x: f64, digits: i32) -> f64 {
    if !x.is_finite() {
        return 0.0;
    }
    let m = 10f64.powi(digits);
    (x * m).round() / m
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fr(t: f64, key: bool, pict: char, motion: f64, score: f64) -> Frame {
        Frame {
            t,
            dur: 0.04,
            key,
            pict,
            motion,
            score,
            bits: Some(8000),
        }
    }

    #[test]
    fn gop_and_scenes() {
        let mut f = Vec::new();
        for i in 0..100 {
            let key = i % 25 == 0;
            let pict = if key {
                'I'
            } else if i % 3 == 0 {
                'P'
            } else {
                'B'
            };
            let score = if i == 40 || i == 70 { 0.9 } else { 0.01 };
            f.push(fr(
                i as f64 * 0.04,
                key,
                pict,
                if i == 40 { 50.0 } else { 1.0 },
                score,
            ));
        }
        let g = gop_stats(&f);
        assert_eq!(g.i_frames, 4);
        assert_eq!((g.min_gop_frames, g.max_gop_frames), (25, 25));
        let s = scenes(&f, 0.35);
        assert_eq!(s.len(), 3);
        assert!((s[1].start_s - 1.6).abs() < 1e-9);
        assert!((s[2].end_s - 4.0).abs() < 1e-9);
        assert_eq!(s[1].peak_motion, 1.0); // cut spike excluded
        let fs = frame_sizes(&f, 30);
        assert!(fs.len() <= 30 && fs[0].bytes == 1000);
        let ser = series(&f, 30);
        assert!(ser.len() <= 30);
        assert!((ser[0].bitrate_kbps - 200.0).abs() < 1e-6);
    }

    #[test]
    fn me_calibration() {
        assert_eq!(ink_to_px(100.0), 0.0);
        assert_eq!(ink_to_px(200.0), 0.0);
        assert!((ink_to_px(470.0) - 2.0).abs() < 1e-9);
        assert!(ink_to_px(1215.0) > 6.0);
    }

    #[test]
    fn pct() {
        let v = [1.0, 2.0, 3.0, 4.0];
        assert_eq!(percentile(&v, 0.5), 2.5);
        assert_eq!(percentile(&v, 1.0), 4.0);
    }
}
