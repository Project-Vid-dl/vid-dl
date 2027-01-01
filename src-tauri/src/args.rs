use std::{
    collections::HashMap,
    io::{BufRead, BufReader},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex, OnceLock,
    },
};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use tauri::Emitter;

use tauri::State;

#[cfg(target_os = "windows")]
const YTDLP_EXECUTABLE: &str = "yt-dlp.exe";
#[cfg(not(target_os = "windows"))]
const YTDLP_EXECUTABLE: &str = "yt-dlp";
#[cfg(target_os = "windows")]
const FFMPEG_EXECUTABLE: &str = "ffmpeg.exe";
#[cfg(not(target_os = "windows"))]
const FFMPEG_EXECUTABLE: &str = "ffmpeg";
#[cfg(target_os = "windows")]
const FFPROBE_EXECUTABLE: &str = "ffprobe.exe";
#[cfg(not(target_os = "windows"))]
const FFPROBE_EXECUTABLE: &str = "ffprobe";
#[cfg(target_os = "windows")]
const ARIA2C_EXECUTABLE: &str = "aria2c.exe";
#[cfg(not(target_os = "windows"))]
const ARIA2C_EXECUTABLE: &str = "aria2c";
#[cfg(target_os = "windows")]
const DENO_EXECUTABLE: &str = "deno.exe";
#[cfg(not(target_os = "windows"))]
const DENO_EXECUTABLE: &str = "deno";

// ─────────────────────────────────────────────
// SHARED PROCESS STATE
// ─────────────────────────────────────────────

#[derive(Clone, serde::Serialize)]
pub struct StreamProgress {
    pub percent: f64,
    pub speed: String,
    pub eta: String,
    pub bytes: u64,
}

#[derive(Clone, serde::Serialize)]
pub struct DownloadStatus {
    pub status: String,
    pub phase: String,
    pub video: StreamProgress,
    pub audio: StreamProgress,
    pub merge_progress: f64,
    pub overall_progress: f64,
    pub progress: String,
    pub percent: f64,
    pub progress_known: bool,
    pub speed: String,
    pub eta: String,
    pub filesize: String,
    pub bytes_downloaded: u64,
    pub total_bytes: u64,
    pub multi_stream: bool,
    pub error: String,
    pub error_raw: String,
    pub output_filename: String,
    pub output_path: String,
    pub completed_files: Vec<CompletedOutput>,
    pub merge_start_ms: u64,
    pub expected_video_bytes: u64,
    pub expected_audio_bytes: u64,
    pub estimated_total_bytes: u64,
    pub log: Vec<String>,
}

#[derive(Clone, serde::Serialize)]
pub struct CompletedOutput {
    pub output_filename: String,
    pub output_path: String,
    pub bytes: u64,
}

pub fn recalc_overall(item: &mut DownloadStatus) {
    if item.status == "done" {
        item.overall_progress = 100.0;
        item.percent = 100.0;
        item.progress = "100%".into();
        item.progress_known = true;
        return;
    }

    let v = if item.video.percent.is_finite() {
        item.video.percent.clamp(0.0, 100.0)
    } else {
        0.0
    };
    let a = if item.audio.percent.is_finite() {
        item.audio.percent.clamp(0.0, 100.0)
    } else {
        0.0
    };

    let expected_stream_total = item
        .expected_video_bytes
        .saturating_add(item.expected_audio_bytes);
    if expected_stream_total > 0 {
        let progress_bytes = |stream: &StreamProgress, expected_bytes: u64, percent: f64| {
            let reported_bytes = stream.bytes.min(expected_bytes);
            let percent_bytes = (expected_bytes as f64 * percent / 100.0) as u64;
            reported_bytes.max(percent_bytes)
        };
        let downloaded = progress_bytes(&item.video, item.expected_video_bytes, v)
            .saturating_add(progress_bytes(&item.audio, item.expected_audio_bytes, a));
        item.overall_progress =
            (downloaded as f64 / expected_stream_total as f64 * 100.0).clamp(0.0, 100.0);
    } else if item.multi_stream {
        let active_streams = [
            (v, item.video.bytes > 0 || v > 0.0),
            (a, item.audio.bytes > 0 || a > 0.0),
        ];
        let (progress_sum, stream_count) = active_streams
            .into_iter()
            .filter(|(_, active)| *active)
            .fold((0.0, 0), |(sum, count), (progress, _)| {
                (sum + progress, count + 1)
            });
        item.overall_progress = if stream_count > 0 {
            (progress_sum / stream_count as f64).clamp(0.0, 100.0)
        } else {
            0.0
        };
    } else if v > 0.0 {
        item.overall_progress = v.clamp(0.0, 100.0);
    } else if a > 0.0 {
        item.overall_progress = a.clamp(0.0, 100.0);
    } else {
        item.overall_progress = 0.0;
    }
    item.percent = item.overall_progress;
    item.progress = format!("{:.1}%", item.overall_progress);
}

#[cfg(test)]
mod progress_tests {
    use super::{
        parse_size_to_bytes, recalc_overall, update_download_progress_line, DownloadStatus,
        ProcessMap, StreamProgress,
    };
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
    };

    fn empty_status(estimated_total_bytes: u64) -> DownloadStatus {
        let empty_stream = StreamProgress {
            percent: 0.0,
            speed: "-".into(),
            eta: "-".into(),
            bytes: 0,
        };
        DownloadStatus {
            status: "downloading".into(),
            phase: "downloading".into(),
            video: empty_stream.clone(),
            audio: empty_stream,
            merge_progress: 0.0,
            overall_progress: 0.0,
            progress: "-".into(),
            percent: 0.0,
            progress_known: false,
            speed: "-".into(),
            eta: "-".into(),
            filesize: "-".into(),
            bytes_downloaded: 0,
            total_bytes: 0,
            multi_stream: false,
            error: String::new(),
            error_raw: String::new(),
            output_filename: String::new(),
            output_path: String::new(),
            completed_files: Vec::new(),
            merge_start_ms: 0,
            expected_video_bytes: 0,
            expected_audio_bytes: 0,
            estimated_total_bytes,
            log: Vec::new(),
        }
    }

    #[test]
    fn progress_line_updates_downloaded_bytes_speed_and_eta() {
        let status = empty_status(10 * 1024 * 1024);
        let state: ProcessMap =
            Arc::new(Mutex::new(HashMap::from([("download-1".into(), status)])));

        update_download_progress_line(
            "[download]  25.0% of 10.00MiB at 2.00MiB/s ETA 00:03",
            "video",
            "download-1",
            &state,
        );

        let map = state.lock().unwrap();
        let item = map.get("download-1").unwrap();
        assert_eq!(item.video.bytes, 2_621_440);
        assert_eq!(item.bytes_downloaded, 2_621_440);
        assert_eq!(item.speed, "2.00MiB/s");
        assert_eq!(item.eta, "00:03");
        assert_eq!(item.percent, 25.0);
    }

    #[test]
    fn parses_approximate_totals_without_losing_progress() {
        let state: ProcessMap = Arc::new(Mutex::new(HashMap::from([(
            "download-approx".into(),
            empty_status(0),
        )])));

        update_download_progress_line(
            "[download] 25.0% of ~10.00MiB at 2.00MiB/s ETA 00:03",
            "video",
            "download-approx",
            &state,
        );

        let map = state.lock().unwrap();
        let item = map.get("download-approx").unwrap();
        assert_eq!(item.video.bytes, 2_621_440);
        assert_eq!(item.bytes_downloaded, 2_621_440);
        assert_eq!(item.video.percent, 25.0);
        assert_eq!(item.speed, "2.00MiB/s");
        assert_eq!(item.eta, "00:03");
    }

    #[test]
    fn parses_ytdlp_approximate_totals_with_separated_tilde() {
        let mut status = empty_status(0);
        status.expected_video_bytes = 3_870_000;
        status.expected_audio_bytes = 3_870_000;
        let state: ProcessMap = Arc::new(Mutex::new(HashMap::from([(
            "download-spaced-approx".into(),
            status,
        )])));

        update_download_progress_line(
            "[download]  27.3% of ~  75.58MiB at 2.84MiB/s ETA 00:20 (frag 11/45)",
            "video",
            "download-spaced-approx",
            &state,
        );

        let map = state.lock().unwrap();
        let item = map.get("download-spaced-approx").unwrap();
        let video_total = parse_size_to_bytes("75.58MiB");
        assert_eq!(item.expected_video_bytes, video_total);
        assert_eq!(item.video.bytes, (video_total as f64 * 27.3 / 100.0) as u64);
        assert_eq!(
            item.estimated_total_bytes,
            video_total + item.expected_audio_bytes
        );
        assert_eq!(item.video.percent, 27.3);
        assert!(item.overall_progress > 0.0);
    }

    #[test]
    fn reports_bytes_speed_and_eta_when_total_size_is_unknown() {
        let state: ProcessMap = Arc::new(Mutex::new(HashMap::from([(
            "download-unknown-size".into(),
            empty_status(0),
        )])));

        update_download_progress_line(
            "[download] 1.25MiB at 512.00KiB/s ETA Unknown",
            "video",
            "download-unknown-size",
            &state,
        );

        let map = state.lock().unwrap();
        let item = map.get("download-unknown-size").unwrap();
        assert_eq!(item.video.bytes, 1_310_720);
        assert_eq!(item.bytes_downloaded, 1_310_720);
        assert_eq!(item.speed, "512.00KiB/s");
        assert_eq!(item.eta, "Unknown");
        assert!(!item.progress_known);
    }

    #[test]
    fn keeps_last_speed_and_eta_when_a_progress_line_omits_them() {
        let mut status = empty_status(10 * 1024 * 1024);
        status.speed = "2.00MiB/s".into();
        status.eta = "00:03".into();
        status.video.speed = status.speed.clone();
        status.video.eta = status.eta.clone();
        let state: ProcessMap = Arc::new(Mutex::new(HashMap::from([(
            "download-sparse-output".into(),
            status,
        )])));

        update_download_progress_line(
            "[download] 50.0% of 10.00MiB",
            "video",
            "download-sparse-output",
            &state,
        );

        let map = state.lock().unwrap();
        let item = map.get("download-sparse-output").unwrap();
        assert_eq!(item.speed, "2.00MiB/s");
        assert_eq!(item.eta, "00:03");
    }

    #[test]
    fn stream_progress_uses_output_stream_not_stale_estimated_sizes() {
        let mut status = empty_status(10 * 1024 * 1024);
        status.multi_stream = true;
        status.expected_video_bytes = 8 * 1024 * 1024;
        status.expected_audio_bytes = 4 * 1024 * 1024;
        let state: ProcessMap = Arc::new(Mutex::new(HashMap::from([(
            "download-audio-race".into(),
            status,
        )])));

        update_download_progress_line(
            "[download] 25.0% of 2.00MiB at 512.00KiB/s ETA 00:03",
            "video",
            "download-audio-race",
            &state,
        );

        let map = state.lock().unwrap();
        let item = map.get("download-audio-race").unwrap();
        assert_eq!(item.video.bytes, 524_288);
        assert_eq!(item.audio.bytes, 0);
        assert_eq!(item.expected_video_bytes, 2 * 1024 * 1024);
        assert_eq!(item.expected_audio_bytes, 4 * 1024 * 1024);
        assert!((item.overall_progress - 8.3333333333).abs() < 0.0001);
    }

    #[test]
    fn observed_facebook_stream_totals_replace_small_format_estimates() {
        let mut status = empty_status(2_947_200);
        status.expected_video_bytes = 137_530;
        status.expected_audio_bytes = 136_570;
        let state: ProcessMap = Arc::new(Mutex::new(HashMap::from([(
            "download-facebook-stream-sizes".into(),
            status,
        )])));

        update_download_progress_line(
            "[download] 100.0% of 2.80MiB at 5.81MiB/s ETA 00:00",
            "video",
            "download-facebook-stream-sizes",
            &state,
        );
        update_download_progress_line(
            "[download] 100.0% of 137.53KiB at 1.01MiB/s ETA 00:00",
            "audio",
            "download-facebook-stream-sizes",
            &state,
        );

        let map = state.lock().unwrap();
        let item = map.get("download-facebook-stream-sizes").unwrap();
        assert_eq!(item.expected_video_bytes, parse_size_to_bytes("2.80MiB"));
        assert_eq!(item.expected_audio_bytes, parse_size_to_bytes("137.53KiB"));
        assert_eq!(
            item.estimated_total_bytes,
            item.expected_video_bytes + item.expected_audio_bytes
        );
        assert!(item.expected_video_bytes > item.expected_audio_bytes * 20);
    }

    #[test]
    fn replaces_stale_video_estimate_with_ytdlp_stream_total() {
        let mut status = empty_status(141_000_000);
        status.multi_stream = true;
        status.expected_video_bytes = 4_450_000;
        status.expected_audio_bytes = 4_450_000;
        let state: ProcessMap = Arc::new(Mutex::new(HashMap::from([(
            "download-video-total".into(),
            status,
        )])));

        update_download_progress_line(
            "[download] 51.2% of ~136.55MB at 2.70MiB/s ETA 00:32",
            "video",
            "download-video-total",
            &state,
        );

        let map = state.lock().unwrap();
        let item = map.get("download-video-total").unwrap();
        assert_eq!(item.expected_video_bytes, 136_550_000);
        assert_eq!(item.expected_audio_bytes, 4_450_000);
        assert_eq!(item.estimated_total_bytes, 141_000_000);
    }

    #[test]
    fn single_stream_total_replaces_stale_metadata_estimate() {
        let mut status = empty_status(5);
        status.expected_video_bytes = 5;
        let state: ProcessMap = Arc::new(Mutex::new(HashMap::from([(
            "download-single-stream-size".into(),
            status,
        )])));

        update_download_progress_line(
            "[download] 50.0% of 80.00MiB at 2.00MiB/s ETA 00:20",
            "video",
            "download-single-stream-size",
            &state,
        );

        let map = state.lock().unwrap();
        let item = map.get("download-single-stream-size").unwrap();
        let actual_total = parse_size_to_bytes("80.00MiB");
        assert_eq!(item.expected_video_bytes, actual_total);
        assert_eq!(item.estimated_total_bytes, actual_total);
        assert_eq!(item.total_bytes, actual_total);
        assert_eq!(item.overall_progress, 50.0);
    }

    #[test]
    fn overall_progress_uses_stream_percentages_when_byte_totals_are_unavailable() {
        let mut status = empty_status(164_810_000);
        status.multi_stream = true;
        status.expected_video_bytes = 4_940_000;
        status.expected_audio_bytes = 4_940_000;
        let state: ProcessMap = Arc::new(Mutex::new(HashMap::from([(
            "download-percent-fallback".into(),
            status,
        )])));

        update_download_progress_line(
            "[download] 20.0% at 1.52MiB/s ETA 00:10",
            "video",
            "download-percent-fallback",
            &state,
        );
        {
            let map = state.lock().unwrap();
            let item = map.get("download-percent-fallback").unwrap();
            assert!((item.overall_progress - 10.0).abs() < 0.01);
        }

        update_download_progress_line(
            "[download] 44.4% at 1.52MiB/s ETA 00:10",
            "video",
            "download-percent-fallback",
            &state,
        );

        let map = state.lock().unwrap();
        let item = map.get("download-percent-fallback").unwrap();
        assert_eq!(item.video.percent, 44.4);
        assert_eq!(item.video.bytes, 0);
        assert!(item.overall_progress > 0.0);
        assert!((item.overall_progress - 22.2).abs() < 0.01);
    }

    #[test]
    fn overall_progress_tracks_live_bytes_against_observed_stream_totals() {
        let mut status = empty_status(78_120_000);
        status.expected_video_bytes = 74_340_000;
        status.expected_audio_bytes = 3_780_000;
        status.multi_stream = true;
        let state: ProcessMap = Arc::new(Mutex::new(HashMap::from([(
            "download-live-overall".into(),
            status,
        )])));

        update_download_progress_line(
            "[download] 53.70MiB of ~56.00MiB at 1.20MiB/s ETA 00:03",
            "video",
            "download-live-overall",
            &state,
        );

        let map = state.lock().unwrap();
        let item = map.get("download-live-overall").unwrap();
        let expected_total = 56 * 1024 * 1024 + 3_780_000;
        let expected_downloaded = (53.70_f64 * 1024.0 * 1024.0) as u64;
        assert_eq!(item.expected_video_bytes, 56 * 1024 * 1024);
        assert_eq!(item.estimated_total_bytes, expected_total);
        assert_eq!(
            item.overall_progress,
            expected_downloaded as f64 / expected_total as f64 * 100.0
        );
        assert!(item.overall_progress > 90.0);
    }

    #[test]
    fn clamps_invalid_per_stream_percentages_to_safe_overall_range() {
        let mut status = empty_status(100);
        status.video.percent = f64::INFINITY;
        status.audio.percent = 200.0;
        status.expected_video_bytes = 100;
        status.expected_audio_bytes = 100;
        status.video.bytes = 100;
        status.audio.bytes = 100;
        status.estimated_total_bytes = 100;

        recalc_overall(&mut status);

        assert_eq!(status.overall_progress, 100.0);
    }

    #[test]
    fn parses_decimal_and_binary_size_units() {
        assert_eq!(parse_size_to_bytes("1.5MB"), 1_500_000);
        assert_eq!(parse_size_to_bytes("1.5MiB"), 1_572_864);
    }

    #[test]
    fn completed_download_stays_at_full_progress_when_polled() {
        let stream = StreamProgress {
            percent: 100.0,
            speed: "-".into(),
            eta: "-".into(),
            bytes: 45_680_000,
        };
        let mut status = DownloadStatus {
            status: "done".into(),
            phase: "completed".into(),
            video: stream.clone(),
            audio: stream,
            merge_progress: 100.0,
            overall_progress: 92.0,
            progress: "92%".into(),
            percent: 92.0,
            progress_known: true,
            speed: "-".into(),
            eta: "-".into(),
            filesize: "45.68 MB".into(),
            bytes_downloaded: 45_680_000,
            total_bytes: 45_680_000,
            multi_stream: true,
            error: String::new(),
            error_raw: String::new(),
            output_filename: String::new(),
            output_path: String::new(),
            completed_files: Vec::new(),
            merge_start_ms: 0,
            expected_video_bytes: 72_090_000,
            expected_audio_bytes: 4_630_000,
            estimated_total_bytes: 76_710_000,
            log: Vec::new(),
        };

        recalc_overall(&mut status);

        assert_eq!(status.overall_progress, 100.0);
        assert_eq!(status.percent, 100.0);
        assert_eq!(status.progress, "100%");
    }
}

