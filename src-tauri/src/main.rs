#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

#[cfg(target_os = "windows")]
use std::{
    fs::File,
    process::{Command, Stdio},
};

// ← ADD THIS: required for .creation_flags() on Windows
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use tauri::{Emitter, Manager};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};
use tauri_plugin_notification::NotificationExt;
use trash::delete;

mod args;
use args::*;
mod ext;
mod http;
mod io_stats;
mod network;
mod playlist;
mod processor;
use io_stats::get_disk_io;
use network::{NetworkAdapter, NetworkProxyManager};
mod protocol;
mod scheduler;
#[cfg(target_os = "windows")]
mod snap_overlay;
mod statistics;
#[cfg(target_os = "windows")]
use snap_overlay::set_snap_hit_rect;

#[cfg(not(target_os = "windows"))]
#[tauri::command]
fn set_snap_hit_rect(
    _window: tauri::WebviewWindow,
    _x: f64,
    _y: f64,
    _w: f64,
    _h: f64,
) -> Result<(), String> {
    Ok(())
}

// ─────────────────────────────────────────────
// NATIVE TITLEBAR THEME (Windows dark/light mode)
// ─────────────────────────────────────────────
// When "Default Windows" controls are active, the real OS-drawn title bar
// is rendered by DWM (the Desktop Window Manager), completely outside the
// webview/DOM — no amount of CSS can reach it. Windows exposes exactly one
// attribute to influence its color: DWMWA_USE_IMMERSIVE_DARK_MODE, set via
// dwmapi.dll's DwmSetWindowAttribute. This is called:
//   - once at startup (main()'s setup), using the saved theme
//   - whenever set_native_window(true) is invoked (switching INTO native mode)
//   - whenever the in-app theme changes while native mode is already active
//     (see set_titlebar_theme, invoked from app.js)
//
// Implemented via raw FFI to dwmapi.dll instead of a "windows"/"winapi" crate
// dependency — DwmSetWindowAttribute has a stable, simple C ABI, so this adds
// zero new Cargo.toml dependencies.
#[cfg(target_os = "windows")]
mod dwm {
    use std::os::raw::{c_int, c_void};

    #[allow(non_upper_case_globals)]
    pub const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;

    #[allow(non_upper_case_globals)]
    pub const DWMWA_CAPTION_COLOR: u32 = 35;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut c_void,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> c_int;
    }

    /// Sets the immersive dark-mode flag on the given HWND. `is_dark = true`
    /// makes the native title bar (and its min/max/close glyphs) dark;
    /// `false` reverts to the standard light title bar. Safe to call even if
    /// decorations are currently off — DWM just ignores it until the native
    /// title bar is actually shown.
    pub fn set_dark_mode(hwnd: *mut c_void, is_dark: bool) {
        let value: i32 = if is_dark { 1 } else { 0 };
        unsafe {
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                &value as *const i32 as *const c_void,
                std::mem::size_of::<i32>() as u32,
            );
        }
    }

    /// Sets the native title bar caption color using DWMWA_CAPTION_COLOR (35).
    /// `color` is a COLORREF value (0x00BBGGRR, e.g. `0x00121111` = `#111112`).
    /// Alpha is ignored by DWM — only the RGB bytes are used.
    pub fn set_caption_color(hwnd: *mut c_void, color: u32) {
        unsafe {
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_CAPTION_COLOR,
                &color as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

// Cross-platform no-op so call sites don't need #[cfg] guards everywhere —
// only Windows actually has a native title bar whose color we can influence
// this way; macOS/Linux window managers handle their own title bar theming.
// Caption colour for the in-app Aurora / Legacy Dark themes (0 = none).
// Kept here so later set_titlebar_theme calls don't overwrite it.
static SKIN_CAPTION: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

#[cfg(target_os = "windows")]
fn apply_titlebar_theme(window: &tauri::WebviewWindow, is_dark: bool) {
    if let Ok(hwnd) = window.hwnd() {
        dwm::set_dark_mode(hwnd.0 as *mut std::os::raw::c_void, is_dark);
        // Caption follows the effective theme: #111112 (dark) / #FFFFFF (light).
        // COLORREF layout: 0x00BBGGRR → dark R=0x11,G=0x11,B=0x12; light all 0xFF.
        let skin = SKIN_CAPTION.load(std::sync::atomic::Ordering::Relaxed);
        let caption: u32 = match (is_dark, skin) {
            (false, _) => 0x00FFFFFF,
            (true, 0) => 0x00121111,
            (true, color) => color,
        };
        dwm::set_caption_color(hwnd.0 as *mut std::os::raw::c_void, caption);
    }
}

#[cfg(not(target_os = "windows"))]
fn apply_titlebar_theme(_window: &tauri::WebviewWindow, _is_dark: bool) {
    // No-op on non-Windows targets.
}

// ─────────────────────────────────────────────
// NATIVE TITLEBAR THEME (Windows dark/light mode)
// ─────────────────────────────────────────────

#[tauri::command]
fn native_notify(
    app_handle: tauri::AppHandle,
    title: String,
    body: String,
    sound: bool,
) -> Result<(), String> {
    let mut builder = app_handle.notification().builder().title(title).body(body);
    if sound {
        builder = builder.sound("Default");
    }
    builder.show().map_err(|e| e.to_string())?;
    Ok(())
}

// ─────────────────────────────────────────────
// REVEAL IN FOLDER
// ─────────────────────────────────────────────

#[tauri::command]
fn reveal_in_folder(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    let dir = if p.is_dir() {
        p.to_path_buf()
    } else {
        p.parent().unwrap_or(p).to_path_buf()
    };
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ─────────────────────────────────────────────
// SIMPLE WRAPPER
// ─────────────────────────────────────────────

#[tauri::command]
fn path_exists(path: String) -> Result<bool, String> {
    Ok(std::path::Path::new(&path).exists())
}

#[tauri::command]
fn path_is_directory(path: String) -> Result<bool, String> {
    Ok(std::path::Path::new(&path).is_dir())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FileMetaInfo {
    size: u64,
    created: u64, // epoch ms
}

#[tauri::command]
fn get_file_metadata(path: String) -> Result<FileMetaInfo, String> {
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    let created = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(FileMetaInfo {
        size: meta.len(),
        created,
    })
}

// Longest common substring (chars) used to score name similarity.
fn lcs_len(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut table = vec![0u16; (a.len() + 1) * (b.len() + 1)];
    let mut best = 0u16;
    for i in 1..=a.len() {
        for j in 1..=b.len() {
            if a[i - 1] == b[j - 1] {
                let v = table[(i - 1) * (b.len() + 1) + (j - 1)] + 1;
                table[i * (b.len() + 1) + j] = v;
                if v > best {
                    best = v;
                }
            }
        }
    }
    best as usize
}

// Scans a folder (files directly inside it) and returns, for every history
// item, the best matching file path — scored on file name similarity, size
// and creation date. `None` = no plausible match found.
#[tauri::command]
fn match_history_files_in_folder(
    folder: String,
    items: Vec<HistoryItem>,
) -> Result<Vec<Option<String>>, String> {
    struct Candidate {
        name: String,
        path: String,
        size: u64,
        created: i64,
    }

    let mut candidates: Vec<Candidate> = Vec::new();
    let dir = std::fs::read_dir(&folder).map_err(|e| format!("Cannot read folder: {e}"))?;
    for entry in dir.flatten() {
        let Ok(ftype) = entry.file_type() else {
            continue;
        };
        if !ftype.is_file() {
            continue;
        }
        let path = entry.path();
        let name = path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        let created = meta
            .created()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        candidates.push(Candidate {
            name,
            path: path.to_string_lossy().into_owned(),
            size: meta.len(),
            created,
        });
    }

    if candidates.is_empty() {
        return Ok(items.iter().map(|_| None).collect());
    }

    fn stem(name: &str) -> &str {
        match name.rfind('.') {
            Some(i) if i > 0 => &name[..i],
            _ => name,
        }
    }

    let mut taken = vec![false; candidates.len()];
    let mut result: Vec<Option<String>> = vec![None; items.len()];

    for (i, item) in items.iter().enumerate() {
        let expected = item.file_name.trim().to_lowercase();
        let expected_stem = stem(&expected).to_string();
        let target_size = item.filesize as i64;
        let target_created = item.timestamp;

        let mut best_score = 0i64;
        let mut best_idx: Option<usize> = None;

        for (ci, cand) in candidates.iter().enumerate() {
            if taken[ci] {
                continue;
            }
            let cand_lower = cand.name.to_lowercase();
            let cand_stem = stem(&cand_lower).to_string();

            let mut score: i64 = 0;

            if expected == cand_lower {
                score += 100;
            } else if expected_stem == cand_stem {
                score += 80;
            } else if !expected_stem.is_empty() && !cand_stem.is_empty() {
                if expected_stem.contains(&cand_stem) || cand_stem.contains(&expected_stem) {
                    score += 60;
                } else if expected_stem.len() >= 5 && cand_stem.len() >= 5 {
                    let common = lcs_len(&expected_stem, &cand_stem);
                    if common >= 6 {
                        score += 60;
                    } else if common >= 3 {
                        score += 30;
                    }
                }
            }

            if target_size > 0 {
                let diff = (target_size - cand.size as i64).abs();
                if diff == 0 {
                    score += 50;
                } else if diff < target_size / 10 {
                    score += 35;
                } else if diff < target_size / 2 {
                    score += 15;
                }
            }

            if cand.created > 0 && target_created > 0 {
                let diff = (cand.created - target_created).abs();
                if diff < 6 * 3600 * 1000 {
                    score += 40;
                } else if diff < 48 * 3600 * 1000 {
                    score += 25;
                } else if diff < 7 * 24 * 3600 * 1000 {
                    score += 10;
                }
            }

            if score > best_score {
                best_score = score;
                best_idx = Some(ci);
            }
        }

        if let Some(ci) = best_idx {
            if best_score >= 60 {
                result[i] = Some(candidates[ci].path.clone());
                taken[ci] = true;
            }
        }
    }

    Ok(result)
}

#[tauri::command]
fn open_file(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/c", "start", "", &path])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn open_third_party_licenses(app: tauri::AppHandle) -> Result<(), String> {
    let path = app
        .path()
        .resolve(
            "licenses/3rdpartylicenses.txt",
            tauri::path::BaseDirectory::Resource,
        )
        .map_err(|error| format!("Could not locate third-party notices: {error}"))?;
    if !path.is_file() {
        return Err(format!(
            "Third-party notices file was not found: {}",
            path.display()
        ));
    }
    open_file(path.to_string_lossy().into_owned())
}

fn metadata_export_filename(suggested_name: &str) -> String {
    let mut name = suggested_name
        .chars()
        .map(|character| {
            if character.is_control()
                || matches!(
                    character,
                    '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
                )
            {
                '_'
            } else {
                character
            }
        })
        .collect::<String>();
    name = name.trim().trim_end_matches('.').trim_end().to_string();
    if name.to_ascii_lowercase().ends_with(".txt") {
        name.truncate(name.len() - 4);
    }
    if name.is_empty() {
        name.push_str("video-metadata");
    }

    let device_name = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_uppercase();
    if matches!(
        device_name.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        name.insert(0, '_');
    }

    format!("{name}.txt")
}

#[cfg(test)]
mod metadata_export_tests {
    use super::metadata_export_filename;

    #[test]
    fn sanitizes_filename_and_keeps_a_single_txt_extension() {
        assert_eq!(
            metadata_export_filename("report: sample?.txt"),
            "report_ sample_.txt"
        );
    }

    #[test]
    fn falls_back_for_empty_names_and_avoids_windows_device_names() {
        assert_eq!(metadata_export_filename("..."), "video-metadata.txt");
        assert_eq!(metadata_export_filename("CON"), "_CON.txt");
    }
}

#[tauri::command]
async fn save_video_metadata_text(
    app: tauri::AppHandle,
    suggested_name: String,
    content: String,
) -> Result<bool, String> {
    let file_name = metadata_export_filename(&suggested_name);
    let Some(file_path) = app
        .dialog()
        .file()
        .set_title("Save video metadata")
        .add_filter("Text file", &["txt"])
        .set_file_name(file_name)
        .blocking_save_file()
    else {
        return Ok(false);
    };

    let mut path = file_path
        .into_path()
        .map_err(|error| format!("Could not access the selected save path: {error}"))?;
    let is_txt = path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.eq_ignore_ascii_case("txt"))
        .unwrap_or(false);
    if !is_txt {
        path.set_extension("txt");
    }

    std::fs::write(&path, content).map_err(|error| {
        format!(
            "Could not save video metadata to {}: {error}",
            path.display()
        )
    })?;
    Ok(true)
}

fn is_completed_history_item(item: &HistoryItem) -> bool {
    match item.status.as_deref() {
        Some(status) => {
            status.eq_ignore_ascii_case("completed") || status.eq_ignore_ascii_case("done")
        }
        None => {
            item.timestamp > 0
                && (!item.file_path.trim().is_empty() || !item.file_name.trim().is_empty())
        }
    }
}

fn history_item_matches_preview_path(
    item: &HistoryItem,
    preview_path: &std::path::Path,
    canonical_preview_path: &std::path::Path,
) -> bool {
    if let Ok(item_path) = std::fs::canonicalize(&item.file_path) {
        if item_path == canonical_preview_path
            || (preview_path.is_dir()
                && is_torrent_history_item(item)
                && item_path.is_file()
                && item_path.parent() == Some(canonical_preview_path))
        {
            return true;
        }
    }

    let expected_name = if item.file_name.is_empty() {
        std::path::Path::new(&item.file_path)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("")
    } else {
        item.file_name.as_str()
    };
    let actual_name = preview_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    !expected_name.is_empty() && expected_name.eq_ignore_ascii_case(actual_name)
}

fn is_torrent_history_item(item: &HistoryItem) -> bool {
    let is_aria2 = item.platform.eq_ignore_ascii_case("HTTP/Torrent · aria2c");
    let is_magnet = item
        .url
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("magnet:"));
    let is_torrent_file = std::path::Path::new(&item.url)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("torrent") || extension.eq_ignore_ascii_case("magnet")
        });
    is_aria2 && (is_magnet || is_torrent_file || std::path::Path::new(&item.file_path).is_dir())
}

