use std::{
    io::{BufRead, BufReader},
    process::{Command, Stdio},
};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use serde_json::{json, Value};
use tauri::Emitter;

use crate::args::ffmpeg_path;
use crate::io_stats::{track_engine_pid, EngineActivity};

fn ffprobe_path() -> std::path::PathBuf {
    let ffmpeg = ffmpeg_path();
    #[cfg(target_os = "windows")]
    let sibling_name = "ffprobe.exe";
    #[cfg(not(target_os = "windows"))]
    let sibling_name = "ffprobe";
    if let Some(parent) = ffmpeg.parent() {
        let sibling = parent.join(sibling_name);
        if sibling.is_file() {
            return sibling;
        }
    }
    std::path::PathBuf::from(sibling_name)
}

#[tauri::command]
pub async fn probe_media(path: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let input = std::path::Path::new(&path);
        if !input.is_file() {
            return Err(format!("Media file not found: {path}"));
        }
        let mut command = Command::new(ffprobe_path());
        #[cfg(target_os = "windows")]
        command.creation_flags(0x08000000);
        let output = command
            .args([
                "-v",
                "error",
                "-show_entries",
                "format=duration:stream=index,codec_type,codec_name,width,height,channels,sample_rate:stream_tags=language,title:stream_disposition=attached_pic",
                "-of",
                "json",
                &path,
            ])
            .output()
            .map_err(|error| format!("Unable to run ffprobe: {error}"))?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
        }
        let metadata: Value = serde_json::from_slice(&output.stdout)
            .map_err(|error| format!("ffprobe returned invalid media metadata: {error}"))?;
        let streams = metadata
            .get("streams")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|stream| {
                let index = stream.get("index")?.as_u64()?;
                let kind = stream.get("codec_type")?.as_str()?;
                Some(json!({
                    "index": index,
                    "type": kind,
                    "codec": stream.get("codec_name"),
                    "width": stream.get("width"),
                    "height": stream.get("height"),
                    "channels": stream.get("channels"),
                    "sampleRate": stream.get("sample_rate"),
                    "language": stream.get("tags").and_then(|tags| tags.get("language")),
                    "title": stream.get("tags").and_then(|tags| tags.get("title")),
                    "attachedPicture": stream.get("disposition")
                        .and_then(|disposition| disposition.get("attached_pic"))
                        .and_then(Value::as_u64)
                        .is_some_and(|attached| attached != 0)
                }))
            })
            .collect::<Vec<_>>();
        let duration = metadata
            .get("format")
            .and_then(|format| format.get("duration"))
            .and_then(Value::as_str)
            .and_then(|duration| duration.parse::<f64>().ok())
            .unwrap_or(0.0);
        Ok(json!({ "path": path, "duration": duration, "streams": streams }))
    })
    .await
    .map_err(|error| error.to_string())?
}

fn valid_stream_map(map: &str, input_count: usize) -> bool {
    let Some((input, stream)) = map.split_once(':') else {
        return false;
    };
    input
        .parse::<usize>()
        .is_ok_and(|index| index < input_count)
        && stream.parse::<usize>().is_ok_and(|index| index < 10_000)
}

#[derive(Debug)]
struct ProcessorArguments {
    input_args: Vec<String>,
    media_args: Vec<String>,
}

struct HardwareEncoder {
    name: &'static str,
    input_args: Vec<String>,
    decode_args: Vec<String>,
    quality_args: Vec<String>,
    filter_suffix: Option<&'static str>,
    scale_filter: &'static str,
}