// ── Pre-fetch format sizes for byte-weighted overall progress ──

pub fn fetch_expected_sizes(args: &[String]) -> (u64, u64, u64) {
    let format_str = match args.iter().position(|a| a == "-f") {
        Some(i) => args.get(i + 1).map(|s| s.as_str()).unwrap_or(""),
        None => return (0, 0, 0),
    };
    if format_str.is_empty() {
        return (0, 0, 0);
    }

    let url = match args.last() {
        Some(u) if !u.starts_with('-') => u.as_str(),
        _ => return (0, 0, 0),
    };

    let mut video_total: u64 = 0;
    let mut audio_total: u64 = 0;
    let mut parts_total: usize = 0;
    let mut parts_resolved: usize = 0;

    for part in format_str.split('+') {
        let cleaned = part.trim();
        if cleaned.is_empty() {
            continue;
        }
        parts_total += 1;

        let size = fetch_single_format_size(cleaned, url);
        if size == 0 {
            continue;
        }
        parts_resolved += 1;

        if is_audio_format_selector(cleaned) {
            audio_total += size;
        } else {
            video_total += size;
        }
    }

    // Only report a combined total when every requested part resolved — a
    // partial sum (e.g. audio-only because the video query returned NA) would
    // override the frontend's complete format-list estimate and make Overall
    // show a single stream's size.
    let total = if parts_total > 0 && parts_resolved == parts_total {
        video_total + audio_total
    } else {
        0
    };
    (video_total, audio_total, total)
}

fn fetch_single_format_size(format_id: &str, url: &str) -> u64 {
    let mut cmd = new_ytdlp_command();
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x08000000);
    }

    // YouTube populates filesize OR filesize_approx on different formats;
    // print both (two stdout lines, "NA" when unknown) and use the first
    // value that parses.
    let output = cmd
        .args([
            "--no-playlist",
            "--no-warnings",
            "-f",
            format_id,
            "--print",
            "%(filesize)s",
            "--print",
            "%(filesize_approx)s",
            url,
        ])
        .output();

    match output {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                if let Ok(n) = line.trim().parse::<u64>() {
                    if n > 0 {
                        return n;
                    }
                }
            }
            0
        }
        _ => 0,
    }
}

fn is_audio_format_selector(part: &str) -> bool {
    let clean = part.split('[').next().unwrap_or(part);
    let lower = clean.to_lowercase();

    if matches!(
        lower.as_str(),
        "bestaudio"
            | "worstaudio"
            | "aac"
            | "flac"
            | "mp3"
            | "opus"
            | "vorbis"
            | "wav"
            | "alac"
            | "m4a"
    ) {
        return true;
    }

    if let Ok(id) = lower.parse::<u64>() {
        return matches!(
            id,
            139 | 140 | 141 | 249 | 250 | 251 | 256 | 258 | 325 | 327 | 328 | 599 | 600
        );
    }

    false
}

#[derive(Clone)]
pub struct DownloadHandle {
    pub args: Vec<String>,
    pub pid: Option<u32>,
    pub process_active: bool,
    pub output_dir: String,
    pub output_template: String,
    pub duplicate_mode: String,
    pub cancel_requested: bool,
    pub pause_requested: bool,
}

pub type ProcessMap = Arc<Mutex<HashMap<String, DownloadStatus>>>;
pub type HandleMap = Arc<Mutex<HashMap<String, DownloadHandle>>>;
pub type FetchProcessMap = Arc<Mutex<HashMap<String, FetchProcess>>>;

pub fn register_fetch_process(
    fetch_processes: &FetchProcessMap,
    request_id: &str,
) -> Result<(), String> {
    let mut processes = fetch_processes
        .lock()
        .map_err(|error| format!("Failed to lock fetch process registry: {error}"))?;
    if let Some(process) = processes.get(request_id) {
        if process.cancel_requested {
            processes.remove(request_id);
            return Err("fetch_cancelled".into());
        }
        return Err("A metadata fetch with this request ID is already active".into());
    }
    processes.insert(request_id.to_string(), FetchProcess::default());
    Ok(())
}

#[cfg(test)]
mod fetch_cancellation_tests {
    use super::{register_fetch_process, FetchProcess, FetchProcessMap};
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
    };

    #[test]
    fn consumes_cancellation_requested_before_fetch_registration() {
        let processes: FetchProcessMap = Arc::new(Mutex::new(HashMap::from([(
            "request".to_string(),
            FetchProcess {
                pid: None,
                cancel_requested: true,
            },
        )])));

        assert_eq!(
            register_fetch_process(&processes, "request"),
            Err("fetch_cancelled".to_string())
        );
        assert!(processes.lock().unwrap().is_empty());
        assert!(register_fetch_process(&processes, "request").is_ok());
    }

    #[test]
    fn rejects_duplicate_active_fetch_registration() {
        let processes: FetchProcessMap = Arc::new(Mutex::new(HashMap::from([(
            "request".to_string(),
            FetchProcess::default(),
        )])));

        assert!(register_fetch_process(&processes, "request").is_err());
    }
}

#[derive(Clone, Copy, Default)]
pub struct FetchProcess {
    pub pid: Option<u32>,
    pub cancel_requested: bool,
}

struct FetchProcessGuard {
    request_id: String,
    processes: FetchProcessMap,
}

impl Drop for FetchProcessGuard {
    fn drop(&mut self) {
        if let Ok(mut processes) = self.processes.lock() {
            processes.remove(&self.request_id);
        }
    }
}

// ─────────────────────────────────────────────
// DEFAULT DOWNLOAD DIRECTORY
// ─────────────────────────────────────────────

pub fn default_download_dir() -> String {
    let base = dirs::download_dir().unwrap_or_else(|| std::env::current_dir().unwrap());

    base.join("vid-dl").to_string_lossy().to_string()
}

// Expose the machine's default download folder to the UI so the Output
// Directory row can show where files land when no custom folder is chosen.
#[tauri::command]
pub fn get_default_download_dir() -> String {
    default_download_dir()
}

// ─────────────────────────────────────────────
// BUNDLED YT-DLP RESOLUTION
// ─────────────────────────────────────────────

pub fn ytdlp_path() -> std::path::PathBuf {
    #[cfg(target_os = "linux")]
    {
        return LINUX_YTDLP_RESOURCE
            .get()
            .cloned()
            .unwrap_or_else(|| std::path::PathBuf::from("bin").join(YTDLP_EXECUTABLE));
    }

    #[cfg(not(target_os = "linux"))]
    {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let bundled = dir.join("bin").join(YTDLP_EXECUTABLE);
                if bundled.exists() {
                    return bundled;
                }
            }
        }
        if let Some(path) = find_on_path("yt-dlp") {
            return path;
        }
        std::path::PathBuf::from("yt-dlp")
    }
}

#[cfg(target_os = "linux")]
static LINUX_YTDLP_RESOURCE: OnceLock<std::path::PathBuf> = OnceLock::new();

#[cfg(target_os = "linux")]
pub fn set_linux_ytdlp_resource(path: std::path::PathBuf) -> Result<(), std::path::PathBuf> {
    LINUX_YTDLP_RESOURCE.set(path)
}

pub fn new_ytdlp_command() -> Command {
    let mut command = Command::new(ytdlp_path());
    let mut paths = Vec::new();
    if let Some(aria2c) = configured_aria2c_path() {
        if let Some(directory) = aria2c.parent() {
            paths.push(directory.to_path_buf());
        }
    }
    if let Some(deno) = deno_path() {
        if let Some(directory) = deno.parent() {
            paths.push(directory.to_path_buf());
        }
    }
    if !paths.is_empty() {
        if let Some(current_path) = std::env::var_os("PATH") {
            paths.extend(std::env::split_paths(&current_path));
        }
        if let Ok(path) = std::env::join_paths(paths) {
            command.env("PATH", path);
        }
    }
    command
}

pub fn ffmpeg_path() -> std::path::PathBuf {
    if let Some(configured) = configured_ffmpeg_path() {
        return configured;
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = dir.join("bin").join(FFMPEG_EXECUTABLE);
            if bundled.exists() {
                return bundled;
            }
        }
    }
    std::path::PathBuf::from("ffmpeg")
}

fn configured_ffmpeg_path() -> Option<std::path::PathBuf> {
    let settings_path =
        std::path::PathBuf::from(crate::app_data_folder().ok()?).join("settings.json");
    let settings: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(settings_path).ok()?).ok()?;
    let path = std::path::PathBuf::from(settings.get("ffmpeg_path")?.as_str()?);
    path.is_file().then_some(path)
}

pub(crate) fn configured_aria2c_path() -> Option<std::path::PathBuf> {
    let settings_path =
        std::path::PathBuf::from(crate::app_data_folder().ok()?).join("settings.json");
    let settings: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(settings_path).ok()?).ok()?;
    let path = std::path::PathBuf::from(settings.get("aria2c_path")?.as_str()?);
    path.is_file().then_some(path)
}

fn find_on_path(name: &str) -> Option<std::path::PathBuf> {
    #[cfg(target_os = "windows")]
    {
        let output = Command::new("where.exe")
            .arg(name)
            .creation_flags(0x08000000)
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(std::path::PathBuf::from)
    }
    #[cfg(not(target_os = "windows"))]
    {
        find_all_on_path(name).into_iter().next()
    }
}

fn find_all_on_path(name: &str) -> Vec<std::path::PathBuf> {
    #[cfg(target_os = "windows")]
    {
        let output = match Command::new("where.exe")
            .arg(name)
            .creation_flags(0x08000000)
            .output()
        {
            Ok(output) if output.status.success() => output,
            _ => return Vec::new(),
        };
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(std::path::PathBuf::from)
            .collect()
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var_os("PATH")
            .into_iter()
            .flat_map(|paths| std::env::split_paths(&paths).collect::<Vec<_>>())
            .map(|directory| directory.join(name))
            .filter(|path| path.is_file())
            .collect()
    }
}

fn deno_path() -> Option<std::path::PathBuf> {
    find_on_path(DENO_EXECUTABLE)
        .filter(|path| path.is_file())
        .or_else(|| {
            #[cfg(target_os = "windows")]
            {
                let local_app_data = std::env::var_os("LOCALAPPDATA")?;
                let user_profile = std::env::var_os("USERPROFILE");
                let candidates = [
                    std::path::PathBuf::from(&local_app_data)
                        .join("Microsoft")
                        .join("WinGet")
                        .join("Links")
                        .join(DENO_EXECUTABLE),
                    std::path::PathBuf::from(&local_app_data)
                        .join("Programs")
                        .join("Deno")
                        .join(DENO_EXECUTABLE),
                ];
                candidates
                    .into_iter()
                    .chain(user_profile.map(|profile| {
                        std::path::PathBuf::from(profile)
                            .join(".deno")
                            .join("bin")
                            .join(DENO_EXECUTABLE)
                    }))
                    .find(|path| path.is_file())
            }
            #[cfg(not(target_os = "windows"))]
            {
                dirs::home_dir()
                    .map(|home| home.join(".deno").join("bin").join(DENO_EXECUTABLE))
                    .filter(|path| path.is_file())
            }
        })
}

#[cfg(target_os = "windows")]
fn search_drive_for(
    drive: &str,
    name: &str,
    mut on_found: impl FnMut(&std::path::Path),
) -> Vec<std::path::PathBuf> {
    let root = format!("{}:\\", drive);
    let mut child = match Command::new("where.exe")
        .args(["/R", &root, name])
        .creation_flags(0x08000000)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(err) => {
            eprintln!("Failed to search {} for {}: {}", root, name, err);
            return Vec::new();
        }
    };
    let mut found = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines() {
            match line {
                Ok(line) => {
                    let path = std::path::PathBuf::from(line.trim());
                    if path.is_file() && !found.contains(&path) {
                        on_found(&path);
                        found.push(path);
                    }
                }
                Err(err) => {
                    eprintln!("Failed reading {} search output: {}", name, err);
                    break;
                }
            }
        }
    }
    if let Err(err) = child.wait() {
        eprintln!("Failed waiting for {} search on {}: {}", name, root, err);
    }
    found
}

#[cfg(target_os = "windows")]
fn available_drive_roots() -> Vec<String> {
    (b'A'..=b'Z')
        .filter_map(|letter| {
            let drive = (letter as char).to_string();
            let root = format!("{}:\\", drive);
            std::path::Path::new(&root).exists().then_some(drive)
        })
        .collect()
}

#[cfg(not(target_os = "windows"))]
fn available_drive_roots() -> Vec<String> {
    Vec::new()
}

fn paired_ffmpeg_copies(
    ffmpeg_paths: &[std::path::PathBuf],
    ffprobe_paths: &[std::path::PathBuf],
) -> Vec<std::path::PathBuf> {
    let mut pairs = Vec::new();
    for ffmpeg in ffmpeg_paths {
        let Some(parent) = ffmpeg.parent() else {
            continue;
        };
        if ffprobe_paths
            .iter()
            .any(|ffprobe| ffprobe.parent() == Some(parent))
            && !pairs.iter().any(|existing: &std::path::PathBuf| {
                existing
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&ffmpeg.to_string_lossy())
            })
        {
            pairs.push(ffmpeg.clone());
        }
    }
    pairs
}

fn executable_version(path: &std::path::Path, version_arg: &str) -> Option<String> {
    let mut command = Command::new(path);
    command.arg(version_arg);
    #[cfg(target_os = "windows")]
    command.creation_flags(0x08000000);
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines()
        .next()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            fields
                .iter()
                .position(|field| *field == "version")
                .and_then(|index| fields.get(index + 1))
                .copied()
                .unwrap_or(line)
                .to_string()
        })
}