#[tauri::command]
async fn preview_history_download(download_id: String, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let history = load_history()?;
        let preview_path = std::path::Path::new(&path);
        if !preview_path.is_file() && !preview_path.is_dir() {
            return Err("The downloaded file does not exist.".to_string());
        }

        let canonical_preview_path =
            std::fs::canonicalize(preview_path).map_err(|e| e.to_string())?;
        let is_history_download = history.iter().any(|item| {
            let is_allowed_directory = !preview_path.is_dir() || is_torrent_history_item(item);
            if download_id.is_empty() {
                is_allowed_directory
                    && is_completed_history_item(item)
                    && history_item_matches_preview_path(
                        item,
                        preview_path,
                        &canonical_preview_path,
                    )
            } else {
                is_allowed_directory
                    && item.download_id == download_id
                    && is_completed_history_item(item)
                    && history_item_matches_preview_path(
                        item,
                        preview_path,
                        &canonical_preview_path,
                    )
            }
        });
        if !is_history_download {
            return Err("This file is not a completed history download.".to_string());
        }

        previewer::open(&path).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod history_preview_tests {
    use super::*;

    fn history_item(
        status: Option<&str>,
        timestamp: i64,
        file_path: &str,
        file_name: &str,
    ) -> HistoryItem {
        HistoryItem {
            url: String::new(),
            download_id: String::new(),
            file_path: file_path.to_string(),
            file_name: file_name.to_string(),
            format_id: String::new(),
            title: String::new(),
            platform: String::new(),
            format: String::new(),
            quality: String::new(),
            filesize: 0,
            timestamp,
            started_at: None,
            status: status.map(str::to_string),
            resume_data: None,
        }
    }

    #[test]
    fn accepts_legacy_completed_history_without_a_status() {
        let item = history_item(None, 1, "", "video.mp4");
        assert!(is_completed_history_item(&item));
    }

    #[test]
    fn rejects_incomplete_and_unmarked_history_entries() {
        assert!(!is_completed_history_item(&history_item(
            Some("downloading"),
            1,
            "video.mp4",
            "video.mp4"
        )));
        assert!(!is_completed_history_item(&history_item(
            None,
            0,
            "video.mp4",
            "video.mp4"
        )));
    }

    #[test]
    fn allows_completed_aria2_torrent_directories_for_preview() {
        let folder =
            std::env::temp_dir().join(format!("history-torrent-preview-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).unwrap();
        let folder_path = folder.to_string_lossy().into_owned();
        let canonical = std::fs::canonicalize(&folder).unwrap();
        let mut item = history_item(Some("completed"), 1, &folder_path, "Movie.torrent");
        item.url = r"C:\Downloads\Movie.torrent".to_string();
        item.platform = "HTTP/Torrent · aria2c".to_string();

        assert!(is_torrent_history_item(&item));
        assert!(history_item_matches_preview_path(
            &item, &folder, &canonical
        ));

        let payload = folder.join("WWW.YTS.AG.jpg");
        std::fs::write(&payload, b"").unwrap();
        item.file_path = payload.to_string_lossy().into_owned();
        assert!(history_item_matches_preview_path(
            &item, &folder, &canonical
        ));

        item.platform = "YouTube Video".to_string();
        assert!(!is_torrent_history_item(&item));
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn repairs_unescaped_windows_path_separators_in_history_json() {
        let json = r#"{"file_path":"D:\Spider-Man\Movie.mp4","title":"A \"quoted\" title"}"#;
        let repaired = escape_invalid_json_backslashes(json);
        let value: serde_json::Value = serde_json::from_str(&repaired).unwrap();
        assert_eq!(
            value["file_path"].as_str(),
            Some(r"D:\Spider-Man\Movie.mp4")
        );
        assert_eq!(value["title"].as_str(), Some("A \"quoted\" title"));
    }

    #[test]
    fn leaves_valid_json_backslash_escapes_unchanged() {
        let json = r#"{"file_path":"C:\\Users\\HP\\Downloads\\movie.mp4","line":"first\nsecond"}"#;
        let repaired = escape_invalid_json_backslashes(json);
        assert_eq!(repaired, json);
        let value: serde_json::Value = serde_json::from_str(&repaired).unwrap();
        assert_eq!(
            value["file_path"].as_str(),
            Some(r"C:\Users\HP\Downloads\movie.mp4")
        );
        assert_eq!(value["line"].as_str(), Some("first\nsecond"));
    }

    #[test]
    fn marks_only_downloading_history_as_cancelled() {
        let mut items = vec![
            history_item(Some("downloading"), 0, "", "active.mp4"),
            history_item(Some("completed"), 123, "", "complete.mp4"),
            history_item(None, 0, "", "legacy.mp4"),
        ];

        assert!(mark_in_progress_history_cancelled(&mut items));
        assert_eq!(items[0].status.as_deref(), Some("cancelled"));
        assert_eq!(items[1].status.as_deref(), Some("completed"));
        assert_eq!(items[1].timestamp, 123);
        assert_eq!(items[2].status, None);
        assert!(!mark_in_progress_history_cancelled(&mut items));
    }

    #[test]
    fn preserves_disabled_master_authentication_when_cookie_auth_is_enabled() {
        let value = serde_json::json!({
            "theme": "dark",
            "controls": "native",
            "thumbnail": false,
            "subs": false,
            "no_playlist": true,
            "output_dir": "",
            "speed_limit": "",
            "proxy_enabled": false,
            "proxy_url": "",
            "ipv4_enabled": false,
            "auth_enabled": false,
            "cookie_enabled": true
        });

        let settings: Settings = serde_json::from_value(value).unwrap();
        let saved = serde_json::to_value(settings).unwrap();

        assert_eq!(saved["auth_enabled"], false);
        assert_eq!(saved["cookie_enabled"], true);
    }

    #[test]
    fn new_settings_default_to_no_playlist_and_disabled_authentication() {
        let value = serde_json::json!({
            "theme": "dark",
            "controls": "native",
            "thumbnail": false,
            "subs": false,
            "output_dir": "",
            "speed_limit": "",
            "proxy_enabled": false,
            "proxy_url": "",
            "ipv4_enabled": false
        });

        let settings: Settings = serde_json::from_value(value).unwrap();
        let saved = serde_json::to_value(settings).unwrap();

        assert_eq!(saved["no_playlist"], true);
        assert_eq!(saved["auth_enabled"], false);
        assert_eq!(saved["cookie_enabled"], false);
        assert_eq!(saved["cookie_txt_enabled"], false);
        assert_eq!(saved["cookie_txt_path"], "");
        assert_eq!(saved["netrc_enabled"], false);
    }

    #[test]
    fn cookie_txt_authentication_preferences_round_trip() {
        let value = serde_json::json!({
            "theme": "dark",
            "controls": "native",
            "thumbnail": false,
            "subs": false,
            "no_playlist": true,
            "output_dir": "",
            "speed_limit": "",
            "proxy_enabled": false,
            "proxy_url": "",
            "ipv4_enabled": false,
            "cookie_txt_enabled": true,
            "cookie_txt_path": "cookies.txt"
        });

        let settings: Settings = serde_json::from_value(value).unwrap();
        let saved = serde_json::to_value(settings).unwrap();

        assert_eq!(saved["cookie_txt_enabled"], true);
        assert_eq!(saved["cookie_txt_path"], "cookies.txt");
    }
}

#[tauri::command]
fn move_to_trash(path: String) -> Result<(), String> {
    delete(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn rename_file(old_path: String, new_path: String) -> Result<(), String> {
    std::fs::rename(&old_path, &new_path).map_err(|e| e.to_string())
}

#[tauri::command]
async fn find_history_file(
    download_id: String,
    file_name: String,
    original_path: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut candidates = Vec::new();
        let default_root = default_download_dir();

        // Normalize fullwidth characters to ASCII equivalents for matching
        fn normalize(s: &str) -> String {
            s.replace('\u{FF5C}', "|") // fullwidth vertical line → pipe
                .replace('\u{FF0F}', "/") // fullwidth solidus → slash
                .replace('\u{FF1A}', ":") // fullwidth colon → colon
                .replace('|', "") // stdout (cp1252) drops ｜ entirely, so old
                                  // entries have bare gaps — strip pipes from both
                                  // sides to still match
        }

        fn matches_name(name: &str, download_id: &str, file_name: &str) -> bool {
            let lower = normalize(&name.to_lowercase());
            let norm_file = normalize(&file_name.to_lowercase());
            let norm_id = normalize(&download_id.to_lowercase());
            // Match by download_id (contained in filename)
            if !norm_id.is_empty() && lower.contains(&norm_id) {
                return true;
            }
            // Exact filename match
            if !norm_file.is_empty() && lower == norm_file {
                return true;
            }
            // Match by stem (filename without extension) — handles m4a→mp3 conversion
            if !norm_file.is_empty() {
                let stem = std::path::Path::new(&norm_file)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("");
                let name_stem = std::path::Path::new(&lower)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("");
                if !stem.is_empty() && !name_stem.is_empty() && stem == name_stem {
                    return true;
                }
            }
            // Legacy entries stored every intermediate stream joined by ", " —
            // try each part as its own candidate.
            if file_name.contains(", ") {
                for part in file_name.split(", ") {
                    if matches_name(name, download_id, part) {
                        return true;
                    }
                }
            }
            false
        }

        fn scan_dir(
            root: &std::path::Path,
            download_id: &str,
            file_name: &str,
            out: &mut Vec<String>,
        ) {
            if let Ok(entries) = std::fs::read_dir(root) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        scan_dir(&path, download_id, file_name, out);
                    } else if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                        if matches_name(name, download_id, file_name) {
                            out.push(path.to_string_lossy().to_string());
                            return;
                        }
                    }
                }
            }
        }

        if !original_path.is_empty() {
            let original = std::path::Path::new(&original_path);
            if let Some(parent) = original.parent() {
                scan_dir(parent, &download_id, &file_name, &mut candidates);
            }
        }

        scan_dir(
            std::path::Path::new(&default_root),
            &download_id,
            &file_name,
            &mut candidates,
        );
        Ok(candidates.into_iter().next().unwrap_or_default())
    })
    .await
    .map_err(|error| format!("History file search failed: {error}"))?
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/c", "start", "", &url])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

// Runs "winget upgrade ProjectVid.VidDl" — the app's own updater. Used by the
// update dialog's "Update" button.
#[tauri::command]
async fn run_winget_upgrade() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        tauri::async_runtime::spawn_blocking(|| {
            let status = Command::new("winget")
                .args([
                    "upgrade",
                    "ProjectVid.VidDl",
                    "--silent",
                    "--accept-source-agreements",
                    "--accept-package-agreements",
                ])
                .creation_flags(0x08000000)
                .status()
                .map_err(|e| format!("Failed to run winget upgrade: {}", e))?;

            if status.success() {
                Ok("Update complete".into())
            } else {
                Err("winget upgrade failed".into())
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err("In-app package updates are only available on Windows.".into())
    }
}

// ─────────────────────────────────────────────
// EXTERNAL WINGET UPDATE (FORCE-UPDATE FLOW)
// ─────────────────────────────────────────────
// Spawns "winget install -e --id ProjectVid.VidDl" as a DETACHED process so it
// keeps running even after this app exits (the app cannot replace its own exe
// while running). A monitor thread watches winget's log for download progress,
// streams it to the UI, and auto-quits the app once the installer download is
// complete (~90% of the work) so winget can overwrite the app files.
#[tauri::command]
fn start_external_update(app_handle: tauri::AppHandle) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        let log_path = std::env::temp_dir().join("vid-dl-winget-update.log");
        let file = File::create(&log_path).map_err(|e| e.to_string())?;
        let file2 = file.try_clone().map_err(|e| e.to_string())?;

        let child = Command::new("winget")
            .args([
                "install",
                "-e",
                "--id",
                "ProjectVid.VidDl",
                "--silent",
                "--accept-source-agreements",
                "--accept-package-agreements",
            ])
            // DETACHED_PROCESS — no console window; child survives app exit.
            .creation_flags(0x00000008)
            .stdin(Stdio::null())
            .stdout(Stdio::from(file))
            .stderr(Stdio::from(file2))
            .spawn()
            .map_err(|e| format!("Failed to start winget: {}", e))?;

        let pid = child.id();
        std::thread::spawn(move || monitor_winget_update(app_handle, child, log_path));
        Ok(format!("winget update started (pid {})", pid))
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = app_handle;
        Err("External package updates are only available on Windows.".into())
    }
}