fn available_ffmpeg_encoders() -> Result<String, String> {
    let mut command = Command::new(ffmpeg_path());
    #[cfg(target_os = "windows")]
    command.creation_flags(0x08000000);
    let output = command
        .args(["-hide_banner", "-encoders"])
        .output()
        .map_err(|error| format!("Unable to check FFmpeg hardware encoders: {error}"))?;
    if !output.status.success() {
        return Err("FFmpeg could not list its available encoders.".to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn vaapi_devices() -> Vec<std::path::PathBuf> {
    #[cfg(target_os = "linux")]
    {
        return match std::fs::read_dir("/dev/dri") {
            Ok(entries) => entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| name.starts_with("renderD"))
                })
                .collect(),
            Err(_) => Vec::new(),
        };
    }
    #[cfg(not(target_os = "linux"))]
    Vec::new()
}

fn hardware_encoder_candidates(codec: &str) -> Vec<HardwareEncoder> {
    let mut candidates = Vec::new();
    let (nvenc, qsv, vaapi) = match codec {
        "libx264" => ("h264_nvenc", "h264_qsv", "h264_vaapi"),
        "libx265" => ("hevc_nvenc", "hevc_qsv", "hevc_vaapi"),
        "libsvtav1" => ("av1_nvenc", "av1_qsv", "av1_vaapi"),
        _ => return candidates,
    };

    candidates.push(HardwareEncoder {
        name: nvenc,
        input_args: Vec::new(),
        decode_args: vec![
            "-hwaccel".into(),
            "cuda".into(),
            "-hwaccel_output_format".into(),
            "cuda".into(),
        ],
        quality_args: vec![
            "-preset".into(),
            "p4".into(),
            "-cq".into(),
            String::new(),
            "-b:v".into(),
            "0".into(),
        ],
        filter_suffix: None,
        scale_filter: "scale_cuda=-2:{height}",
    });
    candidates.push(HardwareEncoder {
        name: qsv,
        input_args: Vec::new(),
        decode_args: vec![
            "-hwaccel".into(),
            "qsv".into(),
            "-hwaccel_output_format".into(),
            "qsv".into(),
        ],
        quality_args: vec!["-global_quality".into(), String::new()],
        filter_suffix: None,
        scale_filter: "scale_qsv=w=-2:h={height}",
    });
    for device in vaapi_devices() {
        candidates.push(HardwareEncoder {
            name: vaapi,
            input_args: vec![
                "-init_hw_device".into(),
                format!("vaapi=va:{}", device.display()),
                "-filter_hw_device".into(),
                "va".into(),
            ],
            decode_args: vec![
                "-hwaccel".into(),
                "vaapi".into(),
                "-hwaccel_output_format".into(),
                "vaapi".into(),
            ],
            quality_args: vec!["-qp".into(), String::new()],
            filter_suffix: Some("format=nv12,hwupload"),
            scale_filter: "scale_vaapi=w=-2:h={height}",
        });
    }

    candidates
}

fn select_hardware_encoder(
    codec: &str,
    quality: u64,
    input: &str,
    height: Option<u64>,
) -> Result<HardwareEncoder, String> {
    let encoders = available_ffmpeg_encoders()?;
    let candidates = hardware_encoder_candidates(codec);
    for mut candidate in candidates {
        let is_available = encoders
            .lines()
            .any(|line| line.split_whitespace().last() == Some(candidate.name));
        if !is_available {
            continue;
        }

        for argument in &mut candidate.quality_args {
            if argument.is_empty() {
                *argument = quality.to_string();
            }
        }

        let mut command = Command::new(ffmpeg_path());
        #[cfg(target_os = "windows")]
        command.creation_flags(0x08000000);
        command.args(["-hide_banner", "-loglevel", "error"]);
        command.args(&candidate.input_args);
        command.args([
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=128x128:r=1",
            "-frames:v",
            "1",
        ]);
        if let Some(filter) = candidate.filter_suffix {
            command.args(["-vf", filter]);
        }
        command
            .args(["-c:v", candidate.name])
            .args(&candidate.quality_args)
            .args(["-f", "null", "-"]);
        if command.output().is_ok_and(|output| output.status.success()) {
            let mut decode_test = Command::new(ffmpeg_path());
            #[cfg(target_os = "windows")]
            decode_test.creation_flags(0x08000000);
            decode_test
                .args(["-hide_banner", "-loglevel", "error"])
                .args(&candidate.input_args)
                .args(&candidate.decode_args)
                .arg("-i")
                .arg(input);
            if let Some(height) = height {
                let filter = candidate
                    .scale_filter
                    .replace("{height}", &height.to_string());
                decode_test.args(["-vf", &filter]);
            }
            if decode_test
                .args(["-frames:v", "1", "-f", "null", "-"])
                .output()
                .is_ok_and(|output| output.status.success())
            {
                return Ok(candidate);
            }
        }
    }

    Err(format!(
        "Hardware acceleration is enabled, but FFmpeg could not initialize a compatible GPU encoder for {codec}. Check your GPU, drivers, and FFmpeg build, or turn off Hardware Acceleration."
    ))
}

