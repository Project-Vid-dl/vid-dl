use serde::Serialize;
use serde_json::Value;
use std::process::Stdio;
use tauri::Emitter;
use url::Url;

use crate::args::{
    format_ytdlp_command, new_ytdlp_command, register_fetch_process, FetchProcessMap,
};

struct PlaylistFetchGuard {
    request_id: String,
    processes: FetchProcessMap,
}

impl Drop for PlaylistFetchGuard {
    fn drop(&mut self) {
        if let Ok(mut processes) = self.processes.lock() {
            processes.remove(&self.request_id);
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistEntry {
    id: String,
    title: String,
    url: String,
    upload_date: Option<String>,
    duration: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistInfo {
    id: String,
    title: String,
    entry_count: u64,
    entries: Vec<PlaylistEntry>,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn fetch_youtube_playlist(
    app_handle: tauri::AppHandle,
    request_id: String,
    url: String,
    ipv4: bool,
    proxy: Option<String>,
    socket_timeout: Option<u32>,
    source_address: Option<String>,
    impersonate: Option<String>,
    cookie_args: Option<Vec<String>>,
    netrc_args: Option<Vec<String>>,
    network_proxy: tauri::State<'_, crate::network::NetworkProxyManager>,
    fetch_processes: tauri::State<'_, FetchProcessMap>,
) -> Result<PlaylistInfo, String> {
    validate_youtube_playlist_url(&url)?;
    if request_id.is_empty() || request_id.chars().any(char::is_control) {
        return Err("Metadata fetch request identifier is invalid.".to_string());
    }
    let internal_proxy = network_proxy.proxy_url()?;
    let proxy = network_proxy.resolve_proxy(proxy)?;
    if internal_proxy.is_some() && source_address.is_some() {
        return Err(
            "A single adapter source cannot be combined with Multi-Network routing.".to_string(),
        );
    }

    let fetch_processes = fetch_processes.inner().clone();
    register_fetch_process(&fetch_processes, &request_id)?;

    tauri::async_runtime::spawn_blocking(move || {
        let _registration = PlaylistFetchGuard {
            request_id: request_id.clone(),
            processes: fetch_processes.clone(),
        };
        let mut command = new_ytdlp_command();
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }

        let mut args = vec![
            "--flat-playlist".to_string(),
            "--dump-single-json".to_string(),
            "--no-warnings".to_string(),
            "--ignore-errors".to_string(),
            "--yes-playlist".to_string(),
        ];
        if ipv4 || internal_proxy.is_some() {
            args.push("--force-ipv4".to_string());
        }
        if let Some(proxy) = proxy.filter(|value| !value.trim().is_empty()) {
            args.extend(["--proxy".to_string(), proxy]);
        }
        if let Some(timeout) = socket_timeout {
            args.extend(["--socket-timeout".to_string(), timeout.to_string()]);
        }
        if let Some(address) = source_address.filter(|value| !value.trim().is_empty()) {
            args.extend(["--source-address".to_string(), address]);
        }
        if let Some(target) = impersonate.filter(|value| !value.trim().is_empty()) {
            args.extend(["--impersonate".to_string(), target]);
        }
        if let Some(cookie_args) = cookie_args {
            args.extend(cookie_args);
        }
        if let Some(netrc_args) = netrc_args {
            args.extend(netrc_args);
        }
        args.push(url);

        let command_line = format_ytdlp_command(&args);
        let _ = app_handle.emit(
            "ytdlp-log",
            serde_json::json!({ "line": format!("yt-dlp {command_line}"), "kind": "cmd" }),
        );
        let _ = app_handle.emit(
            "ytdlp-log",
            serde_json::json!({ "line": "Fetching YouTube playlist metadata...", "kind": "info" }),
        );

        let mut child = command
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| {
                let message = format!("Failed to run yt-dlp: {error}");
                let _ = app_handle.emit(
                    "ytdlp-log",
                    serde_json::json!({ "line": message, "kind": "stderr" }),
                );
                message
            })?;
        let pid = child.id();
        let cancel_requested = match fetch_processes.lock() {
            Ok(mut processes) => match processes.get_mut(&request_id) {
                Some(process) => {
                    process.pid = Some(pid);
                    process.cancel_requested
                }
                None => {
                    let _ = crate::args::kill_pid(pid);
                    let _ = child.wait();
                    return Err("Metadata fetch registration was lost".into());
                }
            },
            Err(error) => {
                let kill_error = crate::args::kill_pid(pid).err();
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
            let kill_result = crate::args::kill_pid(pid);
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
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        for line in stderr.lines().filter(|line| !line.trim().is_empty()) {
            let _ = app_handle.emit(
                "ytdlp-log",
                serde_json::json!({ "line": line, "kind": "stderr" }),
            );
        }
        let data: Value = match serde_json::from_str(&stdout) {
            Ok(data) => data,
            Err(error) => {
                let message = if stderr.trim().is_empty() {
                    format!("Could not read the playlist response from yt-dlp: {error}")
                } else {
                    stderr.trim().to_string()
                };
                if stderr.trim().is_empty() {
                    let _ = app_handle.emit(
                        "ytdlp-log",
                        serde_json::json!({ "line": message, "kind": "stderr" }),
                    );
                }
                return Err(message);
            }
        };

        let playlist_id = data
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let title = data
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("YouTube Playlist")
            .to_string();
        let entries = data
            .get("entries")
            .and_then(Value::as_array)
            .ok_or_else(|| "yt-dlp did not return a playlist.".to_string())?;
        let mut result_entries = Vec::with_capacity(entries.len());
        for entry in entries {
            let Some(entry_id) = entry.get("id").and_then(Value::as_str) else {
                continue;
            };
            let entry_title = entry
                .get("title")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .unwrap_or("Untitled video")
                .to_string();
            let entry_url = entry
                .get("url")
                .and_then(Value::as_str)
                .filter(|value| value.starts_with("http://") || value.starts_with("https://"))
                .map(str::to_string)
                .unwrap_or_else(|| format!("https://www.youtube.com/watch?v={entry_id}"));
            result_entries.push(PlaylistEntry {
                id: entry_id.to_string(),
                title: entry_title,
                url: entry_url,
                upload_date: entry
                    .get("upload_date")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                duration: entry.get("duration").and_then(Value::as_f64),
            });
        }

        if result_entries.is_empty() {
            let message = "No playlist videos were returned by yt-dlp.".to_string();
            let _ = app_handle.emit(
                "ytdlp-log",
                serde_json::json!({ "line": message, "kind": "stderr" }),
            );
            return Err(message);
        }

        let entry_count = data
            .get("playlist_count")
            .and_then(Value::as_u64)
            .unwrap_or(result_entries.len() as u64);
        let _ = app_handle.emit(
            "ytdlp-log",
            serde_json::json!({
                "line": format!(
                    "Fetched playlist \"{title}\" ({entry_count} videos; {} available).",
                    result_entries.len()
                ),
                "kind": "info"
            }),
        );

        Ok(PlaylistInfo {
            id: playlist_id,
            title,
            entry_count,
            entries: result_entries,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

fn validate_youtube_playlist_url(raw: &str) -> Result<(), String> {
    let parsed = Url::parse(raw).map_err(|_| "Enter a valid YouTube playlist URL.".to_string())?;
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let youtube_host =
        host == "youtube.com" || host.ends_with(".youtube.com") || host == "youtu.be";
    let playlist_path = parsed.path().trim_end_matches('/') == "/playlist";
    let has_playlist_id = parsed
        .query_pairs()
        .any(|(key, value)| key == "list" && !value.trim().is_empty());

    if matches!(parsed.scheme(), "http" | "https")
        && youtube_host
        && playlist_path
        && has_playlist_id
    {
        Ok(())
    } else {
        Err("Only direct YouTube playlist URLs are supported here.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::validate_youtube_playlist_url;

    #[test]
    fn accepts_direct_youtube_playlist_urls() {
        for url in [
            "https://www.youtube.com/playlist?list=PL123",
            "https://music.youtube.com/playlist/?list=PL123",
        ] {
            assert!(validate_youtube_playlist_url(url).is_ok(), "{url}");
        }
    }

    #[test]
    fn rejects_video_and_non_youtube_urls() {
        for url in [
            "https://www.youtube.com/watch?v=video&list=PL123",
            "https://example.com/playlist?list=PL123",
            "https://www.youtube.com/playlist",
        ] {
            assert!(validate_youtube_playlist_url(url).is_err(), "{url}");
        }
    }
}