#[cfg(target_os = "windows")]
fn monitor_winget_update(
    app: tauri::AppHandle,
    mut child: std::process::Child,
    log_path: std::path::PathBuf,
) {
    let mut last_percent: i32 = -1;
    let mut saw_download = false;
    let mut saw_done = false;

    loop {
        std::thread::sleep(Duration::from_millis(400));

        let content = std::fs::read_to_string(&log_path).unwrap_or_default();
        for line in content.lines() {
            let t = line.trim();
            if t.starts_with("Downloading ") {
                saw_download = true;
            }
            // Hash verified == download finished; install phase begins right after.
            if t.contains("Successfully verified installer hash")
                || t.contains("Starting package install")
                || t.contains("Successfully installed")
            {
                saw_done = true;
            }
        }

        let percent = if saw_done {
            100
        } else {
            parse_winget_progress(&content).unwrap_or(if saw_download { 10 } else { 0 })
        };
        if percent != last_percent {
            last_percent = percent;
            let _ = app.emit("update-progress", serde_json::json!({ "percent": percent }));
        }

        // Download finished — winget is about to replace app files. Quit NOW so
        // the installer is not blocked by the running exe.
        if saw_done {
            std::thread::sleep(Duration::from_millis(800));
            std::process::exit(0);
        }

        if let Ok(Some(status)) = child.try_wait() {
            if status.success() {
                let _ = app.emit("update-progress", serde_json::json!({ "percent": 100 }));
                std::thread::sleep(Duration::from_millis(500));
                std::process::exit(0);
            }
            let tail: String = content
                .lines()
                .rev()
                .take(8)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join("\n");
            let msg = if tail.is_empty() {
                "winget update failed".to_string()
            } else {
                tail
            };
            let _ = app.emit("update-failed", serde_json::json!({ "message": msg }));
            return;
        }
    }
}