fn processor_arguments(
    operation: &str,
    input_count: usize,
    audio_streams: &[String],
    subtitle_streams: &[String],
    options: &Value,
    input_path: Option<&str>,
) -> Result<ProcessorArguments, String> {
    if audio_streams
        .iter()
        .any(|map| !valid_stream_map(map, input_count))
        || subtitle_streams
            .iter()
            .any(|map| !valid_stream_map(map, input_count))
    {
        return Err("A selected media stream is invalid.".to_string());
    }
    let mut args = Vec::new();
    let mut input_args = Vec::new();
    match operation {
        "merge" => {
            if input_count == 0 || (audio_streams.is_empty() && subtitle_streams.is_empty()) {
                return Err("Select a video and at least one audio or subtitle track.".to_string());
            }
            args.extend(["-map".into(), "0:v:0".into()]);
            for map in audio_streams {
                args.extend(["-map".into(), map.clone()]);
            }
            for map in subtitle_streams {
                args.extend(["-map".into(), map.clone()]);
            }
            args.extend([
                "-map_metadata".into(),
                "0".into(),
                "-c".into(),
                "copy".into(),
            ]);
        }
        "extract-audio" => {
            if audio_streams.is_empty() {
                return Err("Select at least one audio track.".to_string());
            }
            for map in audio_streams {
                args.extend(["-map".into(), map.clone()]);
            }
            args.extend(["-vn".into(), "-sn".into(), "-c:a".into(), "copy".into()]);
        }
        "extract-video" => {
            args.extend([
                "-map".into(),
                "0:v:0".into(),
                "-an".into(),
                "-sn".into(),
                "-c:v".into(),
                "copy".into(),
            ]);
        }
        "extract-video-subtitles" => {
            if subtitle_streams.is_empty() {
                return Err("Select at least one subtitle track.".to_string());
            }
            args.extend(["-map".into(), "0:v:0".into()]);
            for map in subtitle_streams {
                args.extend(["-map".into(), map.clone()]);
            }
            args.extend(["-c".into(), "copy".into()]);
        }
        "extract-subtitles" => {
            if subtitle_streams.len() != 1 {
                return Err("Select exactly one subtitle track per output file.".to_string());
            }
            args.extend([
                "-map".into(),
                subtitle_streams[0].clone(),
                "-c:s".into(),
                "srt".into(),
            ]);
        }
        "extract-cover" => {
            let stream = options
                .get("coverStream")
                .and_then(Value::as_u64)
                .ok_or_else(|| "No embedded cover image was selected.".to_string())?;
            args.extend([
                "-map".into(),
                format!("0:{stream}"),
                "-frames:v".into(),
                "1".into(),
                "-c:v".into(),
                "copy".into(),
            ]);
        }
        "extract-frame" => {
            let time = options
                .get("frameTime")
                .and_then(Value::as_str)
                .filter(|time| {
                    !time.is_empty()
                        && time.len() <= 16
                        && time
                            .chars()
                            .all(|character| character.is_ascii_digit() || ":.".contains(character))
                })
                .ok_or_else(|| "Frame time must be seconds or HH:MM:SS.".to_string())?;
            args.extend([
                "-ss".into(),
                time.into(),
                "-map".into(),
                "0:v:0".into(),
                "-frames:v".into(),
                "1".into(),
                "-q:v".into(),
                "2".into(),
            ]);
        }
        "reencode-video" => {
            let codec = options
                .get("videoCodec")
                .and_then(Value::as_str)
                .filter(|codec| ["libx264", "libx265", "libsvtav1", "libvpx-vp9"].contains(codec))
                .ok_or_else(|| "Select a supported video codec.".to_string())?;
            let crf = options
                .get("quality")
                .and_then(Value::as_u64)
                .filter(|quality| *quality <= 51)
                .ok_or_else(|| "Video quality must be between 0 and 51.".to_string())?;
            let height = options.get("height").and_then(Value::as_u64);
            if height.is_some_and(|height| !(144..=4320).contains(&height)) {
                return Err("Output height must be between 144 and 4320.".to_string());
            }
            let hardware_encoder = if options
                .get("hardwareAcceleration")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                let input_path = input_path.ok_or_else(|| {
                    "Select a video file before using hardware acceleration.".to_string()
                })?;
                Some(select_hardware_encoder(codec, crf, input_path, height)?)
            } else {
                None
            };
            args.extend([
                "-map".into(),
                "0:v:0".into(),
                "-map".into(),
                "0:a?".into(),
                "-c:v".into(),
            ]);
            if let Some(encoder) = hardware_encoder {
                input_args = encoder.input_args;
                args.push(encoder.name.into());
                args.extend(encoder.quality_args);
                args.extend(["-c:a".into(), "copy".into()]);
                let mut filters = Vec::new();
                if let Some(height) = height {
                    filters.push(
                        encoder
                            .scale_filter
                            .replace("{height}", &height.to_string()),
                    );
                }
                if !filters.is_empty() {
                    args.extend(["-vf".into(), filters.join(",")]);
                }
            } else {
                args.extend([
                    codec.into(),
                    "-crf".into(),
                    crf.to_string(),
                    "-c:a".into(),
                    "copy".into(),
                ]);
                if let Some(height) = height {
                    args.extend(["-vf".into(), format!("scale=-2:{height}")]);
                }
            }
            if codec == "libvpx-vp9" {
                args.extend(["-b:v".into(), "0".into()]);
            }
        }
        "reencode-audio" => {
            if audio_streams.is_empty() {
                return Err("Select at least one audio track.".to_string());
            }
            let codec = options
                .get("audioCodec")
                .and_then(Value::as_str)
                .filter(|codec| ["aac", "libmp3lame", "libopus", "flac"].contains(codec))
                .ok_or_else(|| "Select a supported audio codec.".to_string())?;
            args.extend(["-map".into(), "0:v:0?".into()]);
            for map in audio_streams {
                args.extend(["-map".into(), map.clone()]);
            }
            args.extend(["-c:v".into(), "copy".into(), "-c:a".into(), codec.into()]);
            if codec != "flac" {
                let bitrate = options
                    .get("bitrate")
                    .and_then(Value::as_str)
                    .filter(|bitrate| ["128k", "192k", "256k", "320k", "0"].contains(bitrate))
                    .ok_or_else(|| "Select a supported audio bitrate.".to_string())?;
                if bitrate != "0" {
                    args.extend(["-b:a".into(), bitrate.into()]);
                }
            }
        }
        _ => return Err("Unknown video processor operation.".to_string()),
    }
    Ok(ProcessorArguments {
        input_args,
        media_args: args,
    })
}