fn file_size(path: Option<&std::path::PathBuf>) -> u64 {
    path.and_then(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .unwrap_or(0)
}

// ─────────────────────────────────────────────
// CENTRALIZED YT-DLP ERROR PARSER
// ─────────────────────────────────────────────

fn contains_any(haystack: &str, needles: &[&str]) -> bool {
    needles.iter().any(|n| haystack.contains(n))
}

pub fn parse_ytdlp_error(raw: &str) -> (String, String) {
    let raw_owned = raw.trim().to_string();

    if raw_owned.is_empty() {
        return (
            "An unexpected error occurred. Please try again or check the logs for details.".into(),
            raw_owned,
        );
    }

    let lower = raw_owned.to_lowercase();

    let friendly = if contains_any(&lower, &[
        "failed to establish a new connection",
        "newconnectionerror",
        "temporary failure in name resolution",
        "getaddrinfo failed",
        "connection timed out",
        "timed out",
        "error reading response",
        "read timed out",
        "network is unreachable",
        "network unreachable",
        "unable to connect to proxy",
        "connectionerror",
        "max retries exceeded",
        "remote end closed connection",
        "connection refused",
        "actively refused it",
        "no address associated with hostname",
        "urlopen error",
    ]) {
        "Unable to connect to the internet. Please check your network connection and try again."

    } else if contains_any(&lower, &[
        "copyright claim",
        "copyright grounds",
        "due to a copyright",
        "blocked it on copyright",
        "account associated with this video has been terminated due to multiple third-party notifications of copyright",
    ]) {
        "This video has been removed due to a copyright claim and cannot be downloaded."

    } else if contains_any(&lower, &[
        "private video",
        "this is a private video",
    ]) {
        "This video is private. Access is restricted to the owner or authorized viewers."

    } else if contains_any(&lower, &[
        "members-only",
        "members only",
        "join this channel",
    ]) {
        "This video is restricted to channel members."

    } else if contains_any(&lower, &[
        "sign in to confirm your age",
        "age-restricted",
        "age restricted",
    ]) {
        "This video is age-restricted"

    } else if contains_any(&lower, &[
        "premium content",
        "youtube premium",
        "requires premium",
    ]) {
        "This content requires a Premium subscription."

    } else if contains_any(&lower, &[
        "not available in your country",
        "not available on this app",
        "blocked it in your country",
        "geo restricted",
        "geo-restricted",
        "the uploader has not made this video available in your country",
    ]) {
        "This video is not available in your region."

    } else if contains_any(&lower, &[
        "playlist does not exist",
        "playlist unavailable",
        "this playlist does not exist",
    ]) {
        "The requested playlist is unavailable."

    } else if contains_any(&lower, &[
        "failed to decrypt with dpapi",
        "dpapi",
        "failed to decrypt",
        "chrome cookie",
    ]) {
        "Browser cookie decryption failed (DPAPI error). This is a known Chrome issue on Windows. Please use cookie.txt instead: install a browser extension like 'Get cookies.txt LOCALLY', export cookies, and enable 'Use cookie.txt File' in Advanced Settings > Authentication."

    } else if contains_any(&lower, &[
        "login required",
        "please log in",
        "loginwall",
        "use --cookies-from-browser",
        "cookies from browser",
    ]) {
        "This content requires you to be logged in. Try using --cookies-from-browser in Advanced Settings > Authentication."

    } else if contains_any(&lower, &[
        "unsupported url",
        "is not a valid url",
        "invalid url",
    ]) {
        "The provided link is invalid or unsupported."

    } else if contains_any(&lower, &[
        "yt-dlp not found",
        "ffmpeg not found",
        "ffmpeg/ffprobe not found",
        "no such file or directory",
        "program not found",
        "os error 2",
    ]) {
        "Required components are missing. Please install them from the Dependencies tab."

    } else if contains_any(&lower, &[
        "video unavailable",
        "this video is unavailable",
        "has been removed",
        "content isn't available",
    ]) {
        "This video is no longer available."

    } else {
        "An unexpected error occurred. Please try again or check the logs for details."
    };

    (friendly.to_string(), raw_owned)
}

// ─────────────────────────────────────────────
// YT-DLP COMMAND FORMATTING
// ─────────────────────────────────────────────

pub fn format_ytdlp_command(args: &[String]) -> String {
    args.iter()
        .map(|arg| {
            if arg.contains(' ') || arg.starts_with("http://") || arg.starts_with("https://") {
                format!("\"{}\"", arg)
            } else {
                arg.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

// ─────────────────────────────────────────────
// SIZE PARSING & FORMATTING
// ─────────────────────────────────────────────

pub fn parse_size_to_bytes(s: &str) -> u64 {
    let value = s.trim().trim_start_matches('~');
    let units = [
        ("TiB", 1024_f64.powi(4)),
        ("GiB", 1024_f64.powi(3)),
        ("MiB", 1024_f64.powi(2)),
        ("KiB", 1024_f64),
        ("TB", 1000_f64.powi(4)),
        ("GB", 1000_f64.powi(3)),
        ("MB", 1000_f64.powi(2)),
        ("KB", 1000_f64),
        ("B", 1_f64),
    ];
    let Some((number, multiplier)) = units.iter().find_map(|(unit, multiplier)| {
        value
            .strip_suffix(unit)
            .map(|number| (number.trim(), multiplier))
    }) else {
        return value.parse::<u64>().unwrap_or(0);
    };
    number
        .parse::<f64>()
        .ok()
        .filter(|number| number.is_finite() && *number >= 0.0)
        .map(|number| (number * multiplier) as u64)
        .unwrap_or(0)
}

pub fn format_bytes_decimal(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit_index = 0;

    while value >= 1000.0 && unit_index < UNITS.len() - 1 {
        value /= 1000.0;
        unit_index += 1;
    }

    let precision = if value >= 10.0 || unit_index == 0 {
        0
    } else {
        1
    };
    format!("{:.*} {}", precision, value, UNITS[unit_index])
}

// ─────────────────────────────────────────────
// PROCESS MANAGEMENT
// ─────────────────────────────────────────────

pub fn kill_pid(pid: u32) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("taskkill");
        cmd.creation_flags(0x08000000);
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"]);
        let output = cmd.output().map_err(|e| e.to_string())?;
        if output.status.success() {
            return Ok(());
        }

        let mut task_list_command = Command::new("tasklist");
        task_list_command.args(["/FI", &format!("PID eq {pid}"), "/NH"]);
        #[cfg(target_os = "windows")]
        task_list_command.creation_flags(0x08000000);
        let task_list = task_list_command.output().map_err(|error| {
            format!(
                "Failed to terminate process {pid}: {}; failed to verify process status: {error}",
                String::from_utf8_lossy(&output.stderr).trim()
            )
        })?;
        let pid_text = pid.to_string();
        let still_running = String::from_utf8_lossy(&task_list.stdout)
            .lines()
            .any(|line| line.split_whitespace().any(|field| field == pid_text));
        if still_running {
            return Err(format!(
                "Failed to terminate process {pid}: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let output = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .output()
            .map_err(|e| e.to_string())?;
        if !output.status.success() {
            let check = Command::new("kill")
                .args(["-0", &pid.to_string()])
                .output()
                .map_err(|error| {
                    format!(
                        "Failed to terminate process {pid}: {}; failed to verify process status: {error}",
                        String::from_utf8_lossy(&output.stderr).trim()
                    )
                })?;
            if check.status.success() {
                return Err(format!(
                    "Failed to terminate process {pid}: {}",
                    String::from_utf8_lossy(&output.stderr).trim()
                ));
            }
        }
        Ok(())
    }
}

pub fn stop_active_ytdlp_processes(state: &ProcessMap, handles: &HandleMap) -> Result<(), String> {
    let active_ids = {
        let mut state = state
            .lock()
            .map_err(|error| format!("Could not lock download state: {error}"))?;
        let mut handles = handles
            .lock()
            .map_err(|error| format!("Could not lock download processes: {error}"))?;
        let active_ids = handles
            .iter()
            .filter(|(_, handle)| handle.process_active)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in &active_ids {
            if let Some(handle) = handles.get_mut(id) {
                handle.cancel_requested = true;
            }
            if let Some(item) = state.get_mut(id) {
                item.status = "cancelled".into();
            }
        }
        active_ids
    };

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let mut terminated_pids = std::collections::HashSet::new();
    loop {
        let (pids, still_active) = {
            let handles = handles
                .lock()
                .map_err(|error| format!("Could not lock download processes: {error}"))?;
            let mut pids = Vec::new();
            let mut still_active = false;
            for id in &active_ids {
                if let Some(handle) = handles.get(id) {
                    if handle.process_active {
                        still_active = true;
                        if let Some(pid) = handle.pid {
                            pids.push(pid);
                        }
                    }
                }
            }
            (pids, still_active)
        };

        for pid in pids {
            if terminated_pids.insert(pid) {
                kill_pid(pid)
                    .map_err(|error| format!("Could not stop yt-dlp process {pid}: {error}"))?;
            }
        }

        if !still_active {
            return Ok(());
        }
        if std::time::Instant::now() >= deadline {
            return Err("Timed out waiting for yt-dlp processes to stop.".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

// ─────────────────────────────────────────────
// START YT-DLP
// ─────────────────────────────────────────────

fn resolve_download_output(
    mut args: Vec<String>,
    output_template: String,
) -> Result<(String, String, Vec<String>), String> {
    let mut output_dir = default_download_dir();
    let mut template = if output_template.trim().is_empty() {
        "%(title)s [%(id)s] [%(height)sp].%(ext)s".to_string()
    } else {
        output_template
    };
    let mut index = 0;
    while index < args.len() {
        let output_value = if args[index] == "-o" || args[index] == "--output" {
            if index + 1 >= args.len() {
                return Err("The yt-dlp output option is missing its path.".into());
            }
            if is_typed_output_template(&args[index + 1]) {
                index += 2;
                continue;
            }
            let value = args.remove(index + 1);
            args.remove(index);
            Some(value)
        } else if let Some(value) = args[index]
            .strip_prefix("--output=")
            .or_else(|| args[index].strip_prefix("-o="))
        {
            if is_typed_output_template(value) {
                index += 1;
                continue;
            }
            let value = value.to_string();
            args.remove(index);
            Some(value)
        } else {
            None
        };

        if let Some(value) = output_value {
            let (resolved_dir, resolved_template) = split_output_pattern(&value, &output_dir)?;
            output_dir = resolved_dir;
            template = resolved_template;
        } else {
            index += 1;
        }
    }

    Ok((output_dir, template, args))
}

fn is_typed_output_template(value: &str) -> bool {
    let Some((kind, _)) = value.split_once(':') else {
        return false;
    };
    matches!(
        kind,
        "video"
            | "audio"
            | "thumbnail"
            | "description"
            | "annotation"
            | "subtitle"
            | "infojson"
            | "pl_thumbnail"
            | "pl_description"
            | "pl_infojson"
            | "chapter"
            | "default"
    )
}

fn resolve_typed_output_templates(args: &mut [String], item_dir: &str) {
    let mut index = 0;
    while index + 1 < args.len() {
        if (args[index] == "-o" || args[index] == "--output")
            && args[index + 1].starts_with("subtitle:")
        {
            let template = args[index + 1].trim_start_matches("subtitle:");
            let path = std::path::Path::new(item_dir).join(template);
            args[index + 1] = format!("subtitle:{}", path.to_string_lossy());
            index += 2;
        } else {
            index += 1;
        }
    }
}

fn short_path_fallback_template(template: &str) -> String {
    let shortened = template.replace("%(title)s", "%(title).80s");
    if shortened != template {
        shortened
    } else {
        "%(title).80s [%(id)s] [%(height)sp].%(ext)s".into()
    }
}

fn short_path_fallback_args(args: &[String]) -> Vec<String> {
    let mut fallback = args
        .iter()
        .map(|argument| argument.replace("%(title)s", "%(title).80s"))
        .collect::<Vec<_>>();
    if !fallback
        .iter()
        .any(|argument| argument == "--restrict-filenames")
    {
        fallback.push("--restrict-filenames".into());
    }
    fallback
}

fn reports_errno_22(lines: &[String]) -> bool {
    lines
        .iter()
        .any(|line| line.to_ascii_lowercase().contains("errno 22"))
}

fn split_output_pattern(pattern: &str, fallback_dir: &str) -> Result<(String, String), String> {
    let path = std::path::PathBuf::from(pattern);
    let absolute_path = if path.is_absolute() {
        path
    } else {
        std::env::current_dir()
            .map_err(|error| format!("Could not resolve the output path: {error}"))?
            .join(path)
    };
    let components: Vec<_> = absolute_path.components().collect();
    let dynamic_dir_index = components.iter().position(|component| {
        matches!(component, std::path::Component::Normal(value) if value.to_string_lossy().contains("%("))
    });

    let (root_components, relative_components) = if let Some(index) = dynamic_dir_index {
        (&components[..index], &components[index..])
    } else {
        let file_name = absolute_path
            .file_name()
            .ok_or_else(|| format!("The output path has no filename: {pattern}"))?;
        let parent = absolute_path.parent().unwrap_or(std::path::Path::new(""));
        let parent_components: Vec<_> = parent.components().collect();
        let relative = std::path::Path::new(file_name);
        let relative_components: Vec<_> = relative.components().collect();
        let root =
            parent_components
                .iter()
                .fold(std::path::PathBuf::new(), |mut path, component| {
                    path.push(component.as_os_str());
                    path
                });
        if root.as_os_str().is_empty() {
            return Ok((
                fallback_dir.to_string(),
                file_name.to_string_lossy().into_owned(),
            ));
        }
        return Ok((
            root.to_string_lossy().into_owned(),
            relative_components
                .iter()
                .fold(std::path::PathBuf::new(), |mut path, component| {
                    path.push(component.as_os_str());
                    path
                })
                .to_string_lossy()
                .into_owned(),
        ));
    };

    let root = root_components
        .iter()
        .fold(std::path::PathBuf::new(), |mut path, component| {
            path.push(component.as_os_str());
            path
        });
    let relative =
        relative_components
            .iter()
            .fold(std::path::PathBuf::new(), |mut path, component| {
                path.push(component.as_os_str());
                path
            });
    if relative.as_os_str().is_empty() {
        return Err(format!("The output path has no filename: {pattern}"));
    }
    let output_dir = if root.as_os_str().is_empty() {
        fallback_dir.to_string()
    } else {
        root.to_string_lossy().into_owned()
    };
    Ok((output_dir, relative.to_string_lossy().into_owned()))
}

fn existing_abort_destination(paths: &[String]) -> Result<Option<std::path::PathBuf>, String> {
    for path in paths {
        let candidate = std::path::Path::new(path.trim());
        if candidate.as_os_str().is_empty() {
            continue;
        }
        if path_entry_exists(candidate)? {
            return Ok(Some(candidate.to_path_buf()));
        }
    }
    Ok(None)
}

fn preflight_abort_destination(
    args: &[String],
    output_dir: &str,
    output_template: &str,
) -> Result<(), String> {
    let output_path = std::path::Path::new(output_dir).join(output_template);
    let mut probe_args = Vec::with_capacity(args.len() + 5);
    probe_args.extend([
        "--no-warnings".to_string(),
        "--encoding".to_string(),
        "utf-8".to_string(),
    ]);

    let mut index = 0;
    while index < args.len() {
        let argument = args[index].as_str();
        if argument == "-o" || argument == "--output" {
            index += 2;
            continue;
        }
        if argument.starts_with("--output=") || argument.starts_with("-o=") {
            index += 1;
            continue;
        }
        if argument == "--no-simulate" || argument == "--get-filename" {
            index += 1;
            continue;
        }
        probe_args.push(args[index].clone());
        index += 1;
    }

    let insert_at = probe_args
        .iter()
        .rposition(|argument| !argument.starts_with('-'))
        .unwrap_or(probe_args.len());
    probe_args.splice(
        insert_at..insert_at,
        [
            "--get-filename".to_string(),
            "-o".to_string(),
            output_path.to_string_lossy().into_owned(),
        ],
    );

    let mut command = new_ytdlp_command();
    #[cfg(target_os = "windows")]
    command.creation_flags(0x08000000);
    let output = command
        .args(&probe_args)
        .output()
        .map_err(|error| format!("Could not check the download destination: {error}"))?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Could not check the download destination with yt-dlp: {}",
            detail.trim()
        ));
    }

    let paths = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>();
    if paths.is_empty() {
        return Err(
            "yt-dlp did not report a destination filename; download was not started.".into(),
        );
    }

    if let Some(destination) = existing_abort_destination(&paths)? {
        return Err(format!(
            "Download aborted — file already exists: {}",
            destination.display()
        ));
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn run_ytdlp_args(
    args: Vec<String>,
    state: State<'_, ProcessMap>,
    handles: State<'_, HandleMap>,
    output_template: Option<String>,
    duplicate_mode: Option<String>,
    resume_id: Option<String>,
    app_handle: tauri::AppHandle,
    network_proxy: State<'_, crate::network::NetworkProxyManager>,
) -> Result<String, String> {
    let is_resume = resume_id.is_some();
    let id = resume_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    if id.is_empty() || id.len() > 64 || id.chars().any(char::is_control) {
        return Err("Download job identifier is invalid.".to_string());
    }
    if handles.lock().unwrap().contains_key(&id) || state.lock().unwrap().contains_key(&id) {
        return Err("This download job identifier is already in use.".to_string());
    }
    let (out_dir, template, mut args) =
        resolve_download_output(args, output_template.unwrap_or_default())?;
    let internal_proxy = network_proxy.proxy_url()?;
    crate::network::apply_internal_proxy(&mut args, internal_proxy.as_deref())?;
    let dup_mode = match duplicate_mode.as_deref() {
        Some("replace") => "replace".to_string(),
        Some("abort") => "abort".to_string(),
        _ => "rename".to_string(),
    };
    if dup_mode == "abort" {
        let probe_args = args.clone();
        let probe_output_dir = out_dir.clone();
        let probe_template = template.clone();
        tauri::async_runtime::spawn_blocking(move || {
            preflight_abort_destination(&probe_args, &probe_output_dir, &probe_template)
        })
        .await
        .map_err(|error| format!("Could not check the download destination: {error}"))??;
    }

    {
        let mut map = state.lock().unwrap();
        fn default_stream_progress() -> StreamProgress {
            StreamProgress {
                percent: 0.0,
                speed: "-".into(),
                eta: "-".into(),
                bytes: 0,
            }
        }
        map.insert(
            id.clone(),
            DownloadStatus {
                status: "starting".into(),
                phase: "downloading_video".into(),
                video: default_stream_progress(),
                audio: default_stream_progress(),
                merge_progress: 0.0,
                overall_progress: 0.0,
                progress: "0%".into(),
                percent: 0.0,
                progress_known: false,
                speed: "-".into(),
                eta: "-".into(),
                filesize: "-".into(),
                bytes_downloaded: 0,
                total_bytes: 0,
                multi_stream: false,
                error: String::new(),
                error_raw: String::new(),
                output_filename: String::new(),
                output_path: String::new(),
                completed_files: Vec::new(),
                merge_start_ms: 0,
                expected_video_bytes: 0,
                expected_audio_bytes: 0,
                estimated_total_bytes: 0,
                log: Vec::new(),
            },
        );
    }

    {
        let mut hmap = handles.lock().unwrap();
        hmap.insert(
            id.clone(),
            DownloadHandle {
                args: args.clone(),
                pid: None,
                process_active: true,
                output_dir: out_dir,
                output_template: template.clone(),
                duplicate_mode: dup_mode,
                cancel_requested: false,
                pause_requested: false,
            },
        );
    }

    let size_state = state.inner().clone();
    let size_args = args.clone();
    let size_id = id.clone();
    std::thread::spawn(move || {
        let (exp_video, exp_audio, exp_total) = fetch_expected_sizes(&size_args);
        let mut map = size_state.lock().unwrap();
        if let Some(item) = map.get_mut(&size_id) {
            if item.status != "done" {
                if item.expected_video_bytes == 0 {
                    item.expected_video_bytes = exp_video;
                }
                if item.expected_audio_bytes == 0 {
                    item.expected_audio_bytes = exp_audio;
                }
                if item.estimated_total_bytes == 0 {
                    item.estimated_total_bytes = exp_total;
                }
                if exp_total > 0 {
                    item.total_bytes = exp_total;
                }
            }
        }
    });

    spawn_ytdlp_process(
        id.clone(),
        args,
        state.inner().clone(),
        handles.inner().clone(),
        YtDlpProcessOptions {
            is_resume,
            output_template: Some(template.clone()),
            short_path_retry: false,
        },
        app_handle,
    );

    Ok(id)
}

fn update_download_progress_line(line: &str, current_stream: &str, id: &str, state: &ProcessMap) {
    if !line.starts_with("[download]") {
        return;
    }

    let mut raw_progress = "-";
    let mut speed = None;
    let mut eta = None;
    let mut percent_num = -1.0;
    let mut total_stream_bytes = 0_u64;
    let mut downloaded_stream_bytes = 0_u64;
    let parts: Vec<&str> = line.split_whitespace().collect();
    if let Some(downloaded) = parts.get(1) {
        downloaded_stream_bytes = parse_size_to_bytes(downloaded);
    }
    for (index, part) in parts.iter().enumerate() {
        if part.ends_with('%') {
            raw_progress = part;
            percent_num = part.trim_end_matches('%').parse::<f64>().unwrap_or(-1.0);
            if !percent_num.is_finite() || !(0.0..=100.0).contains(&percent_num) {
                percent_num = -1.0;
            }
        }
        if *part == "at" && index + 1 < parts.len() {
            speed = Some(parts[index + 1]);
        }
        if *part == "ETA" && index + 1 < parts.len() {
            eta = Some(parts[index + 1]);
        }
        if *part == "of" && index + 1 < parts.len() {
            total_stream_bytes = parts[index + 1..]
                .iter()
                .find_map(|candidate| {
                    let bytes = parse_size_to_bytes(candidate);
                    (bytes > 0).then_some(bytes)
                })
                .unwrap_or(0);
        }
    }
    let bytes_num = if downloaded_stream_bytes > 0 {
        downloaded_stream_bytes
    } else if total_stream_bytes > 0 && percent_num >= 0.0 {
        (total_stream_bytes as f64 * percent_num / 100.0) as u64
    } else {
        0
    };

    let mut map = match state.lock() {
        Ok(map) => map,
        Err(error) => {
            eprintln!("Could not update download progress: {error}");
            return;
        }
    };
    if let Some(item) = map.get_mut(id) {
        if item.status == "paused" || item.status == "pausing" || item.status == "cancelled" {
            return;
        }
        item.status = "downloading".into();

        let stream_name = current_stream;

        if total_stream_bytes > 0 {
            let expected_stream_bytes = if stream_name == "audio" {
                &mut item.expected_audio_bytes
            } else {
                &mut item.expected_video_bytes
            };
            // yt-dlp's per-stream `of` total is more precise for this
            // download than a format-list/metadata estimate, which can be
            // unavailable or stale (and can otherwise duplicate audio size
            // into the video row).
            *expected_stream_bytes = total_stream_bytes;
            if item.expected_video_bytes > 0 && item.expected_audio_bytes > 0 {
                let expected_total = item
                    .expected_video_bytes
                    .saturating_add(item.expected_audio_bytes);
                item.estimated_total_bytes = expected_total;
            } else if !item.multi_stream || item.estimated_total_bytes == 0 {
                item.estimated_total_bytes = total_stream_bytes;
            }
            if item.estimated_total_bytes > 0 {
                item.total_bytes = item.estimated_total_bytes;
            }
        }

        let stream = if stream_name == "audio" {
            &mut item.audio
        } else {
            &mut item.video
        };
        if percent_num >= 0.0 {
            stream.percent = percent_num;
        }
        if let Some(speed) = speed {
            stream.speed = speed.into();
            item.speed = speed.into();
        }
        if let Some(eta) = eta {
            stream.eta = eta.into();
            item.eta = eta.into();
        }
        if bytes_num > stream.bytes {
            stream.bytes = bytes_num;
        }
        let total_downloaded = item.video.bytes.saturating_add(item.audio.bytes);
        if total_downloaded > 0 {
            item.bytes_downloaded = total_downloaded;
            item.filesize = if item.estimated_total_bytes > 0 {
                format_bytes_decimal(item.estimated_total_bytes)
            } else {
                format_bytes_decimal(total_downloaded)
            };
        }
        item.progress = raw_progress.into();
        if percent_num >= 0.0 {
            item.percent = percent_num;
            item.progress_known = true;
        }
        recalc_overall(item);
    }
}

struct YtDlpProcessOptions {
    is_resume: bool,
    output_template: Option<String>,
    short_path_retry: bool,
}

fn spawn_ytdlp_process(
    id: String,
    base_args: Vec<String>,
    state_clone: ProcessMap,
    handles_clone: HandleMap,
    options: YtDlpProcessOptions,
    app_handle: tauri::AppHandle,
) {
    let YtDlpProcessOptions {
        is_resume,
        output_template,
        short_path_retry,
    } = options;
    let (out_dir, dup_mode) = {
        let hmap = handles_clone.lock().unwrap();
        match hmap.get(&id) {
            Some(h) => (h.output_dir.clone(), h.duplicate_mode.clone()),
            None => (default_download_dir(), "rename".to_string()),
        }
    };

    let mut cmd_args = base_args.clone();

    let item_dir = std::path::Path::new(&out_dir)
        .join(format!(".tmp_{}", id))
        .to_string_lossy()
        .into_owned();
    if let Err(error) = std::fs::create_dir_all(&item_dir) {
        if let Ok(mut hmap) = handles_clone.lock() {
            if let Some(handle) = hmap.get_mut(&id) {
                handle.process_active = false;
            }
        }
        if let Ok(mut map) = state_clone.lock() {
            if let Some(item) = map.get_mut(&id) {
                item.status = "failed".into();
                item.error = format!("Could not create the temporary download directory: {error}");
                item.error_raw = item.error.clone();
            }
        }
        return;
    }
    resolve_typed_output_templates(&mut cmd_args, &item_dir);
    let template = output_template
        .as_deref()
        .map(str::trim)
        .filter(|template| !template.is_empty())
        .unwrap_or("%(title)s [%(id)s] [%(height)sp].%(ext)s");
    cmd_args.push("-o".to_string());
    cmd_args.push(
        std::path::Path::new(&item_dir)
            .join(template)
            .to_string_lossy()
            .into_owned(),
    );
    let used_item_dir = true;

    if is_resume && !cmd_args.contains(&"--continue".to_string()) {
        cmd_args.push("--continue".into());
    }

    cmd_args.retain(|argument| argument != "--no-progress");
    if !cmd_args.iter().any(|argument| argument == "--progress") {
        cmd_args.push("--progress".into());
    }
    if !cmd_args.iter().any(|argument| argument == "--newline") {
        cmd_args.push("--newline".into());
    }

    // yt-dlp's stdout is cp1252 on Windows, which silently drops chars it
    // can't represent — e.g. the fullwidth ｜ it substitutes for | in titles —
    // so paths parsed from log lines can mismatch the file actually written.
    // --print-to-file goes through the filesystem (UTF-8) instead, giving us
    // the exact final path after download + post-processing complete.
    let final_info_path = std::path::Path::new(&out_dir)
        .join(format!(".ytdlp-final-{}.txt", id))
        .to_string_lossy()
        .into_owned();
    if !cmd_args.contains(&"--print-to-file".to_string()) {
        cmd_args.push("--print-to-file".into());
        cmd_args.push("after_move:filepath".into());
        cmd_args.push(final_info_path.clone());
    }

    println!(
        "[ytdlp] {} command: yt-dlp {}",
        if is_resume {
            "resume_download"
        } else {
            "run_ytdlp_args"
        },
        format_ytdlp_command(&cmd_args)
    );

    {
        let _ = app_handle.emit(
            "ytdlp-log",
            serde_json::json!({
                "line": format!("yt-dlp {}", format_ytdlp_command(&cmd_args)),
                "kind": "cmd"
            }),
        );
    }

    {
        let mut map = state_clone.lock().unwrap();
        if let Some(item) = map.get_mut(&id) {
            item.status = "starting".into();
            item.error = String::new();
        }
    }

    let id_clone = id.clone();
    let item_dir_clone = item_dir.clone();
    let out_dir_clone = out_dir.clone();
    let dup_mode_clone = dup_mode.clone();
    let final_info_path_clone = final_info_path.clone();
    let retry_base_args = short_path_fallback_args(&base_args);
    let retry_template = short_path_fallback_template(template);
    let activity = crate::io_stats::EngineActivity::new();
    let download_activity = crate::io_stats::DownloadActivity::new(id.clone());
    let current_stream_for_progress = Arc::new(Mutex::new("video".to_string()));

    std::thread::spawn(move || {
        let _activity = activity;
        let _download_activity = download_activity;
        let mut child = new_ytdlp_command();
        #[cfg(target_os = "windows")]
        {
            child.creation_flags(0x08000000);
        }
        let mut child = match child
            .args(&cmd_args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                if let Ok(mut hmap) = handles_clone.lock() {
                    if let Some(handle) = hmap.get_mut(&id_clone) {
                        handle.process_active = false;
                        handle.pid = None;
                    }
                }
                let mut map = state_clone.lock().unwrap();
                if let Some(item) = map.get_mut(&id_clone) {
                    item.status = "failed".into();
                    let raw = format!("Failed to start yt-dlp: {}", e);
                    let (friendly, raw_kept) = parse_ytdlp_error(&raw);
                    item.error = friendly;
                    item.error_raw = raw_kept;
                }
                return;
            }
        };

        let pid = child.id();
        let startup_action = {
            let mut map = state_clone.lock().unwrap();
            let mut hmap = handles_clone.lock().unwrap();
            match (map.get_mut(&id_clone), hmap.get_mut(&id_clone)) {
                (Some(item), Some(handle)) => {
                    handle.pid = Some(pid);
                    if handle.cancel_requested || item.status == "cancelled" {
                        2
                    } else if handle.pause_requested || item.status == "pausing" {
                        item.status = "paused".into();
                        handle.pause_requested = false;
                        handle.pid = None;
                        1
                    } else {
                        item.status = "downloading".into();
                        0
                    }
                }
                _ => 2,
            }
        };
        if startup_action != 0 {
            if let Err(error) = kill_pid(pid) {
                eprintln!("Could not stop yt-dlp process {pid} before it started: {error}");
            }
            if let Err(error) = child.wait() {
                eprintln!("Could not wait for stopped yt-dlp process {pid}: {error}");
            }
            if let Ok(mut hmap) = handles_clone.lock() {
                if let Some(handle) = hmap.get_mut(&id_clone) {
                    handle.pid = None;
                    handle.process_active = false;
                }
            }
            let _ = std::fs::remove_file(&final_info_path_clone);
            return;
        }

        let stderr_handle = if let Some(stderr) = child.stderr.take() {
            let app_stderr = app_handle.clone();
            let stderr_state = state_clone.clone();
            let stderr_id = id_clone.clone();
            let stderr_stream = current_stream_for_progress.clone();
            Some(std::thread::spawn(move || {
                let reader = BufReader::new(stderr);
                reader
                    .lines()
                    .map_while(|line| match line {
                        Ok(line) => Some(line),
                        Err(error) => {
                            eprintln!("Could not read yt-dlp stderr: {error}");
                            None
                        }
                    })
                    .map(|line| line.trim().to_string())
                    .filter(|line| !line.is_empty())
                    .inspect(|line| {
                        match stderr_stream.lock() {
                            Ok(stream) => update_download_progress_line(
                                line,
                                &stream,
                                &stderr_id,
                                &stderr_state,
                            ),
                            Err(error) => {
                                eprintln!("Could not read the active download stream: {error}");
                            }
                        }
                        let _ = app_stderr.emit(
                            "ytdlp-log",
                            serde_json::json!({
                                "line": line.clone(),
                                "kind": "stderr"
                            }),
                        );
                    })
                    .collect::<Vec<String>>()
            }))
        } else {
            None
        };

        let mut seen_destinations: Vec<String> = Vec::new();

        if let Some(stdout) = child.stdout.take() {
            let reader = BufReader::new(stdout);
            let mut current_stream: &str = "start";

            for line in reader.lines().map_while(|line| match line {
                Ok(line) => Some(line),
                Err(error) => {
                    eprintln!("Could not read yt-dlp stdout: {error}");
                    None
                }
            }) {
                let trimmed = line.trim();

                // Store every line in the log
                if let Ok(mut map) = state_clone.lock() {
                    if let Some(item) = map.get_mut(&id_clone) {
                        item.log.push(trimmed.to_string());
                    }
                }

                // Emit to terminal
                let _ = app_handle.emit(
                    "ytdlp-log",
                    serde_json::json!({
                        "line": trimmed.to_string(),
                        "kind": "stdout"
                    }),
                );

                // ── Phase: Merge detection ──
                if trimmed.contains("[Merger]")
                    || trimmed.contains("Merging formats")
                    || (trimmed.contains("[ffmpeg]") && trimmed.contains("Merging"))
                {
                    if let Some(pos) = trimmed.find('"') {
                        if let Some(end) = trimmed[pos + 1..].find('"') {
                            let merged_path = &trimmed[pos + 1..pos + 1 + end];
                            if !merged_path.is_empty() {
                                let lower = merged_path.to_lowercase();
                                if !seen_destinations.iter().any(|d| d.to_lowercase() == lower) {
                                    seen_destinations.push(merged_path.to_string());
                                }
                            }
                        }
                    }
                    if let Ok(mut map) = state_clone.lock() {
                        if let Some(item) = map.get_mut(&id_clone) {
                            if item.phase != "merging" && item.phase != "cleaning" {
                                item.phase = "merging".into();
                                item.status = "downloading".into();
                                item.merge_progress = 0.0;
                                item.merge_start_ms = std::time::SystemTime::now()
                                    .duration_since(std::time::UNIX_EPOCH)
                                    .map(|d| d.as_millis())
                                    .unwrap_or(0)
                                    as u64;
                                recalc_overall(item);
                            }
                        }
                    }
                    continue;
                }

                // ── Phase: Cleanup detection ──
                if trimmed.contains("Deleting original file") {
                    if let Ok(mut map) = state_clone.lock() {
                        if let Some(item) = map.get_mut(&id_clone) {
                            item.phase = "cleaning".into();
                            item.merge_progress = 100.0;
                            recalc_overall(item);
                        }
                    }
                    continue;
                }

                // ── Phase: Audio extraction/conversion ──
                // When yt-dlp converts audio (e.g. m4a→mp3), it outputs:
                // [ExtractAudio] Destination: video.mp3
                if trimmed.contains("[ExtractAudio]") && trimmed.contains("Destination:") {
                    if let Some(dest) = trimmed.split("Destination:").nth(1) {
                        let dest = dest.trim().to_string();
                        let lower = dest.to_lowercase();
                        if !dest.is_empty() {
                            // Replace the original audio destination with the converted one
                            if let Some(last) = seen_destinations.last() {
                                let last_lower = last.to_lowercase();
                                let last_is_audio = last_lower.ends_with(".m4a")
                                    || last_lower.ends_with(".aac")
                                    || last_lower.ends_with(".mp3")
                                    || last_lower.ends_with(".opus")
                                    || last_lower.ends_with(".wav")
                                    || last_lower.ends_with(".flac")
                                    || last_lower.ends_with(".ogg");
                                if last_is_audio {
                                    seen_destinations.pop();
                                }
                            }
                            if !seen_destinations.iter().any(|d| d.to_lowercase() == lower) {
                                seen_destinations.push(dest);
                            }
                        }
                    }
                    continue;
                }

                // ── Detect stream switches from Destination lines ──
                if trimmed.contains("[download] Destination:") {
                    let dest = trimmed
                        .split("Destination:")
                        .nth(1)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let lower = dest.to_lowercase();
                    let prev_stream = current_stream;

                    if lower.ends_with(".m4a")
                        || lower.ends_with(".aac")
                        || lower.ends_with(".mp3")
                        || lower.ends_with(".opus")
                        || lower.ends_with(".wav")
                        || lower.ends_with(".flac")
                        || lower.ends_with(".ogg")
                    {
                        current_stream = "audio";
                    } else {
                        if current_stream == "start" {
                            current_stream = "video";
                        } else if current_stream == "video" {
                            current_stream = "audio";
                        }
                    }

                    if !seen_destinations.iter().any(|d| d.to_lowercase() == lower) {
                        seen_destinations.push(dest);
                    }

                    if current_stream != prev_stream && prev_stream != "start" {
                        if let Ok(mut map) = state_clone.lock() {
                            if let Some(item) = map.get_mut(&id_clone) {
                                item.multi_stream = true;
                                item.phase = "downloading_audio".into();
                                recalc_overall(item);
                            }
                        }
                    } else if current_stream == "video" && prev_stream == "start" {
                        if let Ok(mut map) = state_clone.lock() {
                            if let Some(item) = map.get_mut(&id_clone) {
                                item.phase = "downloading_video".into();
                            }
                        }
                    }
                    match current_stream_for_progress.lock() {
                        Ok(mut stream) => *stream = current_stream.to_string(),
                        Err(error) => {
                            eprintln!("Could not update the active download stream: {error}");
                        }
                    }
                    continue;
                }

                // ── Cache-hit: file already on disk (no Destination line) ──
                if trimmed.starts_with("[download]")
                    && trimmed.contains("has already been downloaded")
                {
                    if let Some(rest) = trimmed.split("[download]").nth(1) {
                        let path = rest
                            .trim()
                            .trim_end_matches("has already been downloaded")
                            .trim();
                        let lower = path.to_lowercase();
                        if !path.is_empty()
                            && !seen_destinations.iter().any(|d| d.to_lowercase() == lower)
                        {
                            seen_destinations.push(path.to_string());
                        }
                    }
                    continue;
                }

                update_download_progress_line(trimmed, current_stream, &id_clone, &state_clone);
            }
        }

        let stderr_lines = stderr_handle
            .map(|handle| handle.join().unwrap_or_default())
            .unwrap_or_default();

        let result = child.wait();

        let (cancel_requested, pause_requested) = {
            let mut hmap = handles_clone.lock().unwrap();
            match hmap.get_mut(&id_clone) {
                Some(handle) => {
                    handle.pid = None;
                    handle.process_active = false;
                    let pause_requested = handle.pause_requested;
                    handle.pause_requested = false;
                    (handle.cancel_requested, pause_requested)
                }
                None => (false, false),
            }
        };

        let exit_code = result
            .as_ref()
            .map(|e| e.code())
            .ok()
            .flatten()
            .unwrap_or(-1);
        if !stderr_lines.is_empty() {
            let stderr_output = stderr_lines.join("\n");
            eprintln!(
                "[ytdlp] exit_code: {} stderr:\n{}",
                exit_code, stderr_output
            );
        } else {
            eprintln!("[ytdlp] exit_code: {}", exit_code);
        }

        let errno_22 = reports_errno_22(&stderr_lines);
        let unsuccessful = result
            .as_ref()
            .map(|status| !status.success())
            .unwrap_or(true);
        let finalized_output_exists = std::fs::read_to_string(&final_info_path_clone)
            .ok()
            .is_some_and(|paths| {
                paths
                    .lines()
                    .map(str::trim)
                    .filter(|path| !path.is_empty())
                    .any(|path| {
                        std::fs::metadata(path)
                            .map(|metadata| metadata.is_file() && metadata.len() > 0)
                            .unwrap_or(false)
                    })
            });
        if !short_path_retry
            && unsuccessful
            && errno_22
            && !finalized_output_exists
            && !cancel_requested
            && !pause_requested
        {
            let cleanup = std::fs::remove_dir_all(&item_dir_clone);
            let cleanup_succeeded = match cleanup {
                Ok(()) => true,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
                Err(error) => {
                    eprintln!(
                        "[ytdlp] Could not clear the failed attempt before retrying: {error}"
                    );
                    false
                }
            };

            if cleanup_succeeded {
                let retry_started = {
                    let mut map = state_clone.lock().unwrap();
                    let mut handles = handles_clone.lock().unwrap();
                    match (map.get_mut(&id_clone), handles.get_mut(&id_clone)) {
                        (Some(item), Some(handle))
                            if !handle.cancel_requested
                                && !handle.pause_requested
                                && item.status != "cancelled"
                                && item.status != "pausing" =>
                        {
                            item.status = "starting".into();
                            item.phase = "downloading_video".into();
                            item.video = StreamProgress {
                                percent: 0.0,
                                speed: "-".into(),
                                eta: "-".into(),
                                bytes: 0,
                            };
                            item.audio = item.video.clone();
                            item.merge_progress = 0.0;
                            item.overall_progress = 0.0;
                            item.progress = "0%".into();
                            item.percent = 0.0;
                            item.progress_known = false;
                            item.speed = "-".into();
                            item.eta = "-".into();
                            item.filesize = "-".into();
                            item.bytes_downloaded = 0;
                            item.total_bytes = item.estimated_total_bytes;
                            item.multi_stream = false;
                            item.error.clear();
                            item.error_raw.clear();
                            item.output_filename.clear();
                            item.output_path.clear();
                            item.completed_files.clear();
                            item.merge_start_ms = 0;
                            item.log.push(
                                "yt-dlp reported [Errno 22]; retrying once with a shortened filename."
                                    .into(),
                            );

                            handle.args = retry_base_args.clone();
                            handle.output_template = retry_template.clone();
                            handle.process_active = true;
                            handle.pid = None;
                            true
                        }
                        _ => false,
                    }
                };

                if retry_started {
                    let _ = app_handle.emit(
                        "ytdlp-log",
                        serde_json::json!({
                            "line": "⚠ yt-dlp reported [Errno 22]; retrying once with a shortened, restricted filename.",
                            "kind": "info"
                        }),
                    );
                    let _ = std::fs::remove_file(&final_info_path_clone);
                    drop(_activity);
                    drop(_download_activity);
                    spawn_ytdlp_process(
                        id_clone,
                        retry_base_args,
                        state_clone,
                        handles_clone,
                        YtDlpProcessOptions {
                            is_resume,
                            output_template: Some(retry_template),
                            short_path_retry: true,
                        },
                        app_handle,
                    );
                    return;
                }
            }
        }

        let mut map = state_clone.lock().unwrap();

        if let Some(item) = map.get_mut(&id_clone) {
            if pause_requested || item.status == "pausing" {
                item.status = "paused".into();
                let _ = std::fs::remove_file(&final_info_path_clone);
                return;
            }
            if item.status == "paused" || item.status == "cancelled" || cancel_requested {
                let _ = std::fs::remove_file(&final_info_path_clone);
                return;
            }

            item.status = match &result {
                Ok(exit) if exit.success() => "processing".into(),
                _ => "failed".into(),
            };

            // Phantom-failure recovery: yt-dlp can exit non-zero even after
            // the media is fully written — auxiliary post-processing fetches
            // (e.g. the thumbnail download for --embed-thumbnail) sometimes
            // hit HTTP 403 from the CDN while the merged file on disk is
            // complete. If the final file exists with content, treat the
            // download as successful instead of reporting a false failure.
            if item.status == "failed" {
                let exact = std::fs::read_to_string(&final_info_path_clone)
                    .ok()
                    .map(|s| s.trim_start_matches('\u{FEFF}').trim().to_string())
                    .filter(|s| !s.is_empty());
                let candidate = exact.or_else(|| seen_destinations.last().cloned());
                if let Some(path) = candidate {
                    let has_content = std::fs::metadata(&path)
                        .map(|m| m.is_file() && m.len() > 0)
                        .unwrap_or(false);
                    if has_content {
                        item.status = "processing".into();
                        let _ = app_handle.emit(
                            "ytdlp-log",
                            serde_json::json!({
                                "line": "⚠ yt-dlp reported an error after the file was written \
                                         (often a thumbnail/embed CDN 403) — marked as completed"
                                    .to_string(),
                                "kind": "info"
                            }),
                        );
                    }
                }
            }

            if item.status == "processing" {
                item.phase = "postprocessing".into();
                item.speed = "-".into();
                item.eta = "-".into();
                item.video.speed = "-".into();
                item.audio.speed = "-".into();
                item.video.eta = "-".into();
                item.audio.eta = "-".into();
                let combined = item.video.bytes + item.audio.bytes;
                if combined > 0 {
                    item.bytes_downloaded = combined;
                    item.total_bytes = combined;
                    item.filesize = format_bytes_decimal(combined);
                }
                // Best-known path before the exact post-move value arrives:
                // the last Destination/Merger line yt-dlp printed. Its stdout
                // is cp1252 (lossy for chars like ｜) — refined below via the
                // --print-to-file result / directory scan. Never store the
                // intermediate stream files; output_filename is derived from
                // the final path only.
                if let Some(final_destination) = seen_destinations.last().cloned() {
                    if used_item_dir {
                        if let Some(name) = std::path::Path::new(&final_destination)
                            .file_name()
                            .and_then(|n| n.to_str())
                        {
                            item.output_path = format!("{}/{}", out_dir_clone, name);
                        }
                    } else {
                        item.output_path = final_destination;
                    }
                }
            }

            if item.status == "failed" {
                let full_stderr = stderr_lines.join("\n");
                let (friendly, raw) = parse_ytdlp_error(&full_stderr);
                item.error = friendly;
                item.error_raw = raw;
            }
        }

        let final_status = map.get(&id_clone).map(|i| i.status.clone());
        drop(map);

        let mut moved_files = Vec::new();
        if used_item_dir && final_status.as_deref() == Some("processing") {
            handle_webm_audio_merge(&item_dir_clone);
            let move_result = move_finished_files(&item_dir_clone, &out_dir_clone, &dup_mode_clone);

            let moved: Vec<String> = match move_result {
                Ok(moved) => moved,
                Err(err) => {
                    // Duplicate Handling: Abort — the target file already
                    // exists, so discard the freshly downloaded copy and
                    // surface the error in the queue UI.
                    let mut map2 = state_clone.lock().unwrap();
                    if let Some(item) = map2.get_mut(&id_clone) {
                        item.status = "failed".into();
                        item.error = err.clone();
                        item.error_raw = err.clone();
                        let existing_path = err
                            .strip_prefix("Download aborted — file already exists: ")
                            .unwrap_or_default();
                        item.output_path = existing_path.to_string();
                        item.output_filename = std::path::Path::new(existing_path)
                            .file_name()
                            .map(|name| name.to_string_lossy().into_owned())
                            .unwrap_or_default();
                    }
                    drop(map2);
                    let _ = app_handle.emit(
                        "ytdlp-log",
                        serde_json::json!({
                            "line": format!("✗ Download failed — {}", err),
                            "kind": "info"
                        }),
                    );
                    let _ = std::fs::remove_file(&final_info_path_clone);
                    let _ = std::fs::remove_dir_all(&item_dir_clone);
                    return;
                }
            };
            moved_files = moved.clone();

            let mut map2 = state_clone.lock().unwrap();
            if let Some(item) = map2.get_mut(&id_clone) {
                let combined = item.video.bytes + item.audio.bytes;
                if combined > 0 {
                    item.bytes_downloaded = combined;
                    item.total_bytes = combined;
                    item.filesize = format_bytes_decimal(combined);
                }

                if !moved.is_empty() {
                    let best = moved
                        .iter()
                        .max_by_key(|p| -> u64 {
                            std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
                        })
                        .cloned()
                        .unwrap_or_default();
                    if !best.is_empty() {
                        item.output_filename = std::path::Path::new(&best)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("")
                            .to_string();
                        item.output_path = best;
                    }
                }
            }
            drop(map2);

            let _ = std::fs::remove_dir_all(&item_dir_clone);
        }

        // ── Finalize the recorded output path ──
        // stdout-derived paths can be lossy (cp1252 drops chars like the
        // fullwidth ｜ yt-dlp uses for | in titles), so prefer the exact path
        // reported via --print-to-file (filesystem UTF-8), then repair against
        // the real directory contents if the recorded path doesn't exist.
        let exact_final_paths = std::fs::read_to_string(&final_info_path_clone)
            .ok()
            .map(|contents| {
                contents
                    .trim_start_matches('\u{FEFF}')
                    .lines()
                    .map(str::trim)
                    .filter(|path| !path.is_empty())
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let exact_final = exact_final_paths.first().cloned();
        let _ = std::fs::remove_file(&final_info_path_clone);

        if final_status.as_deref() == Some("processing") {
            let mut map2 = state_clone.lock().unwrap();
            if let Some(item) = map2.get_mut(&id_clone) {
                // For used_item_dir downloads the files were just moved by us —
                // the move branch already recorded real paths, so only the
                // direct -o flow takes yt-dlp's reported final location.
                if !used_item_dir {
                    if let Some(exact) = exact_final {
                        item.output_path = exact;
                    } else if !item.output_path.is_empty()
                        && !std::path::Path::new(&item.output_path).exists()
                    {
                        if let Some(found) = resolve_lossy_path(&item.output_path) {
                            item.output_path = found;
                        }
                    }
                }

                if !item.output_path.is_empty() {
                    let name = std::path::Path::new(&item.output_path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| n.to_string());
                    if let Some(name) = name {
                        item.output_filename = name;
                    }
                }

                match std::fs::metadata(&item.output_path) {
                    Ok(metadata) if metadata.is_file() && metadata.len() > 0 => {
                        item.bytes_downloaded = metadata.len();
                        item.total_bytes = metadata.len();
                        item.filesize = format_bytes_decimal(metadata.len());
                        item.status = "done".into();
                        item.phase = "completed".into();
                        item.merge_progress = 100.0;
                        item.overall_progress = 100.0;
                    }
                    Ok(_) => {
                        item.status = "failed".into();
                        item.error =
                            "The completed download did not produce a non-empty output file."
                                .into();
                        item.error_raw = item.error.clone();
                    }
                    Err(error) => {
                        item.status = "failed".into();
                        item.error =
                            format!("Could not verify the completed download output file: {error}");
                        item.error_raw = item.error.clone();
                    }
                }

                if item.status == "done" {
                    let mut paths = Vec::new();
                    for exact in &exact_final_paths {
                        let exact_path = std::path::PathBuf::from(exact);
                        let resolved = if exact_path.is_file() {
                            Some(exact_path)
                        } else {
                            let expected_name = exact_path.file_name();
                            expected_name.and_then(|name| {
                                moved_files.iter().find_map(|candidate| {
                                    let candidate_path = std::path::PathBuf::from(candidate);
                                    (!paths.contains(&candidate_path)
                                        && same_final_output_name(
                                            &candidate_path,
                                            std::path::Path::new(name),
                                        ))
                                    .then_some(candidate_path)
                                })
                            })
                        };
                        if let Some(path) = resolved {
                            if !paths.contains(&path) {
                                paths.push(path);
                            }
                        }
                    }
                    if paths.is_empty() && !item.output_path.is_empty() {
                        paths.push(std::path::PathBuf::from(&item.output_path));
                    }

                    item.completed_files = paths
                        .into_iter()
                        .filter_map(|path| {
                            let metadata = std::fs::metadata(&path).ok()?;
                            if !metadata.is_file() || metadata.len() == 0 {
                                return None;
                            }
                            let output_path = path.to_string_lossy().into_owned();
                            let output_filename = path
                                .file_name()
                                .map(|name| name.to_string_lossy().into_owned())
                                .unwrap_or_default();
                            Some(CompletedOutput {
                                output_filename,
                                output_path,
                                bytes: metadata.len(),
                            })
                        })
                        .collect();
                }
            }
        }

        // Surface the final outcome in the Output terminal. Without this the
        // panel just stops on yt-dlp's last stdout line ([Metadata], [Merger],
        // ...) and gives no indication whether the download succeeded.
        {
            let map = state_clone.lock().unwrap();
            if let Some(item) = map.get(&id_clone) {
                let line = if item.status == "done" {
                    if item.output_filename.is_empty() {
                        "✓ Download completed".to_string()
                    } else {
                        format!("✓ Download completed — {}", item.output_filename)
                    }
                } else if item.status == "failed" {
                    format!("✗ Download failed — {}", item.error)
                } else {
                    String::new()
                };
                if !line.is_empty() {
                    let _ = app_handle.emit(
                        "ytdlp-log",
                        serde_json::json!({
                            "line": line,
                            "kind": "info"
                        }),
                    );
                }
            }
        }
    });
}

// ─────────────────────────────────────────────
// LOSSY-PATH REPAIR
// ─────────────────────────────────────────────
// yt-dlp's stdout is cp1252 on Windows, which silently drops characters it
// can't represent — most notably the fullwidth ｜ (U+FF5C) it substitutes for
// | in filenames. Paths parsed from Destination/Merger lines can therefore
// miss characters that ARE in the real filename on disk. Compare after
// removing the unsafe set from both sides to reattach the recorded path.

fn lossy_normalize(s: &str) -> String {
    s.chars()
        .filter(|c| {
            !matches!(
                c,
                '|' | '\u{FF5C}'
                    | '/'
                    | '\u{29F8}'
                    | '\u{FF0F}'
                    | '\\'
                    | '\u{29F9}'
                    | '\u{FF3C}'
                    | ':'
                    | '\u{FF1A}'
                    | '*'
                    | '\u{FF0A}'
                    | '?'
                    | '\u{FF1F}'
                    | '"'
                    | '\u{FF02}'
                    | '<'
                    | '\u{FF1C}'
                    | '>'
                    | '\u{FF1E}'
            )
        })
        .collect::<String>()
        .to_lowercase()
}

fn resolve_lossy_path(captured: &str) -> Option<String> {
    let path = std::path::Path::new(captured);
    let parent = path.parent()?;
    let target = path.file_name().and_then(|n| n.to_str())?;
    let target_norm = lossy_normalize(target);
    if target_norm.is_empty() {
        return None;
    }
    let target_stem = std::path::Path::new(&target_norm)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();

    let mut stem_match: Option<String> = None;
    for entry in std::fs::read_dir(parent).ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let norm = lossy_normalize(&name);
        if norm == target_norm {
            return Some(entry.path().to_string_lossy().into_owned());
        }
        if stem_match.is_none() && !target_stem.is_empty() {
            let stem = std::path::Path::new(&norm)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            if stem == target_stem {
                stem_match = Some(entry.path().to_string_lossy().into_owned());
            }
        }
    }
    stem_match
}

// ─────────────────────────────────────────────
// WEBM AUDIO POSTPROCESSING
// ─────────────────────────────────────────────

fn handle_webm_audio_merge(item_dir: &str) {
    let mut webm_file: Option<std::path::PathBuf> = None;
    let mut audio_file: Option<std::path::PathBuf> = None;

    fn walk(
        dir: &std::path::Path,
        webm_file: &mut Option<std::path::PathBuf>,
        audio_file: &mut Option<std::path::PathBuf>,
    ) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, webm_file, audio_file);
                continue;
            }
            let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            match ext {
                "webm" if webm_file.is_none() => *webm_file = Some(path),
                "m4a" if audio_file.is_none() => *audio_file = Some(path),
                _ => {}
            }
        }
    }

    walk(
        std::path::Path::new(item_dir),
        &mut webm_file,
        &mut audio_file,
    );

    if let (Some(video), Some(audio)) = (webm_file, audio_file) {
        let video_path = &video;
        let audio_path = &audio;
        let video_name = video_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("video.webm");
        let output_path = video_path.with_file_name(format!(
            "{}.merged.webm",
            video_name.trim_end_matches(".webm")
        ));

        println!(
            "[webm-postprocess] Merging {} + {}",
            video.to_string_lossy(),
            audio.to_string_lossy()
        );

        let mut cmd = Command::new("ffmpeg");
        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(0x08000000);
        }

        let spawned = cmd
            .args([
                "-i",
                video_path.to_str().unwrap_or(""),
                "-i",
                audio_path.to_str().unwrap_or(""),
                "-c:v",
                "copy",
                "-c:a",
                "libopus",
                "-b:a",
                "128k",
                "-y",
                output_path.to_str().unwrap_or(""),
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();

        let result = match spawned {
            Ok(child) => {
                crate::io_stats::track_ffmpeg(child.id());
                child.wait_with_output()
            }
            Err(e) => Err(e),
        };

        match result {
            Ok(output) => {
                let exit_code = output.status.code().unwrap_or(-1);
                if exit_code == 0 {
                    eprintln!("[webm-postprocess] Merge successful");
                    let _ = std::fs::remove_file(video_path);
                    let _ = std::fs::rename(&output_path, video_path);
                    let _ = std::fs::remove_file(audio_path);
                } else {
                    let stderr = String::from_utf8_lossy(&output.stderr);
                    eprintln!(
                        "[webm-postprocess] Merge failed (exit {}): {}",
                        exit_code, stderr
                    );
                }
            }
            Err(e) => {
                eprintln!("[webm-postprocess] Merge error: {}", e);
            }
        }
    }
}

fn same_final_output_name(candidate: &std::path::Path, expected: &std::path::Path) -> bool {
    if candidate.file_name() == expected.file_name() {
        return true;
    }

    let candidate_extension = candidate
        .extension()
        .map(|extension| extension.to_string_lossy().to_ascii_lowercase());
    let expected_extension = expected
        .extension()
        .map(|extension| extension.to_string_lossy().to_ascii_lowercase());
    if candidate_extension != expected_extension {
        return false;
    }

    let Some(candidate_stem) = candidate.file_stem().and_then(|stem| stem.to_str()) else {
        return false;
    };
    let Some(expected_stem) = expected.file_stem().and_then(|stem| stem.to_str()) else {
        return false;
    };
    let base_stem = candidate_stem
        .rsplit_once(" (")
        .and_then(|(base, suffix)| {
            suffix
                .strip_suffix(')')
                .and_then(|number| number.parse::<u32>().ok())
                .map(|_| base)
        })
        .unwrap_or(candidate_stem);
    base_stem.eq_ignore_ascii_case(expected_stem)
}

fn move_finished_files(
    item_dir: &str,
    out_dir: &str,
    dup_mode: &str,
) -> Result<Vec<String>, String> {
    let _guard = DOWNLOAD_FINALIZATION_LOCK
        .lock()
        .map_err(|error| format!("Could not lock download finalization: {error}"))?;
    std::fs::create_dir_all(out_dir)
        .map_err(|error| format!("Could not create the output directory: {error}"))?;
    let partial_suffixes = [".part", ".ytdl", ".part-Frag", ".temp"];

    fn collect_files(
        dir: &std::path::Path,
        partial_suffixes: &[&str; 4],
        files: &mut Vec<std::path::PathBuf>,
    ) -> Result<(), String> {
        let entries = std::fs::read_dir(dir)
            .map_err(|error| format!("Could not inspect downloaded files: {error}"))?;
        for entry in entries {
            let entry =
                entry.map_err(|error| format!("Could not inspect a downloaded file: {error}"))?;
            let path = entry.path();
            if path.is_dir() {
                collect_files(&path, partial_suffixes, files)?;
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };

            if partial_suffixes.iter().any(|sfx| name.contains(sfx)) {
                continue;
            }
            files.push(path);
        }
        Ok(())
    }

    let root = std::path::Path::new(item_dir);
    let output_root = std::path::Path::new(out_dir);
    let mut files = Vec::new();
    collect_files(root, &partial_suffixes, &mut files)?;
    files.sort();

    if dup_mode == "abort" {
        for source in &files {
            let relative = source.strip_prefix(root).unwrap_or(source);
            let destination = output_root.join(relative);
            if path_entry_exists(&destination)? {
                return Err(format!(
                    "Download aborted — file already exists: {}",
                    destination.to_string_lossy()
                ));
            }
        }
    }

    let mut moved = Vec::new();
    for source in files {
        let relative = source.strip_prefix(root).unwrap_or(&source);
        let destination = output_root.join(relative);
        let final_path = place_downloaded_file_locked(&source, &destination, dup_mode)?;
        moved.push(final_path.to_string_lossy().into_owned());
    }
    Ok(moved)
}

static DOWNLOAD_FINALIZATION_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
fn place_downloaded_file(
    source: &std::path::Path,
    destination: &std::path::Path,
    mode: &str,
) -> Result<std::path::PathBuf, String> {
    let _guard = DOWNLOAD_FINALIZATION_LOCK
        .lock()
        .map_err(|error| format!("Could not lock download finalization: {error}"))?;
    place_downloaded_file_locked(source, destination, mode)
}

fn place_downloaded_file_locked(
    source: &std::path::Path,
    destination: &std::path::Path,
    mode: &str,
) -> Result<std::path::PathBuf, String> {
    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("Could not create the output directory: {error}"))?;
    }

    match mode {
        "abort" => {
            match place_without_overwriting(source, destination) {
                Ok(linked) => {
                    if linked {
                        finish_linked_move(source, destination)?;
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    return Err(format!(
                        "Download aborted — file already exists: {}",
                        destination.to_string_lossy()
                    ));
                }
                Err(error) => {
                    return Err(format!(
                        "Could not safely create the output file {}: {error}",
                        destination.display()
                    ));
                }
            }
            Ok(destination.to_path_buf())
        }
        "replace" => replace_downloaded_file(source, destination),
        _ => {
            for index in 0..=100_000 {
                let candidate = numbered_destination(destination, index);
                match place_without_overwriting(source, &candidate) {
                    Ok(linked) => {
                        if linked {
                            finish_linked_move(source, &candidate)?;
                        }
                        return Ok(candidate);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(error) => {
                        return Err(format!(
                            "Could not safely create the output file {}: {error}",
                            candidate.display()
                        ));
                    }
                }
            }
            Err(format!(
                "Could not find an unused filename for {}.",
                destination.display()
            ))
        }
    }
}

fn replace_downloaded_file(
    source: &std::path::Path,
    destination: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    loop {
        if path_entry_exists(destination)? {
            match std::fs::symlink_metadata(destination) {
                Ok(metadata) if metadata.file_type().is_dir() => {
                    return Err(format!(
                        "Could not replace the output path because it is a directory: {}",
                        destination.display()
                    ));
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => {
                    return Err(format!(
                        "Could not inspect the existing output path {}: {error}",
                        destination.display()
                    ));
                }
            }
            let backup = destination.with_file_name(format!(
                ".vid-dl-backup-{}-{}",
                uuid::Uuid::new_v4(),
                destination
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
            ));
            match std::fs::rename(destination, &backup) {
                Ok(()) => {
                    let linked = match place_without_overwriting(source, destination) {
                        Ok(linked) => linked,
                        Err(error) => {
                            if let Err(restore_error) = std::fs::rename(&backup, destination) {
                                return Err(format!(
                                    "Could not replace {} ({error}) or restore its original file ({}). The original is preserved at {}.",
                                    destination.display(),
                                    restore_error,
                                    backup.display()
                                ));
                            }
                            if error.kind() == std::io::ErrorKind::AlreadyExists {
                                continue;
                            }
                            return Err(format!(
                                "Could not safely replace {}: {error}",
                                destination.display()
                            ));
                        }
                    };
                    if linked {
                        if let Err(error) = finish_linked_move(source, destination) {
                            if let Err(restore_error) = std::fs::rename(&backup, destination) {
                                return Err(format!(
                                    "{error}; the original file is preserved at {} because restoration failed: {restore_error}",
                                    backup.display()
                                ));
                            }
                            return Err(error);
                        }
                    }
                    if let Err(error) = std::fs::remove_file(&backup) {
                        eprintln!(
                            "Replaced output, but could not remove backup {}: {error}",
                            backup.display()
                        );
                    }
                    return Ok(destination.to_path_buf());
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => {
                    return Err(format!(
                        "Could not preserve the existing file before replacing it: {error}"
                    ));
                }
            }
        } else {
            match place_without_overwriting(source, destination) {
                Ok(linked) => {
                    if linked {
                        finish_linked_move(source, destination)?;
                    }
                    return Ok(destination.to_path_buf());
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => {
                    return Err(format!(
                        "Could not safely create the replacement file {}: {error}",
                        destination.display()
                    ));
                }
            }
        }
    }
}

fn place_without_overwriting(
    source: &std::path::Path,
    destination: &std::path::Path,
) -> std::io::Result<bool> {
    match std::fs::hard_link(source, destination) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Err(error),
        Err(error) => {
            #[cfg(target_os = "windows")]
            {
                // Windows rename fails atomically when the destination exists
                // and works on filesystems that do not provide hard links.
                match std::fs::rename(source, destination) {
                    Ok(()) => Ok(false),
                    Err(rename_error) => {
                        if rename_error.kind() == std::io::ErrorKind::AlreadyExists {
                            Err(rename_error)
                        } else {
                            Err(error)
                        }
                    }
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                Err(error)
            }
        }
    }
}

fn path_entry_exists(path: &std::path::Path) -> Result<bool, String> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!(
            "Could not check the output path {}: {error}",
            path.display()
        )),
    }
}

fn finish_linked_move(
    source: &std::path::Path,
    destination: &std::path::Path,
) -> Result<(), String> {
    if let Err(error) = std::fs::remove_file(source) {
        let _ = std::fs::remove_file(destination);
        return Err(format!(
            "The output file was created but the temporary copy could not be removed: {error}"
        ));
    }
    Ok(())
}

fn numbered_destination(destination: &std::path::Path, index: usize) -> std::path::PathBuf {
    if index == 0 {
        return destination.to_path_buf();
    }
    let stem = destination
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("file");
    let extension = destination
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| format!(".{extension}"))
        .unwrap_or_default();
    destination.with_file_name(format!("{stem} ({index}){extension}"))
}

#[cfg(test)]
mod duplicate_handling_tests {
    use super::{
        existing_abort_destination, move_finished_files, numbered_destination,
        place_downloaded_file, reports_errno_22, resolve_download_output,
        resolve_typed_output_templates, same_final_output_name, short_path_fallback_args,
        short_path_fallback_template, split_output_pattern,
    };
    use std::{fs, path::PathBuf, thread};

    fn test_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("vid-dl-{name}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn write_file(path: &std::path::Path, value: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, value).unwrap();
    }

    #[test]
    fn typed_subtitle_output_is_preserved_and_scoped_to_item_directory() {
        let args = vec![
            "--output".to_string(),
            "subtitle:%(title)s [%(id)s].%(ext)s".to_string(),
            "-f".to_string(),
            "best".to_string(),
            "https://example.com/video".to_string(),
        ];
        let (_, template, mut remaining) =
            resolve_download_output(args, "fallback.%(ext)s".into()).unwrap();

        assert_eq!(template, "fallback.%(ext)s");
        assert_eq!(remaining[0], "--output");

        resolve_typed_output_templates(&mut remaining, "C:/Downloads/.tmp_item");
        let expected_path =
            PathBuf::from("C:/Downloads/.tmp_item").join("%(title)s [%(id)s].%(ext)s");
        assert_eq!(
            remaining[1],
            format!("subtitle:{}", expected_path.to_string_lossy())
        );
    }

    #[test]
    fn errno_22_fallback_shortens_title_and_restricts_filenames() {
        assert!(reports_errno_22(&[
            "[Errno 22] Invalid argument".into(),
            "Exception ignored while flushing sys.stdout".into()
        ]));
        assert!(!reports_errno_22(&["HTTP Error 403: Forbidden".into()]));
        assert_eq!(
            short_path_fallback_template("%(title)s [%(id)s].%(ext)s"),
            "%(title).80s [%(id)s].%(ext)s"
        );
        assert_eq!(
            short_path_fallback_template("%(uploader)s/%(id)s.%(ext)s"),
            "%(title).80s [%(id)s] [%(height)sp].%(ext)s"
        );
        assert_eq!(
            short_path_fallback_args(&[
                "--output".into(),
                "subtitle:%(title)s.srt".into(),
                "--force-ipv4".into()
            ]),
            vec![
                "--output",
                "subtitle:%(title).80s.srt",
                "--force-ipv4",
                "--restrict-filenames"
            ]
        );
        assert_eq!(
            short_path_fallback_args(&["--restrict-filenames".into()]),
            vec!["--restrict-filenames"]
        );
    }

    #[test]
    fn completed_output_paths_resolve_numbered_collision_names() {
        assert!(same_final_output_name(
            std::path::Path::new("playlist item (2).mp4"),
            std::path::Path::new("playlist item.mp4")
        ));
        assert!(!same_final_output_name(
            std::path::Path::new("playlist item (2).mkv"),
            std::path::Path::new("playlist item.mp4")
        ));
    }

    #[test]
    fn rename_selects_a_unique_name_and_preserves_extension() {
        let root = test_root("rename");
        let source = root.join("source.tmp");
        let destination = root.join("video.mkv");
        write_file(&destination, "original");
        write_file(&source, "first");

        let first = place_downloaded_file(&source, &destination, "rename").unwrap();
        assert_eq!(first, numbered_destination(&destination, 1));
        assert_eq!(fs::read_to_string(&first).unwrap(), "first");

        write_file(&source, "second");
        let second = place_downloaded_file(&source, &destination, "rename").unwrap();
        assert_eq!(second, numbered_destination(&destination, 2));
        assert_eq!(fs::read_to_string(&second).unwrap(), "second");
        assert_eq!(fs::read_to_string(destination).unwrap(), "original");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn concurrent_renames_do_not_overwrite_each_other() {
        let root = test_root("concurrent-rename");
        let destination = root.join("video.webm");
        let mut workers = Vec::new();
        for index in 0..8 {
            let source = root.join(format!("source-{index}.tmp"));
            write_file(&source, &format!("content-{index}"));
            let target = destination.clone();
            workers.push(thread::spawn(move || {
                place_downloaded_file(&source, &target, "rename").unwrap()
            }));
        }

        let paths: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        let unique: std::collections::HashSet<_> = paths.iter().collect();
        assert_eq!(unique.len(), 8);
        assert!(paths.iter().all(|path| path.is_file()));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn abort_preserves_existing_destination_and_staged_source() {
        let root = test_root("abort");
        let source = root.join("source.tmp");
        let destination = root.join("video.mp4");
        write_file(&source, "new");
        write_file(&destination, "existing");

        let error = place_downloaded_file(&source, &destination, "abort").unwrap_err();
        assert!(error.contains("already exists"));
        assert!(error.contains(destination.to_string_lossy().as_ref()));
        assert_eq!(fs::read_to_string(source).unwrap(), "new");
        assert_eq!(fs::read_to_string(destination).unwrap(), "existing");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn abort_preflight_finds_existing_target_without_download_staging() {
        let root = test_root("abort-preflight-existing");
        let destination = root.join("video.mp4");
        write_file(&destination, "existing");

        let found =
            existing_abort_destination(&[destination.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(found.as_deref(), Some(destination.as_path()));
        assert_eq!(fs::read_to_string(destination).unwrap(), "existing");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn abort_preflights_every_file_before_moving_sidecars() {
        let root = test_root("abort-preflight");
        let staged = root.join("staged");
        let output = root.join("output");
        write_file(&staged.join("captions.srt"), "new captions");
        write_file(&staged.join("video.mp4"), "new video");
        write_file(&output.join("video.mp4"), "existing video");

        let error =
            move_finished_files(staged.to_str().unwrap(), output.to_str().unwrap(), "abort")
                .unwrap_err();
        assert!(error.contains("already exists"));
        assert!(!output.join("captions.srt").exists());
        assert_eq!(
            fs::read_to_string(output.join("video.mp4")).unwrap(),
            "existing video"
        );
        assert_eq!(
            fs::read_to_string(staged.join("captions.srt")).unwrap(),
            "new captions"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn replace_installs_new_content_and_removes_old_content() {
        let root = test_root("replace");
        let source = root.join("source.tmp");
        let destination = root.join("video.mp4");
        write_file(&source, "new");
        write_file(&destination, "existing");

        let final_path = place_downloaded_file(&source, &destination, "replace").unwrap();
        assert_eq!(final_path, destination);
        assert_eq!(fs::read_to_string(destination).unwrap(), "new");
        assert!(!source.exists());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn replace_refuses_to_replace_a_directory() {
        let root = test_root("replace-directory");
        let source = root.join("source.tmp");
        let destination = root.join("video.mp4");
        fs::create_dir_all(&destination).unwrap();
        write_file(&destination.join("keep.txt"), "keep");
        write_file(&source, "new");

        let error = place_downloaded_file(&source, &destination, "replace").unwrap_err();
        assert!(error.contains("is a directory"));
        assert_eq!(
            fs::read_to_string(destination.join("keep.txt")).unwrap(),
            "keep"
        );
        assert_eq!(fs::read_to_string(source).unwrap(), "new");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn move_preserves_nested_output_template_directories() {
        let root = test_root("nested");
        let staged = root.join("staged");
        let output = root.join("output");
        let source = staged.join("channel").join("video.mp4");
        write_file(&source, "video");

        let moved =
            move_finished_files(staged.to_str().unwrap(), output.to_str().unwrap(), "rename")
                .unwrap();
        assert_eq!(
            moved,
            vec![output
                .join("channel")
                .join("video.mp4")
                .to_string_lossy()
                .into_owned()]
        );
        assert_eq!(
            fs::read_to_string(output.join("channel").join("video.mp4")).unwrap(),
            "video"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn supplied_output_arguments_are_staged_and_removed_from_yt_dlp_args() {
        let root = test_root("output-argument");
        let output = root
            .join("custom")
            .join("%(uploader)s")
            .join("%(title)s.mp4");
        let args = vec![
            "--no-playlist".to_string(),
            "-o".to_string(),
            output.to_string_lossy().into_owned(),
            "https://example.invalid/video".to_string(),
        ];

        let (directory, template, normalized) =
            resolve_download_output(args, "fallback.%(ext)s".into()).unwrap();
        assert_eq!(
            directory,
            root.join("custom").to_string_lossy().into_owned()
        );
        assert_eq!(
            template,
            PathBuf::from("%(uploader)s")
                .join("%(title)s.mp4")
                .to_string_lossy()
                .into_owned()
        );
        assert_eq!(
            normalized,
            vec!["--no-playlist", "https://example.invalid/video"]
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn output_pattern_without_tokens_uses_its_parent_folder() {
        let root = test_root("plain-output");
        let path = root.join("folder").join("movie.mp4");
        let (directory, template) =
            split_output_pattern(path.to_str().unwrap(), root.to_str().unwrap()).unwrap();
        assert_eq!(
            directory,
            root.join("folder").to_string_lossy().into_owned()
        );
        assert_eq!(template, "movie.mp4");
        fs::remove_dir_all(root).unwrap();
    }
}

// ─────────────────────────────────────────────
// PAUSE / RESUME / CANCEL
// ─────────────────────────────────────────────

#[tauri::command]
pub fn pause_download(
    id: String,
    state: State<ProcessMap>,
    handles: State<HandleMap>,
) -> Result<(), String> {
    let pid = {
        let mut map = state.lock().unwrap();
        let mut hmap = handles.lock().unwrap();
        let current_status = map
            .get(&id)
            .map(|item| item.status.as_str())
            .ok_or_else(|| "not_found".to_string())?;
        if current_status != "downloading" && current_status != "starting" {
            return Err(format!("Cannot pause item in status '{current_status}'"));
        }
        let handle = hmap
            .get_mut(&id)
            .ok_or_else(|| "handle_not_found".to_string())?;
        handle.pause_requested = true;
        let pid = handle.pid;
        if let Some(item) = map.get_mut(&id) {
            item.status = "pausing".into();
        }
        pid
    };

    if let Some(pid) = pid {
        if let Err(error) = kill_pid(pid) {
            if let Ok(mut hmap) = handles.lock() {
                if let Some(handle) = hmap.get_mut(&id) {
                    handle.pause_requested = false;
                }
            }
            if let Ok(mut map) = state.lock() {
                if let Some(item) = map.get_mut(&id) {
                    item.status = "downloading".into();
                }
            }
            return Err(error);
        }
    }

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let paused = state
            .lock()
            .map_err(|error| format!("Could not confirm the paused download state: {error}"))?
            .get(&id)
            .is_some_and(|item| item.status == "paused");
        let stopped = handles
            .lock()
            .map_err(|error| format!("Could not confirm the paused process state: {error}"))?
            .get(&id)
            .is_some_and(|handle| handle.pid.is_none() && !handle.process_active);
        if paused && stopped && !crate::io_stats::is_download_active(&id) {
            break;
        }
        if std::time::Instant::now() >= deadline {
            return Err("The download process did not finish pausing in time.".to_string());
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }

    Ok(())
}

#[tauri::command]
pub fn resume_download(
    id: String,
    state: State<ProcessMap>,
    handles: State<HandleMap>,
    app_handle: tauri::AppHandle,
) -> Result<(), String> {
    let (args, template, already_running) = {
        let map = state.lock().unwrap();
        match map.get(&id) {
            Some(item) if item.status != "paused" => {
                return Err(format!("Cannot resume item in status '{}'", item.status));
            }
            Some(_) => {}
            None => return Err("not_found".into()),
        }
        let hmap = handles.lock().unwrap();
        match hmap.get(&id) {
            Some(h) => (h.args.clone(), h.output_template.clone(), h.pid.is_some()),
            None => return Err("handle_not_found".into()),
        }
    };

    if already_running {
        return Err("Download already running".into());
    }
    {
        let mut hmap = handles.lock().unwrap();
        if let Some(handle) = hmap.get_mut(&id) {
            handle.pause_requested = false;
            handle.process_active = true;
        }
    }

    spawn_ytdlp_process(
        id,
        args,
        state.inner().clone(),
        handles.inner().clone(),
        YtDlpProcessOptions {
            is_resume: true,
            output_template: Some(template.clone()),
            short_path_retry: false,
        },
        app_handle,
    );

    Ok(())
}

#[tauri::command]
pub fn cancel_download(
    id: String,
    delete_files: bool,
    state: State<ProcessMap>,
    handles: State<HandleMap>,
    app_handle: tauri::AppHandle,
) -> Result<(), String> {
    {
        let mut map = state.lock().unwrap();
        if let Some(item) = map.get_mut(&id) {
            item.status = "cancelled".into();
        }
    }

    let (pid, output_dir) = {
        let mut hmap = handles.lock().unwrap();
        match hmap.get_mut(&id) {
            Some(h) => {
                h.cancel_requested = true;
                (h.pid.take(), h.output_dir.clone())
            }
            None => (None, default_download_dir()),
        }
    };

    if let Some(pid) = pid {
        kill_pid(pid)?;
    }

    // Surface the cancellation in the terminal Output panel — killing the
    // process produces no captured stdout/stderr line, so without this the
    // cancel was invisible in the logs.
    let _ = app_handle.emit(
        "ytdlp-log",
        serde_json::json!({
            "line": if delete_files {
                "Download cancelled by user \u{2014} partial files removed"
            } else {
                "Download cancelled by user"
            },
            "kind": "info"
        }),
    );

    if delete_files {
        let item_dir = format!("{}/.tmp_{}", output_dir, id);
        let _ = std::fs::remove_dir_all(&item_dir);
    }

    {
        let mut map = state.lock().unwrap();
        map.remove(&id);
    }
    {
        let mut hmap = handles.lock().unwrap();
        hmap.remove(&id);
    }

    Ok(())
}

// ─────────────────────────────────────────────
// CHECK DOWNLOAD STATUS
// ─────────────────────────────────────────────

#[tauri::command]
pub fn check_download_status(
    id: String,
    state: State<ProcessMap>,
) -> Result<DownloadStatus, String> {
    let mut map = state.lock().unwrap();

    if let Some(item) = map.get_mut(&id) {
        recalc_overall(item);
    }

    map.get(&id).cloned().ok_or("not_found".into())
}

#[tauri::command]
pub fn get_download_log(id: String, state: State<ProcessMap>) -> Result<Vec<String>, String> {
    let map = state.lock().unwrap();
    map.get(&id)
        .map(|item| item.log.clone())
        .ok_or("not_found".into())
}

// ─────────────────────────────────────────────
// GET VIDEO FORMATS
// ─────────────────────────────────────────────

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn get_video_formats(
    request_id: String,
    url: String,
    generic: bool,
    ipv4: bool,
    proxy: Option<String>,
    no_playlist: bool,
    socket_timeout: Option<u32>,
    source_address: Option<String>,
    impersonate: Option<String>,
    cookie_args: Option<Vec<String>>,
    netrc_args: Option<Vec<String>>,
    sponsorblock_args: Option<Vec<String>>,
    app_handle: tauri::AppHandle,
    fetch_processes: State<'_, FetchProcessMap>,
    network_proxy: State<'_, crate::network::NetworkProxyManager>,
) -> Result<String, String> {
    let multi_network_enabled = network_proxy.proxy_url()?.is_some();
    let proxy = network_proxy.resolve_proxy(proxy)?;
    if multi_network_enabled && source_address.is_some() {
        return Err(
            "A single adapter source cannot be combined with Multi-Network routing.".to_string(),
        );
    }

    let fetch_processes = fetch_processes.inner().clone();
    register_fetch_process(&fetch_processes, &request_id)?;

    tauri::async_runtime::spawn_blocking(move || {
        let _registration = FetchProcessGuard {
            request_id: request_id.clone(),
            processes: fetch_processes.clone(),
        };
        let mut args: Vec<String> = vec![];

        if generic {
            args.push("--force-generic-extractor".into());
        }

        if no_playlist {
            args.push("--no-playlist".into());
        }

        if ipv4 || multi_network_enabled {
            args.push("--force-ipv4".into());
        }

        args.push("--no-warnings".into());

        if let Some(p) = proxy {
            args.push("--proxy".into());
            args.push(p);
        }

        if let Some(timeout) = socket_timeout {
            args.push("--socket-timeout".into());
            args.push(timeout.to_string());
        }

        if let Some(addr) = source_address {
            args.push("--source-address".into());
            args.push(addr);
        }

        if let Some(target) = impersonate {
            if !target.is_empty() {
                args.push("--impersonate".into());
                args.push(target);
            }
        }

        if let Some(extra) = cookie_args {
            args.extend(extra);
        }
        if let Some(extra) = netrc_args {
            args.extend(extra);
        }
        if let Some(extra) = sponsorblock_args {
            args.extend(extra);
        }

        args.push("-J".into());
        args.push(url);

        println!(
            "[ytdlp] get_video_formats command: yt-dlp {}",
            format_ytdlp_command(&args)
        );

        let _ = app_handle.emit(
            "ytdlp-log",
            serde_json::json!({
                "line": format!("yt-dlp {}", format_ytdlp_command(&args)),
                "kind": "cmd"
            }),
        );

        let mut cmd = new_ytdlp_command();
        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(0x08000000);
        }
        let mut child = match cmd
            .args(&args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(child) => child,
            Err(e) => {
                let raw_err = format!("Failed to start yt-dlp: {}", e);
                let _ = app_handle.emit(
                    "ytdlp-log",
                    serde_json::json!({
                        "line": raw_err.clone(),
                        "kind": "stderr"
                    }),
                );
                let (friendly, raw) = parse_ytdlp_error(&raw_err);
                let encoded = serde_json::json!({ "message": friendly, "raw": raw }).to_string();
                return Err(encoded);
            }
        };
        let pid = child.id();
        let cancel_requested = match fetch_processes.lock() {
            Ok(mut processes) => match processes.get_mut(&request_id) {
                Some(process) => {
                    process.pid = Some(pid);
                    process.cancel_requested
                }
                None => {
                    let _ = kill_pid(pid);
                    let _ = child.wait();
                    return Err("Metadata fetch registration was lost".into());
                }
            },
            Err(error) => {
                let kill_error = kill_pid(pid).err();
                let _ = child.wait();
                return Err(match kill_error {
                    Some(kill_error) => {
                        format!("Failed to lock fetch process registry: {error}; {kill_error}")
                    }
                    None => format!("Failed to lock fetch process registry: {error}"),
                });
            }
        };

        if cancel_requested {
            let kill_result = kill_pid(pid);
            let wait_result = child.wait();
            kill_result?;
            wait_result.map_err(|error| error.to_string())?;
            return Err("fetch_cancelled".into());
        }

        let output = child
            .wait_with_output()
            .map_err(|error| format!("Failed to wait for yt-dlp: {error}"))?;
        let cancel_requested = fetch_processes
            .lock()
            .map_err(|error| format!("Failed to lock fetch process registry: {error}"))?
            .get(&request_id)
            .is_some_and(|process| process.cancel_requested);
        if cancel_requested {
            return Err("fetch_cancelled".into());
        }

        if !output.status.success() {
            let raw_err = String::from_utf8_lossy(&output.stderr).to_string();
            for line in raw_err.lines() {
                if !line.trim().is_empty() {
                    let _ = app_handle.emit(
                        "ytdlp-log",
                        serde_json::json!({
                            "line": line.trim().to_string(),
                            "kind": "stderr"
                        }),
                    );
                }
            }
            eprintln!(
                "[ytdlp] get_video_formats failed with exit_code: {} stderr:\n{}",
                output.status.code().unwrap_or(-1),
                raw_err
            );
            let (friendly, raw) = parse_ytdlp_error(&raw_err);
            let encoded = serde_json::json!({ "message": friendly, "raw": raw }).to_string();
            return Err(encoded);
        }

        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn cancel_video_fetch(
    request_id: String,
    fetch_processes: State<FetchProcessMap>,
) -> Result<(), String> {
    let (pid, should_expire) = {
        let mut processes = fetch_processes
            .lock()
            .map_err(|error| format!("Failed to lock fetch process registry: {error}"))?;
        match processes.get_mut(&request_id) {
            Some(process) => {
                process.cancel_requested = true;
                (process.pid, false)
            }
            None => {
                processes.insert(
                    request_id.clone(),
                    FetchProcess {
                        pid: None,
                        cancel_requested: true,
                    },
                );
                (None, true)
            }
        }
    };

    if let Some(pid) = pid {
        kill_pid(pid)?;
    }
    if should_expire {
        let processes = fetch_processes.inner().clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(30));
            if let Ok(mut processes) = processes.lock() {
                if processes
                    .get(&request_id)
                    .is_some_and(|process| process.pid.is_none() && process.cancel_requested)
                {
                    processes.remove(&request_id);
                }
            }
        });
    }
    Ok(())
}

// ─────────────────────────────────────────────
// LIST IMPERSONATE TARGETS
// ─────────────────────────────────────────────

#[tauri::command]
pub async fn list_impersonate_targets() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = new_ytdlp_command();
        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(0x08000000);
        }
        let output = match cmd
            .args(["--list-impersonate-targets".to_string()])
            .output()
        {
            Ok(o) => o,
            Err(e) => return Err(format!("Failed to run yt-dlp: {}", e)),
        };

        let stdout = String::from_utf8_lossy(&output.stdout).to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();

        let mut targets: Vec<serde_json::Value> = Vec::new();
        for line in stdout.lines().chain(stderr.lines()) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.starts_with("[info]") {
                continue;
            }
            if trimmed.starts_with("Client") && trimmed.contains("OS") {
                continue;
            }
            if trimmed.chars().all(|c| c == '-') {
                continue;
            }
            let parts: Vec<&str> = trimmed.split_whitespace().collect();
            if parts.len() >= 2 {
                targets.push(serde_json::json!({ "client": parts[0], "os": parts[1] }));
            }
        }

        Ok(serde_json::json!(targets).to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ─────────────────────────────────────────────
// DEPENDENCY CHECK
// ─────────────────────────────────────────────

#[derive(Clone, Default, serde::Serialize)]
pub struct DependencyScanSnapshot {
    started: bool,
    ffmpeg: Vec<String>,
    ffprobe: Vec<String>,
    aria2c: Vec<String>,
    ffmpeg_done: bool,
    ffprobe_done: bool,
    aria2c_done: bool,
}

static DEPENDENCY_SCAN: OnceLock<Mutex<DependencyScanSnapshot>> = OnceLock::new();
static FFMPEG_SCAN_STARTED: AtomicBool = AtomicBool::new(false);
static ARIA2C_SCAN_STARTED: AtomicBool = AtomicBool::new(false);

fn dependency_scan_state() -> &'static Mutex<DependencyScanSnapshot> {
    DEPENDENCY_SCAN.get_or_init(|| Mutex::new(DependencyScanSnapshot::default()))
}

fn dependency_scan_snapshot() -> Result<DependencyScanSnapshot, String> {
    dependency_scan_state()
        .lock()
        .map(|state| state.clone())
        .map_err(|err| format!("Failed to read dependency scan state: {}", err))
}

fn emit_dependency_scan(app_handle: &tauri::AppHandle) {
    match dependency_scan_snapshot() {
        Ok(snapshot) => {
            if let Err(err) = app_handle.emit("dependency-scan-update", snapshot) {
                eprintln!("Failed to emit dependency scan update: {}", err);
            }
        }
        Err(err) => eprintln!("{}", err),
    }
}

#[cfg(target_os = "windows")]
fn scan_dependency_on_drive(app_handle: &tauri::AppHandle, drive: &str, name: &str) {
    search_drive_for(drive, name, |path| {
        let Ok(mut state) = dependency_scan_state().lock() else {
            eprintln!("Failed to update dependency scan state for {}", name);
            return;
        };
        let path = path.to_string_lossy().to_string();
        let target = match name {
            "ffmpeg.exe" => &mut state.ffmpeg,
            "ffprobe.exe" => &mut state.ffprobe,
            "aria2c.exe" => &mut state.aria2c,
            _ => return,
        };
        if !target
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(&path))
        {
            target.push(path);
        }
        drop(state);
        emit_dependency_scan(app_handle);
    });
}

#[cfg(not(target_os = "windows"))]
fn scan_dependency_on_drive(_app_handle: &tauri::AppHandle, _drive: &str, _name: &str) {}

fn mark_dependency_scan_done(name: &str) {
    if let Ok(mut state) = dependency_scan_state().lock() {
        match name {
            FFMPEG_EXECUTABLE => state.ffmpeg_done = true,
            FFPROBE_EXECUTABLE => state.ffprobe_done = true,
            ARIA2C_EXECUTABLE => state.aria2c_done = true,
            _ => {}
        }
    }
}

#[tauri::command]
pub fn start_dependency_scan(
    app_handle: tauri::AppHandle,
    search_ffmpeg: bool,
    search_aria2c: bool,
) -> Result<(), String> {
    {
        let mut state = dependency_scan_state()
            .lock()
            .map_err(|err| format!("Failed to initialize dependency scan: {}", err))?;
        state.started = true;
        state.ffmpeg_done = !search_ffmpeg || state.ffmpeg_done;
        state.ffprobe_done = !search_ffmpeg || state.ffprobe_done;
        state.aria2c_done = !search_aria2c || state.aria2c_done;
    }
    emit_dependency_scan(&app_handle);

    let start_ffmpeg = search_ffmpeg && !FFMPEG_SCAN_STARTED.swap(true, Ordering::AcqRel);
    let start_aria2c = search_aria2c && !ARIA2C_SCAN_STARTED.swap(true, Ordering::AcqRel);
    if start_ffmpeg || start_aria2c {
        std::thread::spawn(move || {
            let drives = available_drive_roots();
            std::thread::scope(|scope| {
                let names: Vec<&'static str> = [
                    (start_ffmpeg, FFMPEG_EXECUTABLE),
                    (start_ffmpeg, FFPROBE_EXECUTABLE),
                    (start_aria2c, ARIA2C_EXECUTABLE),
                ]
                .into_iter()
                .filter_map(|(enabled, name)| enabled.then_some(name))
                .collect();
                for name in names {
                    if drives.is_empty() {
                        mark_dependency_scan_done(name);
                        continue;
                    }
                    let remaining = Arc::new(AtomicUsize::new(drives.len()));
                    for drive in &drives {
                        let app_handle = &app_handle;
                        let drive = drive.clone();
                        let remaining = Arc::clone(&remaining);
                        scope.spawn(move || {
                            scan_dependency_on_drive(app_handle, &drive, name);
                            if remaining.fetch_sub(1, Ordering::AcqRel) == 1 {
                                mark_dependency_scan_done(name);
                            }
                            emit_dependency_scan(app_handle);
                        });
                    }
                }
            });
        });
    }
    Ok(())
}

#[tauri::command]
pub fn get_dependency_scan_status() -> Result<DependencyScanSnapshot, String> {
    dependency_scan_snapshot()
}

#[tauri::command]
pub async fn check_dependencies() -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(|| -> Result<serde_json::Value, String> {
        let ffmpeg_on_path = find_all_on_path("ffmpeg");
        let ffprobe_on_path = find_all_on_path("ffprobe");
        let aria2c_on_path = find_on_path("aria2c");
        let deno_path = deno_path();
        let scan = dependency_scan_snapshot()?;

        let configured_ffmpeg = configured_ffmpeg_path();
        let ffmpeg_path = configured_ffmpeg
            .clone()
            .or_else(|| ffmpeg_on_path.first().cloned());
        let ffprobe_path = match ffmpeg_path.as_ref() {
            Some(path) => path
                .parent()
                .map(|parent| parent.join(FFPROBE_EXECUTABLE))
                .filter(|probe| probe.is_file()),
            None => ffprobe_on_path.first().cloned(),
        };
        let configured_aria2c = configured_aria2c_path();
        let aria2c_path = configured_aria2c
            .clone()
            .or_else(|| aria2c_on_path.clone())
            .or_else(|| scan.aria2c.first().map(std::path::PathBuf::from));
        let ffmpeg_ready = (configured_ffmpeg.is_some() && ffprobe_path.is_some())
            || (!ffmpeg_on_path.is_empty() && !ffprobe_on_path.is_empty());
        let aria2c_ready = configured_aria2c.is_some() || aria2c_on_path.is_some();

        let disk_ffmpeg_paths: Vec<std::path::PathBuf> =
            scan.ffmpeg.iter().map(std::path::PathBuf::from).collect();
        let disk_ffprobe_paths: Vec<std::path::PathBuf> =
            scan.ffprobe.iter().map(std::path::PathBuf::from).collect();
        let ffmpeg_found_paths = paired_ffmpeg_copies(&disk_ffmpeg_paths, &disk_ffprobe_paths);
        let aria2c_found_paths: Vec<String> = scan.aria2c.to_vec();

        Ok(serde_json::json!({
            "ytdlp": ytdlp_path().is_file(),
            "ffmpeg": ffmpeg_ready,
            "ffprobe": ffprobe_path.is_some(),
            "aria2c": aria2c_ready,
            "deno": deno_path.is_some(),
            "deno_path": deno_path.as_ref().map(|path| path.to_string_lossy().to_string()),
            "ffmpeg_on_path": !ffmpeg_on_path.is_empty() && !ffprobe_on_path.is_empty(),
            "aria2c_on_path": aria2c_on_path.is_some(),
            "ffmpeg_selected": configured_ffmpeg.is_some(),
            "aria2c_selected": configured_aria2c.is_some(),
            "ffmpeg_found_paths": ffmpeg_found_paths,
            "ffmpeg_found_path": ffmpeg_found_paths.first(),
            "aria2c_found_paths": aria2c_found_paths,
            "aria2c_found_path": scan.aria2c.first(),
            "ffmpeg_path": ffmpeg_path.as_ref().map(|p| p.to_string_lossy().to_string()),
            "ffmpeg_version": ffmpeg_path.as_deref().and_then(|p| executable_version(p, "-version")),
            "ffmpeg_size": file_size(ffmpeg_path.as_ref()),
            "ffprobe_path": ffprobe_path.as_ref().map(|p| p.to_string_lossy().to_string()),
            "ffprobe_version": ffprobe_path.as_deref().and_then(|p| executable_version(p, "-version")),
            "ffprobe_size": file_size(ffprobe_path.as_ref()),
            "aria2c_path": aria2c_path.as_ref().map(|p| p.to_string_lossy().to_string()),
            "aria2c_version": aria2c_path.as_deref().and_then(|p| executable_version(p, "--version")),
            "aria2c_size": file_size(aria2c_path.as_ref()),
            "scan": scan
        }))
    })
    .await
    .map_err(|err| format!("Dependency scan task failed: {}", err))?
}

#[tauri::command]
pub fn validate_ffmpeg_pair(path: String) -> Result<serde_json::Value, String> {
    let ffmpeg_path = std::path::PathBuf::from(path);
    let is_ffmpeg = ffmpeg_path
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case(FFMPEG_EXECUTABLE));
    if !is_ffmpeg || !ffmpeg_path.is_file() {
        return Err(format!("Select the {FFMPEG_EXECUTABLE} executable."));
    }

    let ffprobe_path = ffmpeg_path
        .parent()
        .ok_or("FFmpeg executable has no parent folder")?
        .join(FFPROBE_EXECUTABLE);
    if !ffprobe_path.is_file() {
        return Err(format!(
            "{FFPROBE_EXECUTABLE} is missing from the same folder as {}.",
            ffmpeg_path.display(),
        ));
    }
    let ffmpeg_version = executable_version(&ffmpeg_path, "-version")
        .ok_or_else(|| format!("The selected {FFMPEG_EXECUTABLE} could not be run."))?;
    let ffprobe_version = executable_version(&ffprobe_path, "-version")
        .ok_or_else(|| format!("The matching {FFPROBE_EXECUTABLE} could not be run."))?;

    Ok(serde_json::json!({
        "ffmpeg_path": ffmpeg_path.to_string_lossy(),
        "ffmpeg_version": ffmpeg_version,
        "ffmpeg_size": file_size(Some(&ffmpeg_path)),
        "ffprobe_path": ffprobe_path.to_string_lossy(),
        "ffprobe_version": ffprobe_version,
        "ffprobe_size": file_size(Some(&ffprobe_path))
    }))
}

// ─────────────────────────────────────────────
// YT-DLP VERSION CHECK / SELF-UPDATE
// ─────────────────────────────────────────────

#[tauri::command]
pub async fn get_ytdlp_version() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut cmd = new_ytdlp_command();
        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(0x08000000);
        }

        let output = cmd
            .arg("--version")
            .output()
            .map_err(|e| format!("Failed to run yt-dlp --version: {}", e))?;

        if !output.status.success() {
            return Err("yt-dlp --version failed".into());
        }

        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_latest_ytdlp_version() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let resp = ureq::get("https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest")
            .set("User-Agent", "vid-dl")
            .call()
            .map_err(|e| format!("Failed to check latest yt-dlp version: {}", e))?;

        let body = resp
            .into_string()
            .map_err(|e| format!("Failed to read response: {}", e))?;

        let json: serde_json::Value =
            serde_json::from_str(&body).map_err(|e| format!("Failed to parse response: {}", e))?;

        let tag = json["tag_name"]
            .as_str()
            .ok_or("Missing tag_name in GitHub response")?;

        Ok(tag.trim_start_matches('v').to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn update_ytdlp(app_handle: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = new_ytdlp_command();
        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(0x08000000);
        }

        let mut child = cmd
            .arg("-U")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to run yt-dlp -U: {}", e))?;

        let stdout = child.stdout.take().unwrap();
        let reader = BufReader::new(stdout);

        let mut combined = String::new();
        for line in reader.lines() {
            let line = line.unwrap_or_default();
            let trimmed = line.trim().to_string();
            if !trimmed.is_empty() {
                let _ = app_handle.emit("winget-progress", &trimmed);
                combined.push_str(&trimmed);
                combined.push('\n');
            }
        }

        let status = child.wait().map_err(|e| e.to_string())?;

        if status.success() {
            Ok(combined.trim().to_string())
        } else {
            Err(combined.trim().to_string())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn install_dependency(
    name: String,
    app_handle: tauri::AppHandle,
) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        let pkg = match name.as_str() {
        "ffmpeg" => "Gyan.FFmpeg",
        "aria2c" => "aria2.aria2",
        "deno" => "DenoLand.Deno",
        "ytdlp"  => return Err("yt-dlp is bundled with the app and does not need installing — use the update link instead.".into()),
        _ => return Err("Unknown dependency".into())
    };

        let mut child = Command::new("winget")
            .args([
                "install",
                "--id",
                pkg,
                "-e",
                "--silent",
                "--accept-source-agreements",
                "--accept-package-agreements",
            ])
            .creation_flags(0x08000000)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;

        let stdout = child.stdout.take().unwrap();
        let reader = BufReader::new(stdout);

        for line in reader.lines() {
            let line = line.unwrap_or_default();
            let trimmed = line.trim().to_string();
            if !trimmed.is_empty() {
                let _ = app_handle.emit("winget-progress", &trimmed);
            }
        }

        let status = child.wait().map_err(|e| e.to_string())?;

        if status.success() {
            Ok(format!("{} installed", name))
        } else {
            Err(format!("{} install failed", name))
        }
    }

    #[cfg(target_os = "linux")]
    {
        let package = match name.as_str() {
            "ffmpeg" => "ffmpeg",
            "aria2c" => "aria2",
            "deno" => "deno",
            "ytdlp" => {
                return Err("yt-dlp is bundled with Vid-dl. Reinstall a complete Vid-dl package if its bundled executable is missing.".into())
            }
            _ => return Err("Unknown dependency".into()),
        };
        let _ = app_handle;
        Err(format!(
            "Install {package} with your Linux distribution's package manager, then restart Vid-dl and check dependencies again."
        ))
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = (name, app_handle);
        Err("Dependency installation is not supported on this platform.".into())
    }
}

// ─────────────────────────────────────────────
// BROWSER COOKIE DETECTION
// ─────────────────────────────────────────────

#[derive(serde::Serialize, Clone)]
pub struct BrowserProfile {
    pub dir_name: String,
    pub display_name: String,
}

#[tauri::command]
#[cfg(target_os = "windows")]
pub fn detect_browser_profiles(browser: String) -> Result<Vec<BrowserProfile>, String> {
    let local_app_data = std::env::var("LOCALAPPDATA").unwrap_or_default();
    let program_files = std::env::var("PROGRAMFILES").unwrap_or_default();
    let program_files_x86 = std::env::var("PROGRAMFILES(X86)").unwrap_or_default();
    let roots = [&local_app_data, &program_files, &program_files_x86];

    let profiles_dir = match browser.as_str() {
        "edge" => {
            let mut found = None;
            for root in &roots {
                let path = format!("{}/Microsoft/Edge/User Data", root);
                if std::path::Path::new(&path).exists() {
                    found = Some(path);
                    break;
                }
            }
            found.unwrap_or_else(|| format!("{}/Microsoft/Edge/User Data", local_app_data))
        }
        "chrome" => {
            let mut found = None;
            for root in &roots {
                let path = format!("{}/Google/Chrome/User Data", root);
                if std::path::Path::new(&path).exists() {
                    found = Some(path);
                    break;
                }
            }
            found.unwrap_or_else(|| format!("{}/Google/Chrome/User Data", local_app_data))
        }
        "brave" => {
            let mut found = None;
            for root in &roots {
                let path = format!("{}/BraveSoftware/Brave-Browser/User Data", root);
                if std::path::Path::new(&path).exists() {
                    found = Some(path);
                    break;
                }
            }
            found.unwrap_or_else(|| {
                format!("{}/BraveSoftware/Brave-Browser/User Data", local_app_data)
            })
        }
        "firefox" => {
            let app_data = std::env::var("APPDATA").unwrap_or_default();
            let profiles_ini = format!("{}/Mozilla/Firefox/profiles.ini", app_data);
            let mut profiles = Vec::new();
            if let Ok(content) = std::fs::read_to_string(&profiles_ini) {
                for line in content.lines() {
                    if let Some(name) = line.strip_prefix("Name=") {
                        let name = name.trim().to_string();
                        if !name.is_empty() {
                            profiles.push(BrowserProfile {
                                dir_name: name.clone(),
                                display_name: name,
                            });
                        }
                    }
                }
            }
            return Ok(profiles);
        }
        _ => {
            return Ok(vec![BrowserProfile {
                dir_name: "Default".to_string(),
                display_name: "Default".to_string(),
            }])
        }
    };

    let mut profiles = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&profiles_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name == "Default" || name.starts_with("Profile ") {
                profiles.push(BrowserProfile {
                    dir_name: name.clone(),
                    display_name: name,
                });
            }
        }
    }

    profiles.sort_by(|a, b| a.dir_name.cmp(&b.dir_name));
    if profiles.is_empty() {
        profiles.push(BrowserProfile {
            dir_name: "Default".to_string(),
            display_name: "Default".to_string(),
        });
    }
    Ok(profiles)
}

#[tauri::command]
#[cfg(target_os = "linux")]
pub fn detect_browser_profiles(browser: String) -> Result<Vec<BrowserProfile>, String> {
    let config_dir = dirs::config_dir()
        .ok_or_else(|| "Could not determine the user configuration directory.".to_string())?;
    let home =
        dirs::home_dir().ok_or_else(|| "Could not determine the home directory.".to_string())?;
    if browser == "firefox" {
        let profiles_dir = home.join(".mozilla").join("firefox");
        let profiles_ini = profiles_dir.join("profiles.ini");
        let contents = match std::fs::read_to_string(profiles_ini) {
            Ok(contents) => contents,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(format!("Could not read Firefox profiles: {error}")),
        };
        let mut profiles = Vec::new();
        for section in contents.split("[Profile").skip(1) {
            let mut name = None;
            let mut path = None;
            let mut relative = true;
            for line in section.lines() {
                if let Some(value) = line.strip_prefix("Name=") {
                    name = Some(value.trim().to_string());
                } else if let Some(value) = line.strip_prefix("Path=") {
                    path = Some(value.trim().to_string());
                } else if let Some(value) = line.strip_prefix("IsRelative=") {
                    relative = value.trim() != "0";
                }
            }
            if let (Some(name), Some(path)) = (name, path) {
                let profile_path = if relative {
                    profiles_dir.join(path)
                } else {
                    std::path::PathBuf::from(path)
                };
                profiles.push(BrowserProfile {
                    dir_name: profile_path.to_string_lossy().into_owned(),
                    display_name: name,
                });
            }
        }
        return Ok(profiles);
    }

    let profile_root = match browser.as_str() {
        "chrome" => config_dir.join("google-chrome"),
        "chromium" => config_dir.join("chromium"),
        "edge" => config_dir.join("microsoft-edge"),
        "brave" => config_dir.join("BraveSoftware").join("Brave-Browser"),
        _ => {
            return Ok(vec![BrowserProfile {
                dir_name: "Default".into(),
                display_name: "Default".into(),
            }])
        }
    };
    let mut profiles = Vec::new();
    if let Ok(entries) = std::fs::read_dir(profile_root) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == "Default" || name.starts_with("Profile ") {
                profiles.push(BrowserProfile {
                    dir_name: name.clone(),
                    display_name: name,
                });
            }
        }
    }
    profiles.sort_by(|left, right| left.dir_name.cmp(&right.dir_name));
    if profiles.is_empty() {
        profiles.push(BrowserProfile {
            dir_name: "Default".into(),
            display_name: "Default".into(),
        });
    }
    Ok(profiles)
}

#[tauri::command]
#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub fn detect_browser_profiles(_browser: String) -> Result<Vec<BrowserProfile>, String> {
    Ok(vec![BrowserProfile {
        dir_name: "Default".into(),
        display_name: "Default".into(),
    }])
}