// winget prints download progress like "  45.6 MB / 120.3 MB" or "45%",
// rewriting the same row via '\r' — split on both and keep the latest match.
#[cfg(target_os = "windows")]
fn parse_winget_progress(content: &str) -> Option<i32> {
    let mut best: Option<i32> = None;
    for t in content.split(['\n', '\r']) {
        let t = t.trim();
        if let Some(idx) = t.find(" / ") {
            let (left, right) = (&t[..idx], &t[idx + 3..]);
            if let (Some(a), Some(b)) = (parse_winget_bytes(left), parse_winget_bytes(right)) {
                if b > 0.0 {
                    let pct = ((a / b) * 100.0).round() as i32;
                    best = Some(pct.clamp(0, 100));
                }
            }
            continue;
        }
        if let Some(pct_pos) = t.find('%') {
            let before = &t[..pct_pos];
            let num: String = before
                .chars()
                .rev()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            if let Ok(v) = num.parse::<f64>() {
                let pct = v.round() as i32;
                if (0..=100).contains(&pct) {
                    best = Some(pct);
                }
            }
        }
    }
    best
}

#[cfg(target_os = "windows")]
fn parse_winget_bytes(token: &str) -> Option<f64> {
    let mut parts = token.split_whitespace();
    let num: f64 = parts.next()?.parse().ok()?;
    let unit = parts.next().unwrap_or("B").to_ascii_uppercase();
    let mult = match unit.as_str() {
        "B" => 1.0,
        "KB" => 1e3,
        "MB" => 1e6,
        "GB" => 1e9,
        "KIB" => 1024.0,
        "MIB" => 1024.0 * 1024.0,
        "GIB" => 1024.0 * 1024.0 * 1024.0,
        _ => return None,
    };
    Some(num * mult)
}

// ─────────────────────────────────────────────
// WINDOW DECORATIONS
// ─────────────────────────────────────────────

#[tauri::command]
fn set_native_window(enabled: bool, is_dark: bool, window: tauri::WebviewWindow) {
    let _ = window.set_decorations(enabled);
    apply_titlebar_theme(&window, is_dark);
}

// Re-syncs the native title bar's dark/light mode without touching
// decorations at all — used when the user changes the in-app theme (or the
// OS-level theme changes while "System" is selected) while native window
// controls are already the active mode. Safe to call even if decorations
// are currently off; DWM simply ignores it until they're shown.
#[tauri::command]
fn set_titlebar_theme(is_dark: bool, window: tauri::WebviewWindow) {
    apply_titlebar_theme(&window, is_dark);
}

#[tauri::command]
fn set_titlebar_skin(skin: String, is_dark: bool, window: tauri::WebviewWindow) {
    // COLORREF layout: 0x00BBGGRR
    let color = match skin.as_str() {
        "aurora" => 0x00302311, // #112330
        "legacy" => 0x00242424, // #242424
        _ => 0,
    };
    SKIN_CAPTION.store(color, std::sync::atomic::Ordering::Relaxed);
    apply_titlebar_theme(&window, is_dark);
}

// ─────────────────────────────────────────────
// START AT LOGIN
// ─────────────────────────────────────────────
// Uses the platform's per-user startup registration.

#[tauri::command]
fn set_startup_on_start(enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::*;
        use winreg::RegKey;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = hkcu
            .create_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run")
            .map_err(|e| e.to_string())?;

        if enabled {
            let exe_path = std::env::current_exe()
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .to_string();
            key.set_value("Vid-dl", &format!("\"{exe_path}\""))
                .map_err(|e| e.to_string())?;
        } else {
            match key.delete_value("Vid-dl") {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.to_string()),
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        let config_dir = dirs::config_dir()
            .ok_or_else(|| "Could not determine the user configuration directory.".to_string())?;
        let autostart_dir = config_dir.join("autostart");
        let entry_path = autostart_dir.join("vid-dl.desktop");
        if enabled {
            let executable = app_executable_path()?;
            let executable = executable.to_string_lossy();
            if executable.chars().any(char::is_control) {
                return Err("The app executable path cannot be used for desktop autostart.".into());
            }
            let executable = executable
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace('%', "%%");
            std::fs::create_dir_all(&autostart_dir).map_err(|error| error.to_string())?;
            std::fs::write(
                entry_path,
                format!(
                    "[Desktop Entry]\nType=Application\nName=Vid-dl\nExec=\"{executable}\"\nTerminal=false\nX-GNOME-Autostart-enabled=true\n"
                ),
            )
            .map_err(|error| error.to_string())?;
        } else {
            match std::fs::remove_file(entry_path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.to_string()),
            }
        }
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = enabled;
        return Err("Starting Vid-dl at login is not supported on this platform.".into());
    }

    Ok(())
}

// ─────────────────────────────────────────────
// Settings Saving and Retrieving
// ─────────────────────────────────────────────