#[cfg(test)]
mod video_processor_argument_tests {
    use super::processor_arguments;
    use serde_json::json;

    #[test]
    fn merger_maps_selected_tracks_from_multiple_inputs() {
        let args = processor_arguments(
            "merge",
            3,
            &["1:2".into()],
            &["2:3".into()],
            &json!({}),
            None,
        )
        .unwrap();

        assert_eq!(
            args.media_args,
            [
                "-map",
                "0:v:0",
                "-map",
                "1:2",
                "-map",
                "2:3",
                "-map_metadata",
                "0",
                "-c",
                "copy"
            ]
        );
    }

    #[test]
    fn video_reencoding_keeps_cpu_encoding_when_acceleration_is_disabled() {
        let args = processor_arguments(
            "reencode-video",
            1,
            &[],
            &[],
            &json!({
                "videoCodec": "libx264",
                "quality": 23,
                "height": 1080,
                "hardwareAcceleration": false
            }),
            Some("input.mp4"),
        )
        .unwrap();

        assert!(args.input_args.is_empty());
        assert_eq!(
            args.media_args,
            [
                "-map",
                "0:v:0",
                "-map",
                "0:a?",
                "-c:v",
                "libx264",
                "-crf",
                "23",
                "-c:a",
                "copy",
                "-vf",
                "scale=-2:1080"
            ]
        );
    }