use serde::de::{self, Deserializer};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug)]
struct Settings {
    theme: String,
    controls: String,
    thumbnail: bool,
    subs: bool,
    #[serde(default = "default_sub_source")]
    sub_source: String, // "manual" | "auto" | "both"
    #[serde(default = "default_sub_lang_pref")]
    sub_lang_pref: String, // "en" | "en_selected" | "all"
    #[serde(default)]
    sub_langs_custom: String, // comma-separated codes for "en_selected"
    #[serde(default = "default_sub_format")]
    sub_format: String, // "best" | "srt" | "vtt" | "ass"
    #[serde(default)]
    sub_embed: bool,
    #[serde(default = "default_true")]
    sub_separate: bool,
    #[serde(default)]
    sub_filename_template: String,
    #[serde(default)]
    metadata: bool,
    #[serde(default = "default_true")]
    no_playlist: bool,
    output_dir: String,
    #[serde(default)]
    output_template: String,
    #[serde(default)]
    video_filename_template: String,
    #[serde(default)]
    audio_filename_template: String,
    #[serde(default)]
    restrict_filenames: bool,
    #[serde(default)]
    playlist_reverse: bool,
    #[serde(default = "default_duplicate_handling")]
    duplicate_handling: String, // "rename" | "replace" | "abort"
    speed_limit: String,
    proxy_enabled: bool,
    proxy_url: String,
    ipv4_enabled: bool,
    #[serde(default)]
    socket_timeout: String, // empty string = use yt-dlp default (spec §1)
    #[serde(default)]
    source_address_name: String, // adapter NAME (e.g. "Ethernet"), empty/"" = Automatic.
    // Stored by name, not IP, since IPs can change between
    // launches (DHCP) — the IP is re-resolved live each time
    // via get_network_adapters() rather than trusted from disk.
    #[serde(default)]
    multi_network_enabled: bool,
    #[serde(default)]
    multi_network_adapters: Vec<String>,
    #[serde(default = "default_preset")]
    preset: String,
    #[serde(default)]
    custom_presets: Vec<serde_json::Value>,
    #[serde(default)]
    notifications_enabled: bool,
    #[serde(default = "default_notif_true")]
    notify_sound_enabled: bool,
    #[serde(default = "default_notif_true")]
    notify_queue_added: bool,
    #[serde(default = "default_notif_true")]
    notify_milestone: bool,
    #[serde(default = "default_notif_true")]
    notify_download_complete: bool,
    #[serde(default = "default_notif_true")]
    notify_done: bool,
    #[serde(default = "default_notif_true")]
    notify_error: bool,
    #[serde(default)]
    notify_queue_done: bool,
    #[serde(default = "default_notif_true")]
    notify_playlist_done: bool,
    #[serde(default = "default_notif_true")]
    notify_app_update: bool,
    #[serde(default)]
    notify_dependency_update: bool,
    #[serde(default)]
    auto_update_ytdlp: bool,
    #[serde(default)]
    ffmpeg_path: String,
    #[serde(default)]
    aria2c_path: String,
    #[serde(default)]
    aria2c_ytdlp_enabled: bool,
    #[serde(default)]
    aria2_output_dir: String,
    #[serde(default)]
    aria2_speed_limit_kib: u32,
    #[serde(default)]
    aria2_connections: u8,
    #[serde(default)]
    aria2_split: u8,
    #[serde(default)]
    aria2_max_tries: u8,
    #[serde(default)]
    aria2_retry_wait: u8,
    #[serde(default)]
    aria2_min_split_size_mib: u16,
    #[serde(default)]
    aria2_upload_limit_kib: u32,
    #[serde(default = "default_aria2_file_allocation")]
    aria2_file_allocation: String,
    #[serde(default = "default_true")]
    aria2_check_integrity: bool,
    #[serde(default = "default_true")]
    aria2_enable_dht: bool,
    #[serde(default)]
    aria2_disable_ipv6: bool,
    #[serde(default)]
    auto_paste: bool,
    #[serde(default)]
    startup_on_start: bool,
    #[serde(default)]
    minimize_to_tray: bool,
    #[serde(default)]
    hardware_acceleration: bool,
    #[serde(default)]
    auto_filling: bool,
    #[serde(default)]
    auth_enabled: bool,
    #[serde(default)]
    cookie_enabled: bool,
    #[serde(default = "default_cookie_browser")]
    cookie_browser: String,
    #[serde(default = "default_cookie_profile")]
    cookie_profile: String,
    #[serde(default)]
    netrc_enabled: bool,
    #[serde(default)]
    cookie_txt_enabled: bool,
    #[serde(default)]
    cookie_txt_path: String,
    #[serde(default)]
    sponsorblock_enabled: bool,
    #[serde(default = "default_sponsorblock_action")]
    sponsorblock_action: String,
    #[serde(default)]
    sponsorblock_categories: Vec<String>,
}

fn default_preset() -> String {
    "choose".to_string()
}

fn default_duplicate_handling() -> String {
    "rename".to_string()
}

fn default_notif_true() -> bool {
    true
}

fn default_cookie_browser() -> String {
    "edge".to_string()
}

fn default_cookie_profile() -> String {
    "default".to_string()
}

fn default_sponsorblock_action() -> String {
    "mark".to_string()
}

fn default_sub_source() -> String {
    "auto".to_string()
}

fn default_sub_lang_pref() -> String {
    "en".to_string()
}

fn default_sub_format() -> String {
    "best".to_string()
}

fn default_aria2_file_allocation() -> String {
    "none".to_string()
}

fn default_true() -> bool {
    true
}

// Save settings
#[tauri::command]
async fn save_settings(
    settings: Settings,
    network_proxy: tauri::State<'_, NetworkProxyManager>,
) -> Result<(), String> {
    let network_proxy = network_proxy.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        network_proxy.configure(
            settings.multi_network_enabled,
            settings.multi_network_adapters.clone(),
            settings.proxy_enabled,
        )?;

        println!("[settings] save_settings: {:?}", settings);
        let json = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
        let folder = app_data_folder()?;
        let settings_path = format!("{}/settings.json", folder);
        std::fs::write(settings_path, json).map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

// Load settings
#[tauri::command]
fn load_settings() -> Result<Settings, String> {
    let settings_path = std::path::Path::new(&app_data_folder()?).join("settings.json");

    let text = std::fs::read_to_string(settings_path).map_err(|e| e.to_string())?;

    let settings: Settings = serde_json::from_str(&text).map_err(|e| e.to_string())?;

    println!("[settings] load_settings: {:?}", settings);

    Ok(settings)
}

#[tauri::command]
fn get_lab_unlocked() -> Result<bool, String> {
    let path = std::path::Path::new(&app_data_folder()?).join("lab_unlocked");
    match std::fs::read_to_string(path) {
        Ok(value) => match value.trim() {
            "1" => Ok(true),
            "0" => Ok(false),
            _ => Err("The saved Lab unlock preference is invalid.".to_string()),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("Could not read the Lab unlock preference: {error}")),
    }
}

#[tauri::command]
fn set_lab_unlocked(unlocked: bool) -> Result<(), String> {
    let path = std::path::Path::new(&app_data_folder()?).join("lab_unlocked");
    std::fs::write(path, if unlocked { "1" } else { "0" })
        .map_err(|error| format!("Could not save the Lab unlock preference: {error}"))
}

pub(crate) fn load_settings_if_exists() -> Result<Option<Settings>, String> {
    let settings_path = std::path::Path::new(&app_data_folder()?).join("settings.json");
    match std::fs::read_to_string(settings_path) {
        Ok(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|error| format!("Saved settings are invalid: {error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Could not read saved settings: {error}")),
    }
}

#[tauri::command]
fn get_home_dir() -> Result<String, String> {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .ok_or_else(|| "Could not determine home directory".to_string())
}

fn home_username_path() -> Result<std::path::PathBuf, String> {
    Ok(std::path::PathBuf::from(app_data_folder()?).join("user.txt"))
}

#[tauri::command]
fn get_home_username() -> Result<Option<String>, String> {
    let path = home_username_path()?;
    match std::fs::read_to_string(path) {
        Ok(username) => {
            let username = username.trim().to_string();
            Ok((!username.is_empty()).then_some(username))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Could not read the local username: {error}")),
    }
}

#[tauri::command]
fn save_home_username(username: String) -> Result<String, String> {
    let username = username.trim();
    if username.is_empty()
        || username.chars().count() > 40
        || username.chars().any(char::is_control)
    {
        return Err(
            "Username must be 1–40 characters and cannot contain control characters.".to_string(),
        );
    }
    let path = home_username_path()?;
    let folder = path
        .parent()
        .ok_or_else(|| "Could not determine the local profile folder.".to_string())?;
    std::fs::create_dir_all(folder)
        .map_err(|error| format!("Could not create the local profile folder: {error}"))?;
    std::fs::write(path, username)
        .map_err(|error| format!("Could not save the local username: {error}"))?;
    Ok(username.to_string())
}

#[tauri::command]
async fn get_network_adapters() -> Result<Vec<NetworkAdapter>, String> {
    // Runs off the main thread — this spawns PowerShell to enumerate
    // adapters, which can take a second or two and would otherwise freeze
    // the UI during startup.
    tauri::async_runtime::spawn_blocking(network::discover_adapters)
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn get_network_adapters_impl() -> Result<Vec<NetworkAdapter>, String> {
    network::discover_adapters()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InternetSpeedTestResult {
    megabits_per_second: f64,
    bytes_downloaded: u64,
    elapsed_seconds: f64,
    network_label: String,
}

#[tauri::command]
async fn run_internet_speed_test(
    source_adapter: Option<String>,
    multi_network_enabled: bool,
    network_proxy: tauri::State<'_, NetworkProxyManager>,
) -> Result<InternetSpeedTestResult, String> {
    const SAMPLE_BYTES: usize = 10_000_000;
    const STREAMS: usize = 4;
    let bytes_per_stream = SAMPLE_BYTES / STREAMS;

    let (network_label, proxy_url, source_ip) = if multi_network_enabled {
        let proxy_url = network_proxy
            .proxy_url()?
            .ok_or_else(|| "Multi-Network is not enabled.".to_string())?;
        (
            "Multi-Network (parallel connections)".to_string(),
            Some(proxy_url),
            None,
        )
    } else if let Some(adapter_name) = source_adapter.filter(|name| !name.trim().is_empty()) {
        let adapters = tauri::async_runtime::spawn_blocking(network::discover_adapters)
            .await
            .map_err(|error| error.to_string())??;
        let adapter = adapters
            .iter()
            .find(|adapter| adapter.name == adapter_name)
            .ok_or_else(|| format!("Selected network adapter '{adapter_name}' is unavailable."))?;
        let source_ip = adapter
            .ip
            .parse::<std::net::IpAddr>()
            .map_err(|error| format!("Selected adapter has an invalid IP address: {error}"))?;
        (adapter.name.clone(), None, Some(source_ip))
    } else {
        ("System default route".to_string(), None, None)
    };

    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::limited(2))
        .http1_only()
        .pool_max_idle_per_host(0);
    if let Some(proxy_url) = proxy_url {
        let proxy = reqwest::Proxy::all(&proxy_url)
            .map_err(|error| format!("Could not configure Multi-Network speed test: {error}"))?;
        builder = builder.proxy(proxy);
    } else if let Some(source_ip) = source_ip {
        builder = builder.local_address(source_ip);
    }
    let client = builder
        .build()
        .map_err(|error| format!("Could not prepare the speed test: {error}"))?;

    let started = std::time::Instant::now();
    let mut requests = Vec::with_capacity(STREAMS);
    for _ in 0..STREAMS {
        let client = client.clone();
        requests.push(tauri::async_runtime::spawn(async move {
            let response = client
                .get(format!(
                    "https://speed.cloudflare.com/__down?bytes={bytes_per_stream}"
                ))
                .header(reqwest::header::ACCEPT_ENCODING, "identity")
                .send()
                .await
                .map_err(|error| format!("Could not connect to the speed-test server: {error}"))?
                .error_for_status()
                .map_err(|error| format!("Speed-test server returned an error: {error}"))?;
            let bytes = response
                .bytes()
                .await
                .map_err(|error| format!("Could not read the speed-test sample: {error}"))?;
            if bytes.len() != bytes_per_stream {
                return Err(format!(
                    "The speed-test server returned {} bytes instead of the expected {bytes_per_stream}.",
                    bytes.len()
                ));
            }
            Ok::<usize, String>(bytes.len())
        }));
    }

    let mut bytes_downloaded = 0usize;
    for request in requests {
        bytes_downloaded += request
            .await
            .map_err(|error| format!("Speed-test request task failed: {error}"))??;
    }
    let elapsed = started.elapsed().as_secs_f64();
    if elapsed <= 0.0 {
        return Err("The speed test completed too quickly to measure.".to_string());
    }

    Ok(InternetSpeedTestResult {
        megabits_per_second: (bytes_downloaded as f64 * 8.0) / elapsed / 1_000_000.0,
        bytes_downloaded: bytes_downloaded as u64,
        elapsed_seconds: elapsed,
        network_label,
    })
}

// ─────────────────────────────────────────────
// Persistent app data folder helper
// ─────────────────────────────────────────────
// Keep persistent data outside Tauri's bundle-identifier-scoped directory.
pub(crate) fn app_data_folder() -> Result<String, String> {
    let folder = dirs::data_dir()
        .ok_or_else(|| "Could not determine the application data directory.".to_string())?
        .join("Vid-dl");
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("Could not secure the application data directory: {error}"))?;
    }
    Ok(folder.to_string_lossy().into_owned())
}

#[cfg(target_os = "linux")]
pub(crate) fn app_executable_path() -> Result<std::path::PathBuf, String> {
    #[cfg(target_os = "linux")]
    if let Some(appimage) = std::env::var_os("APPIMAGE") {
        let path = std::path::PathBuf::from(appimage);
        if path.is_file() {
            return Ok(path);
        }
        return Err(format!(
            "The AppImage executable is unavailable: {}",
            path.display()
        ));
    }

    std::env::current_exe()
        .map_err(|error| format!("Could not resolve the Vid-dl executable: {error}"))
}

static CLOSE_PROMPT_OPEN: AtomicBool = AtomicBool::new(false);
static CONFIRMED_DOWNLOAD_QUIT: AtomicBool = AtomicBool::new(false);
static CANCEL_HISTORY_ON_SAVE: AtomicBool = AtomicBool::new(false);
static HISTORY_WRITE_LOCK: Mutex<()> = Mutex::new(());

fn show_tray_icon(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id("vid-dl-tray") {
        return tray
            .set_visible(true)
            .map_err(|error| format!("Could not show the system tray icon: {error}"));
    }

    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder};

    if app.get_webview_window("main").is_none() {
        return Err("The main window is unavailable.".to_string());
    }
    let show_item = MenuItemBuilder::with_id("tray_show", "Show Window")
        .build(app)
        .map_err(|error| error.to_string())?;
    let settings_item = MenuItemBuilder::with_id("tray_settings", "Settings")
        .build(app)
        .map_err(|error| error.to_string())?;
    let exit_item = MenuItemBuilder::with_id("tray_exit", "Exit")
        .build(app)
        .map_err(|error| error.to_string())?;
    let menu = MenuBuilder::new(app)
        .item(&show_item)
        .separator()
        .item(&settings_item)
        .separator()
        .item(&exit_item)
        .build()
        .map_err(|error| error.to_string())?;

    TrayIconBuilder::with_id("vid-dl-tray")
        .icon(tauri::include_image!("icons/tray.png"))
        .tooltip("vid-dl")
        .menu(&menu)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "tray_show" | "tray_settings" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                    if event.id().as_ref() == "tray_settings" {
                        let _ = window.emit("open-settings", ());
                    }
                }
                if let Some(tray) = app.tray_by_id("vid-dl-tray") {
                    if let Err(error) = tray.set_visible(false) {
                        eprintln!("Could not hide the system tray icon: {error}");
                    }
                }
            }
            "tray_exit" => {
                if io_stats::has_active_downloads() {
                    let window = app.get_webview_window("main");
                    show_download_quit_prompt(app.clone(), move || {
                        window
                            .ok_or_else(|| "The main window is unavailable.".to_string())?
                            .minimize()
                            .map_err(|error| error.to_string())
                    });
                } else {
                    CONFIRMED_DOWNLOAD_QUIT.store(true, Ordering::SeqCst);
                    app.exit(0);
                }
            }
            _ => {}
        })
        .on_tray_icon_event(move |tray, event| {
            if let tauri::tray::TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                if let Some(window) = tray.app_handle().get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
                if let Err(error) = tray.set_visible(false) {
                    eprintln!("Could not hide the system tray icon: {error}");
                }
            }
        })
        .build(app)
        .map_err(|error| format!("Could not create the system tray icon: {error}"))?;

    Ok(())
}

fn show_download_quit_prompt<F>(app: tauri::AppHandle, minimize: F)
where
    F: FnOnce() -> Result<(), String> + Send + 'static,
{
    if CLOSE_PROMPT_OPEN
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    app.dialog()
        .message(
            "A download is in progress! Do you want to close?\nGo back and pause the download, so you can resume later!",
        )
        .title("Download in Progress")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::YesNoCancelCustom(
            "No".into(),
            "Quit".into(),
            "Run on Background".into(),
        ))
        .show_with_result(move |result| {
            CLOSE_PROMPT_OPEN.store(false, Ordering::SeqCst);
            match result {
                MessageDialogResult::Custom(choice) if choice == "Quit" => {
                    let state = app.state::<ProcessMap>().inner().clone();
                    let handles = app.state::<HandleMap>().inner().clone();
                    let stop_result = stop_active_ytdlp_processes(&state, &handles)
                        .and_then(|()| io_stats::stop_active_aria2_processes())
                        .and_then(|()| mark_in_progress_history_cancelled_on_disk());
                    match stop_result {
                        Ok(()) => {
                            CONFIRMED_DOWNLOAD_QUIT.store(true, Ordering::SeqCst);
                            app.exit(0);
                        }
                        Err(error) => {
                            eprintln!(
                                "Could not stop active downloads and save their cancelled history status: {error}"
                            );
                            app.dialog()
                                .message(format!(
                                    "The app remains open because active downloads could not be stopped and their history status saved safely.\n\n{error}"
                                ))
                                .title("Could Not Close")
                                .kind(MessageDialogKind::Error)
                                .show(|_| {});
                        }
                    }
                }
                MessageDialogResult::Custom(choice) if choice == "Run on Background" => {
                    if let Err(error) = minimize() {
                        eprintln!("Could not minimize the app to background: {error}");
                    }
                }
                _ => {}
            }
        });
}

#[tauri::command]
fn claim_extension_downloads() -> Result<Vec<serde_json::Value>, String> {
    let folder = std::path::Path::new(&app_data_folder()?)
        .join("extension")
        .join("requests");
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    let mut requests = Vec::new();
    for entry in std::fs::read_dir(folder).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|extension| extension.to_str()) != Some("json") {
            continue;
        }
        let contents = std::fs::read(&path).map_err(|error| error.to_string())?;
        let request: serde_json::Value =
            serde_json::from_slice(&contents).map_err(|error| error.to_string())?;
        let id = request
            .get("extensionRequestId")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| "Extension download request has no ID.".to_string())?;
        if id.is_empty()
            || id.len() > 64
            || !id
                .chars()
                .all(|character| character.is_ascii_hexdigit() || character == '-')
        {
            return Err("Extension download request has an invalid ID.".to_string());
        }
        std::fs::remove_file(path).map_err(|error| error.to_string())?;
        requests.push(request);
    }
    Ok(requests)
}