    #[test]
    fn audio_reencoding_preserves_an_optional_source_video_stream() {
        let args = processor_arguments(
            "reencode-audio",
            1,
            &["0:1".into()],
            &[],
            &json!({ "audioCodec": "aac", "bitrate": "192k" }),
            Some("input.mp4"),
        )
        .unwrap();

        assert_eq!(
            args.media_args,
            ["-map", "0:v:0?", "-map", "0:1", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k"]
        );
    }

    #[test]
    fn rejects_stream_maps_outside_the_selected_inputs() {
        let result =
            processor_arguments("extract-audio", 1, &["1:0".into()], &[], &json!({}), None);

        assert_eq!(result.unwrap_err(), "A selected media stream is invalid.");
    }

    #[test]
    fn rejects_frame_times_that_could_inject_ffmpeg_arguments() {
        let result = processor_arguments(
            "extract-frame",
            1,
            &[],
            &[],
            &json!({ "frameTime": "00:00:01; -i other.mp4" }),
            None,
        );

        assert_eq!(
            result.unwrap_err(),
            "Frame time must be seconds or HH:MM:SS."
        );
    }
}

#[tauri::command]
pub async fn run_video_processor(
    operation: String,
    inputs: Vec<String>,
    audio_streams: Vec<String>,
    subtitle_streams: Vec<String>,
    output: String,
    options: Value,
    app_handle: tauri::AppHandle,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if inputs.is_empty() || inputs.len() > 64 {
            return Err("Select between one and 64 input files.".to_string());
        }
        for input in &inputs {
            if input.chars().any(char::is_control) || !std::path::Path::new(input).is_file() {
                return Err(format!("Input file is missing or invalid: {input}"));
            }
        }
        if output.is_empty() || output.chars().any(char::is_control) {
            return Err("Output path is invalid.".to_string());
        }
        let output_path = std::path::Path::new(&output);
        let parent = output_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        if !parent.is_dir() {
            return Err("Output directory does not exist.".to_string());
        }
        let output_absolute = std::fs::canonicalize(parent)
            .map_err(|error| format!("Unable to access output directory: {error}"))?
            .join(
                output_path
                    .file_name()
                    .ok_or("Output file name is required.")?,
            );
        for input in &inputs {
            if let Ok(input_absolute) = std::fs::canonicalize(input) {
                if input_absolute == output_absolute {
                    return Err("Output must not overwrite one of the source files.".to_string());
                }
            }
        }
        let processor_args = processor_arguments(
            &operation,
            inputs.len(),
            &audio_streams,
            &subtitle_streams,
            &options,
            inputs.first().map(String::as_str),
        )?;
        execute_processor(
            &operation,
            &inputs,
            &processor_args.input_args,
            &processor_args.media_args,
            &output,
            &app_handle,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

fn execute_processor(
    operation: &str,
    inputs: &[String],
    input_args: &[String],
    media_args: &[String],
    output: &str,
    app_handle: &tauri::AppHandle,
) -> Result<String, String> {
    let duration = inputs
        .first()
        .and_then(|path| probe_duration(path).ok())
        .unwrap_or(0.0);
    let _activity = EngineActivity::new();
    let mut command = Command::new(ffmpeg_path());
    #[cfg(target_os = "windows")]
    command.creation_flags(0x08000000);
    command.args(["-hide_banner", "-nostats", "-progress", "pipe:1", "-y"]);
    command.args(input_args);
    for input in inputs {
        command.arg("-i").arg(input);
    }
    command.args(media_args).arg(output);
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Unable to start FFmpeg: {error}"))?;
    track_engine_pid(child.id());
    let stderr = child.stderr.take().ok_or("Unable to read FFmpeg output.")?;
    let (sender, receiver) = std::sync::mpsc::channel();
    let log_app = app_handle.clone();
    std::thread::spawn(move || {
        let mut recent = std::collections::VecDeque::new();
        for line in BufReader::new(stderr).lines().map_while(|line| match line {
            Ok(line) => Some(line),
            Err(error) => {
                eprintln!("Could not read FFmpeg stderr: {error}");
                None
            }
        }) {
            let _ = log_app.emit(
                "engine-log",
                json!({ "source": "ffmpeg", "line": &line, "kind": "output" }),
            );
            if recent.len() == 12 {
                recent.pop_front();
            }
            recent.push_back(line);
        }
        let _ = sender.send(recent.into_iter().collect::<Vec<_>>().join("\n"));
    });

    let progress = child
        .stdout
        .take()
        .ok_or("Unable to read FFmpeg progress.")?;
    for line in BufReader::new(progress).lines() {
        let line = line.map_err(|error| format!("Unable to read FFmpeg progress: {error}"))?;
        if let Some(value) = line.strip_prefix("out_time_ms=") {
            let current_time = value.parse::<f64>().unwrap_or(0.0) / 1_000_000.0;
            let percent = if duration > 0.0 {
                (current_time / duration * 100.0).clamp(0.0, 99.0)
            } else {
                0.0
            };
            let _ = app_handle.emit(
                "video-processor-progress",
                json!({
                    "operation": operation,
                    "status": "processing",
                    "percent": percent,
                    "currentSeconds": current_time,
                    "durationSeconds": duration,
                    "output": output
                }),
            );
        } else if line == "progress=end" {
            let _ = app_handle.emit(
                "video-processor-progress",
                json!({
                    "operation": operation,
                    "status": "processing",
                    "percent": 100.0,
                    "currentSeconds": duration,
                    "durationSeconds": duration,
                    "output": output
                }),
            );
        }
    }
    let status = child.wait().map_err(|error| error.to_string())?;
    let stderr = receiver.recv().unwrap_or_default();
    if !status.success() {
        let _ = app_handle.emit(
            "video-processor-progress",
            json!({ "operation": operation, "status": "error", "output": output }),
        );
        return Err(if stderr.is_empty() {
            format!("FFmpeg exited with status {status}.")
        } else {
            stderr
        });
    }
    let _ = app_handle.emit(
        "video-processor-progress",
        json!({
            "operation": operation,
            "status": "completed",
            "percent": 100.0,
            "output": output
        }),
    );
    Ok(output.to_string())
}

fn probe_duration(path: &str) -> Result<f64, String> {
    let mut command = Command::new(ffprobe_path());
    #[cfg(target_os = "windows")]
    command.creation_flags(0x08000000);
    let output = command
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "csv=p=0",
            path,
        ])
        .output()
        .map_err(|error| error.to_string())?;
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<f64>()
        .map_err(|error| error.to_string())
}