#[tauri::command]
fn update_extension_download_status(
    extension_request_id: String,
    status: serde_json::Value,
) -> Result<(), String> {
    if extension_request_id.is_empty()
        || extension_request_id.len() > 64
        || !extension_request_id
            .chars()
            .all(|character| character.is_ascii_hexdigit() || character == '-')
    {
        return Err("Extension download ID is invalid.".to_string());
    }
    let folder = std::path::Path::new(&app_data_folder()?)
        .join("extension")
        .join("status");
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    let path = folder.join(format!("{extension_request_id}.json"));
    let temporary_path = path.with_extension("json.tmp");
    let contents = serde_json::to_vec(&status).map_err(|error| error.to_string())?;
    std::fs::write(&temporary_path, contents).map_err(|error| error.to_string())?;
    if path.exists() {
        std::fs::remove_file(&path).map_err(|error| error.to_string())?;
    }
    std::fs::rename(&temporary_path, path).map_err(|error| {
        let _ = std::fs::remove_file(temporary_path);
        error.to_string()
    })
}

// ─────────────────────────────────────────────
// DOWNLOAD HISTORY PERSISTENCE
// ─────────────────────────────────────────────

fn deserialize_filesize<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    struct FileSizeVisitor;

    impl<'de> de::Visitor<'de> for FileSizeVisitor {
        type Value = u64;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("a file size as a number or numeric string")
        }

        fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(value)
        }

        fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            if value < 0 {
                Err(E::custom("filesize must be non-negative"))
            } else {
                Ok(value as u64)
            }
        }

        fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            value
                .parse::<u64>()
                .map_err(|_| E::custom("failed to parse filesize from string"))
        }

        fn visit_string<E>(self, value: String) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            self.visit_str(&value)
        }
    }

    deserializer.deserialize_any(FileSizeVisitor)
}

#[derive(Serialize, Deserialize, Debug, Clone)]
struct HistoryItem {
    #[serde(default)]
    url: String,
    #[serde(default)]
    download_id: String,
    #[serde(default)]
    file_path: String,
    #[serde(default)]
    file_name: String,
    #[serde(default)]
    format_id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    platform: String,
    #[serde(default)]
    format: String,
    #[serde(default)]
    quality: String,
    #[serde(default, deserialize_with = "deserialize_filesize")]
    filesize: u64,
    timestamp: i64, // epoch ms — kept exactly as the frontend already stores it
    #[serde(default, skip_serializing_if = "Option::is_none")]
    started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resume_data: Option<serde_json::Value>,
}

#[tauri::command]
fn save_history(mut items: Vec<HistoryItem>) -> Result<(), String> {
    let _guard = HISTORY_WRITE_LOCK
        .lock()
        .map_err(|error| format!("Could not lock saved history: {error}"))?;
    if CANCEL_HISTORY_ON_SAVE.load(Ordering::SeqCst) {
        mark_in_progress_history_cancelled(&mut items);
    }
    write_history_file(items)
}

fn write_history_file(items: Vec<HistoryItem>) -> Result<(), String> {
    let folder = app_data_folder()?;
    let path = format!("{}/history.json", folder);
    let temp_path = format!("{}/history.json.tmp", folder);

    let json = serde_json::to_string_pretty(&items).map_err(|e| e.to_string())?;

    std::fs::write(&temp_path, json)
        .map_err(|e| format!("Could not write temporary history: {e}"))?;
    if let Err(error) = std::fs::rename(&temp_path, &path) {
        let _ = std::fs::remove_file(&temp_path);
        return Err(format!("Could not replace saved history: {error}"));
    }

    Ok(())
}

fn mark_in_progress_history_cancelled(items: &mut [HistoryItem]) -> bool {
    let mut changed = false;
    for item in items {
        if item.status.as_deref() == Some("downloading") {
            item.status = Some("cancelled".to_string());
            changed = true;
        }
    }
    changed
}

fn mark_in_progress_history_cancelled_on_disk() -> Result<(), String> {
    CANCEL_HISTORY_ON_SAVE.store(true, Ordering::SeqCst);
    let _guard = match HISTORY_WRITE_LOCK.lock() {
        Ok(guard) => guard,
        Err(error) => {
            CANCEL_HISTORY_ON_SAVE.store(false, Ordering::SeqCst);
            return Err(format!("Could not lock saved history: {error}"));
        }
    };
    let result = (|| {
        let mut history = load_history()?;
        if mark_in_progress_history_cancelled(&mut history) {
            write_history_file(history)?;
        }
        Ok(())
    })();
    if result.is_err() {
        CANCEL_HISTORY_ON_SAVE.store(false, Ordering::SeqCst);
    }
    result
}

fn escape_invalid_json_backslashes(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut repaired = Vec::with_capacity(bytes.len());
    let mut in_string = false;
    let mut index = 0;

    while index < bytes.len() {
        let byte = bytes[index];
        if !in_string {
            if byte == b'"' {
                in_string = true;
            }
            repaired.push(byte);
            index += 1;
            continue;
        }

        match byte {
            b'"' => {
                in_string = false;
                repaired.push(byte);
                index += 1;
            }
            b'\\' => {
                let next = bytes.get(index + 1).copied();
                let valid_escape = matches!(
                    next,
                    Some(b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't')
                ) || (next == Some(b'u')
                    && bytes
                        .get(index + 2..index + 6)
                        .is_some_and(|digits| digits.iter().all(u8::is_ascii_hexdigit)));

                if valid_escape {
                    let escape_length = if next == Some(b'u') { 6 } else { 2 };
                    repaired.extend_from_slice(&bytes[index..index + escape_length]);
                    index += escape_length;
                } else {
                    repaired.extend_from_slice(b"\\\\");
                    index += 1;
                }
            }
            _ => {
                repaired.push(byte);
                index += 1;
            }
        }
    }

    String::from_utf8(repaired).expect("repairing JSON escapes preserves UTF-8")
}

#[tauri::command]
fn load_history() -> Result<Vec<HistoryItem>, String> {
    let folder = app_data_folder()?;
    let path = format!("{}/history.json", folder);

    // No history file yet (first run, or pre-migration) — return empty, not
    // an error, so the frontend doesn't need special-case handling.
    if !std::path::Path::new(&path).exists() {
        return Ok(Vec::new());
    }

    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;

    // Try the normal strict deserialization first (fast path).
    if let Ok(items) = serde_json::from_str::<Vec<HistoryItem>>(&text) {
        return Ok(items);
    }

    // Fallback: lenient migration for older history formats. Parse as raw
    // JSON values and coerce fields into the new shape so older installs
    // aren't wiped when the schema changes.
    let mut repaired_invalid_escapes = false;
    let raw: serde_json::Value = match serde_json::from_str(&text) {
        Ok(raw) => raw,
        Err(original_error) => {
            let repaired = escape_invalid_json_backslashes(&text);
            let raw = serde_json::from_str(&repaired).map_err(|repair_error| {
                format!(
                    "Could not parse history JSON ({original_error}); after repairing unescaped path separators: {repair_error}"
                )
            })?;
            repaired_invalid_escapes = true;
            raw
        }
    };
    let arr = match raw.as_array() {
        Some(a) => a.clone(),
        None => return Ok(Vec::new()),
    };

    let mut out: Vec<HistoryItem> = Vec::new();

    for v in arr {
        let title = v
            .get("title")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let platform = v
            .get("platform")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let format = v
            .get("format")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let quality = v
            .get("quality")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();

        // Filesize: accept numeric or legacy formatted strings (e.g. "3.69MiB").
        let filesize_val = match v.get("filesize") {
            Some(f) if f.is_number() => f.as_u64().unwrap_or(0),
            Some(f) if f.is_string() => {
                let s = f.as_str().unwrap_or("");
                // Try parse plain integer first
                if let Ok(n) = s.parse::<u64>() {
                    n
                } else {
                    // Try legacy binary strings like "3.69MiB" via parse_size_to_bytes
                    parse_size_to_bytes(s)
                }
            }
            _ => 0,
        };

        let timestamp = match v.get("timestamp") {
            Some(t) if t.is_number() => t.as_i64().unwrap_or(0),
            _ => 0,
        };

        out.push(HistoryItem {
            url: v
                .get("url")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
            download_id: v
                .get("download_id")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
            file_path: v
                .get("file_path")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
            file_name: v
                .get("file_name")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
            format_id: v
                .get("format_id")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
            title,
            platform,
            format,
            quality,
            filesize: filesize_val,
            timestamp,
            started_at: v.get("started_at").and_then(|value| value.as_i64()),
            status: v
                .get("status")
                .and_then(|value| value.as_str())
                .map(str::to_string),
            resume_data: v.get("resume_data").cloned(),
        });
    }

    if repaired_invalid_escapes {
        if let Err(error) = save_history(out.clone()) {
            eprintln!("Loaded history after repairing unescaped path separators, but could not save the repaired file: {error}");
        }
    }

    Ok(out)
}

// ─────────────────────────────────────────────
// DEVICE ID PERSISTENCE
// ─────────────────────────────────────────────
// Previously stored in localStorage, which is wiped along with the rest of
// the webview profile on uninstall — moved here so the same device keeps
// the same id (and therefore the same Firebase user doc) across reinstalls
// and app updates.

#[tauri::command]
fn get_or_create_device_id() -> Result<String, String> {
    let folder = app_data_folder()?;
    let path = format!("{}/device_id.txt", folder);

    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }

    // No id yet — generate one in the same format the old localStorage
    // version used ("device_<timestamp>_<random>") so existing Firebase
    // users docs created by either path look identical.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);

    let random_suffix: String = {
        use std::time::{SystemTime, UNIX_EPOCH};
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        // Simple base36-ish suffix, good enough for a non-cryptographic id.
        format!("{:x}", nanos % 0xFFFFFFFF)
    };

    let device_id = format!("device_{}_{}", now, random_suffix);

    std::fs::write(&path, &device_id).map_err(|e| e.to_string())?;

    Ok(device_id)
}

// One-time migration path: a pre-existing localStorage device id (from a
// version before this persistence fix) gets adopted into the persistent
// store instead of generating a brand new id — preserves the link to the
// user's existing Firebase "users/<id>" document. If a persistent id
// already exists, that one wins (it's already the source of truth).
#[tauri::command]
fn adopt_device_id(device_id: String) -> Result<String, String> {
    let folder = app_data_folder()?;
    let path = format!("{}/device_id.txt", folder);

    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }

    let trimmed = device_id.trim().to_string();
    if trimmed.is_empty() {
        return get_or_create_device_id();
    }

    std::fs::write(&path, &trimmed).map_err(|e| e.to_string())?;

    Ok(trimmed)
}

#[tauri::command]
fn is_user_registered() -> Result<bool, String> {
    let folder = app_data_folder()?;
    let path = format!("{}/registered.flag", folder);
    Ok(std::path::Path::new(&path).exists())
}

#[tauri::command]
fn set_user_registered() -> Result<(), String> {
    let folder = app_data_folder()?;
    let path = format!("{}/registered.flag", folder);
    std::fs::write(path, "true").map_err(|e| e.to_string())?;
    Ok(())
}

// ─────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────

fn main() {
    if scheduler::handle_direct_job_argument() {
        return;
    }

    if std::env::args().any(|argument| {
        argument.starts_with("chrome-extension://") || argument.starts_with("moz-extension://")
    }) {
        if let Err(error) = ext::run_native_messaging_host() {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }

    let state: ProcessMap = Arc::new(Mutex::new(HashMap::new()));
    let handles: HandleMap = Arc::new(Mutex::new(HashMap::new()));
    let fetch_processes: FetchProcessMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_scheduled_jobs =
        scheduler::PendingScheduledJobs(Arc::new(Mutex::new(scheduler::initial_managed_job_ids())));
    let pending_protocol_urls =
        protocol::PendingProtocolUrls::from_arguments(std::env::args().skip(1));

    tauri::Builder::default()
        .manage(NetworkProxyManager::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                match load_settings() {
                    Ok(settings) if settings.minimize_to_tray => {
                        match show_tray_icon(window.app_handle()) {
                            Ok(()) => {
                                if let Err(error) = window.hide() {
                                    eprintln!(
                                        "Could not hide the window to the system tray: {error}"
                                    );
                                } else {
                                    api.prevent_close();
                                    return;
                                }
                            }
                            Err(error) => {
                                eprintln!("Could not close to the system tray: {error}");
                            }
                        }
                    }
                    Err(error) => {
                        eprintln!("Could not load close behavior settings: {error}");
                    }
                    _ => {}
                }

                if io_stats::has_active_downloads() {
                    api.prevent_close();
                    let window = window.clone();
                    show_download_quit_prompt(window.app_handle().clone(), move || {
                        window.minimize().map_err(|error| error.to_string())
                    });
                }
            }
        })
        .setup(|app| {
            #[cfg(target_os = "linux")]
            {
                let ytdlp_resource = app
                    .path()
                    .resolve("bin/yt-dlp", tauri::path::BaseDirectory::Resource)?;
                args::set_linux_ytdlp_resource(ytdlp_resource).map_err(|_| {
                    std::io::Error::new(
                        std::io::ErrorKind::AlreadyExists,
                        "The Linux yt-dlp resource path was already initialized.",
                    )
                })?;
            }

            let window = app.get_webview_window("main").ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "The configured main window could not be found.",
                )
            })?;

            if let Ok(settings) = load_settings() {
                if settings.multi_network_enabled {
                    let network_proxy = app.state::<NetworkProxyManager>();
                    if let Err(error) = network_proxy.configure(
                        true,
                        settings.multi_network_adapters.clone(),
                        settings.proxy_enabled,
                    ) {
                        eprintln!("[network] Could not restore Multi-Network settings: {error}");
                        network_proxy
                            .mark_unavailable(settings.multi_network_adapters.clone(), error);
                    }
                }
                let native = settings.controls == "native";
                window.set_decorations(native)?;
                // Initial caption/theme from the saved theme choice; "system"
                // asks the OS and falls back to dark.
                let is_dark = match settings.theme.as_str() {
                    "light" => false,
                    "dark" => true,
                    _ => !window
                        .theme()
                        .is_ok_and(|theme| matches!(theme, tauri::Theme::Light)),
                };
                apply_titlebar_theme(&window, is_dark);
            }

            // Apply the saved control mode before the first visible frame so
            // the platform title bar never flashes before custom controls.
            window.show()?;

            Ok(())
        })
        .manage(state)
        .manage(handles)
        .manage(fetch_processes)
        .manage(pending_scheduled_jobs)
        .manage(pending_protocol_urls)
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let scheduled_launch = argv.iter().any(|argument| argument == "--scheduled-job");
            scheduler::accept_single_instance_arguments(app, argv.clone());
            protocol::accept_single_instance_arguments(app, argv);
            if !scheduled_launch {
                if let Some(win) = app.get_webview_window("main") {
                    if let Err(error) = win.show() {
                        eprintln!("Could not restore the application window: {error}");
                    }
                    if let Err(error) = win.unminimize() {
                        eprintln!("Could not restore the application window: {error}");
                    }
                    if let Err(error) = win.set_focus() {
                        eprintln!("Could not focus the application window: {error}");
                    }
                }
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            ext::register_native_host,
            ext::is_native_host_connected,
            claim_extension_downloads,
            update_extension_download_status,
            run_ytdlp_args,
            http::probe_aria2_url,
            http::probe_aria2_magnet,
            http::run_aria2_download,
            http::get_active_aria2_downloads,
            http::pause_aria2_download,
            http::cancel_aria2_download,
            processor::probe_media,
            processor::run_video_processor,
            check_download_status,
            get_download_log,
            pause_download,
            resume_download,
            cancel_download,
            get_video_formats,
            playlist::fetch_youtube_playlist,
            cancel_video_fetch,
            set_native_window,
            set_titlebar_theme,
            set_titlebar_skin,
            set_snap_hit_rect,
            check_dependencies,
            start_dependency_scan,
            get_dependency_scan_status,
            validate_ffmpeg_pair,
            install_dependency,
            run_winget_upgrade,
            start_external_update,
            set_startup_on_start,
            get_ytdlp_version,
            get_latest_ytdlp_version,
            update_ytdlp,
            save_settings,
            load_settings,
            get_lab_unlocked,
            set_lab_unlocked,
            save_history,
            load_history,
            get_or_create_device_id,
            adopt_device_id,
            is_user_registered,
            set_user_registered,
            statistics::record_completed_download,
            statistics::migrate_download_history,
            statistics::get_download_statistics,
            statistics::get_registration_timestamp,
            statistics::record_registration_timestamp,
            get_home_dir,
            get_home_username,
            save_home_username,
            get_default_download_dir,
            get_network_adapters,
            run_internet_speed_test,
            list_impersonate_targets,
            path_exists,
            open_file,
            open_third_party_licenses,
            save_video_metadata_text,
            move_to_trash,
            rename_file,
            get_file_metadata,
            match_history_files_in_folder,
            find_history_file,
            open_url,
            read_text_file,
            native_notify,
            path_is_directory,
            reveal_in_folder,
            preview_history_download,
            detect_browser_profiles,
            get_disk_io,
            io_stats::set_aria2_active,
            scheduler::save_scheduled_download,
            scheduler::list_scheduled_downloads,
            scheduler::claim_pending_scheduled_downloads,
            scheduler::set_scheduled_download_result,
            scheduler::set_scheduled_download_process,
            scheduler::recover_interrupted_scheduled_downloads,
            scheduler::set_scheduled_download_enabled,
            scheduler::delete_scheduled_download,
            scheduler::cancel_scheduled_download,
            protocol::take_pending_protocol_urls,
        ])
        .build(tauri::generate_context!())
        .expect("error while building application")
        .run(|_app_handle, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                if CONFIRMED_DOWNLOAD_QUIT.load(Ordering::SeqCst) {
                    return;
                }
                if io_stats::has_active_engines() {
                    api.prevent_exit();
                    return;
                }
                // Prevent app from exiting when all windows are closed (minimize to tray)
                if let Ok(settings) = load_settings() {
                    if settings.minimize_to_tray {
                        api.prevent_exit();
                    }
                }
            }
        });
}
