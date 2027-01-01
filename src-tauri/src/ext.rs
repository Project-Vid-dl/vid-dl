use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, Read, Write};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::process::Stdio;
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;

const MAX_MESSAGE_SIZE: usize = 1024 * 1024;
const CHROME_EDGE_EXTENSION_ID: &str = "jhihcjkgdjflekfpdoddcakidgnakjib";
const FIREFOX_EXTENSION_ID: &str = "viddl-companion@vid-dl.app";

fn suppress_console_window(_command: &mut Command) {
    #[cfg(target_os = "windows")]
    _command.creation_flags(0x08000000);
}

fn native_host_heartbeat_path() -> Result<PathBuf, String> {
    Ok(PathBuf::from(crate::app_data_folder()?)
        .join("extension")
        .join("native-host-connected"))
}

#[tauri::command]
pub fn is_native_host_connected() -> Result<bool, String> {
    let path = native_host_heartbeat_path()?;
    let Ok(metadata) = std::fs::metadata(path) else {
        return Ok(false);
    };
    let modified = metadata.modified().map_err(|error| error.to_string())?;
    Ok(modified
        .elapsed()
        .map(|age| age <= Duration::from_secs(5))
        .unwrap_or(false))
}

pub fn run_native_messaging_host() -> Result<(), String> {
    let heartbeat_path = native_host_heartbeat_path()?;
    if let Some(parent) = heartbeat_path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(&heartbeat_path, b"connected").map_err(|error| error.to_string())?;
    let heartbeat_thread_path = heartbeat_path.clone();
    let (heartbeat_stop, heartbeat_receiver) = mpsc::channel();
    thread::spawn(move || loop {
        match heartbeat_receiver.recv_timeout(Duration::from_secs(1)) {
            Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Err(error) = std::fs::remove_file(&heartbeat_thread_path) {
                    if error.kind() != io::ErrorKind::NotFound {
                        eprintln!("Unable to clear Native Messaging connection state: {error}");
                    }
                }
                break;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Err(error) = std::fs::write(&heartbeat_thread_path, b"connected") {
                    eprintln!("Unable to refresh Native Messaging connection state: {error}");
                }
            }
        }
    });

    let stdin = io::stdin();
    let stdout = Arc::new(Mutex::new(io::stdout()));
    let downloads = Arc::new(Mutex::new(HashMap::new()));
    let mut input = stdin.lock();

    loop {
        let mut header = [0u8; 4];
        match input.read_exact(&mut header) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
                let _ = heartbeat_stop.send(());
                wait_for_downloads(&downloads);
                return Ok(());
            }
            Err(error) => return Err(format!("Unable to read native message: {error}")),
        }

        fn wait_for_downloads(downloads: &Arc<Mutex<HashMap<String, Value>>>) {
            loop {
                let has_active = downloads
                    .lock()
                    .map(|downloads| {
                        downloads.values().any(|download| {
                            !matches!(
                                download.get("status").and_then(Value::as_str),
                                Some("completed" | "error")
                            )
                        })
                    })
                    .unwrap_or(false);
                if !has_active {
                    return;
                }
                thread::sleep(Duration::from_millis(250));
            }
        }
        let length = u32::from_le_bytes(header) as usize;
        if length == 0 || length > MAX_MESSAGE_SIZE {
            return Err("Native message size is invalid".to_string());
        }
        let mut bytes = vec![0; length];
        input
            .read_exact(&mut bytes)
            .map_err(|error| format!("Unable to read native message: {error}"))?;

        let response = match serde_json::from_slice::<Value>(&bytes) {
            Ok(request)
                if request.get("method").and_then(Value::as_str) == Some("download.start") =>
            {
                let (response, start_worker) =
                    start_native_download(request, Arc::clone(&stdout), Arc::clone(&downloads));
                write_message(
                    &mut *stdout.lock().map_err(|error| error.to_string())?,
                    &response,
                )?;
                if let Some(start_worker) = start_worker {
                    let _ = start_worker.send(());
                }
                continue;
            }
            Ok(request) => dispatch_native_request(request, &downloads),
            Err(error) => json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32700, "message": format!("Invalid JSON: {error}") }
            }),
        };
        let mut output = stdout.lock().map_err(|error| error.to_string())?;
        write_message(&mut *output, &response)?;
    }
}

fn write_message(output: &mut impl Write, message: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec(message).map_err(|error| error.to_string())?;
    if bytes.len() > MAX_MESSAGE_SIZE {
        return Err("Native response exceeds the maximum message size".to_string());
    }
    output
        .write_all(&(bytes.len() as u32).to_le_bytes())
        .and_then(|_| output.write_all(&bytes))
        .and_then(|_| output.flush())
        .map_err(|error| format!("Unable to write native response: {error}"))
}

fn rpc_error(id: Value, code: i32, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message.into() }
    })
}

fn dispatch_native_request(
    request: Value,
    downloads: &Arc<Mutex<HashMap<String, Value>>>,
) -> Value {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    if request.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return rpc_error(id, -32600, "Expected a JSON-RPC 2.0 request");
    }
    let method = match request.get("method").and_then(Value::as_str) {
        Some(method) => method,
        None => return rpc_error(id, -32600, "Request method is required"),
    };
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));

    let result = match method {
        "app.getStatus" => Ok(json!({
            "name": "Vid-dl",
            "appName": "Vid-dl",
            "version": env!("CARGO_PKG_VERSION"),
            "appVersion": env!("CARGO_PKG_VERSION"),
            "connected": true,
            "approved": true
        })),
        "app.getPreferences" => load_extension_preferences(),
        "app.open" => {
            let exe = match std::env::current_exe() {
                Ok(exe) => exe,
                Err(error) => return rpc_error(id, -32603, error.to_string()),
            };
            match Command::new(exe)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            {
                Ok(_) => Ok(json!({ "opened": true })),
                Err(error) => Err(error.to_string()),
            }
        }
        "video.fetchFormats" => {
            let url = match params.get("url").and_then(Value::as_str) {
                Some(url) if valid_http_url(url) => url,
                _ => return rpc_error(id, -32602, "A valid HTTP or HTTPS URL is required"),
            };
            fetch_formats(url, &params)
        }
        "download.getStatus" => {
            let download_id = params
                .get("downloadId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            match downloads.lock() {
                Ok(downloads) => downloads
                    .get(download_id)
                    .cloned()
                    .ok_or_else(|| "Download ID was not found.".to_string()),
                Err(error) => Err(error.to_string()),
            }
        }
        _ => return rpc_error(id, -32601, "Method not found"),
    };

    match result {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err(message) => rpc_error(id, -32000, message),
    }
}

fn start_native_download(
    request: Value,
    output: Arc<Mutex<io::Stdout>>,
    downloads: Arc<Mutex<HashMap<String, Value>>>,
) -> (Value, Option<mpsc::Sender<()>>) {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    if request.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return (
            rpc_error(id, -32600, "Expected a JSON-RPC 2.0 request"),
            None,
        );
    }
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
    let url = params
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let quality_id = params
        .get("qualityId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let format = match request_format(&params) {
        Ok(format) => format,
        Err(error) => return (rpc_error(id, -32602, error), None),
    };
    if let Err(error) = validate_quality_preset(&params) {
        return (rpc_error(id, -32602, error), None);
    }
    let include_audio = match params.get("includeAudio") {
        Some(Value::Bool(include_audio)) => *include_audio,
        Some(_) => {
            return (
                rpc_error(id, -32602, "includeAudio must be a boolean"),
                None,
            )
        }
        None => false,
    };
    let quality_has_audio = match params.get("qualityHasAudio") {
        Some(Value::Bool(has_audio)) => *has_audio,
        Some(_) => {
            return (
                rpc_error(id, -32602, "qualityHasAudio must be a boolean"),
                None,
            )
        }
        None => false,
    };
    if !valid_http_url(url) || !valid_quality_id(quality_id) {
        return (
            rpc_error(id, -32602, "A valid URL and qualityId are required"),
            None,
        );
    }
    let format_selector =
        match build_quality_selector(quality_id, format, include_audio, quality_has_audio) {
            Ok(selector) => selector,
            Err(error) => return (rpc_error(id, -32602, error), None),
        };

    let mut settings = match request_settings(&params) {
        Ok(settings) => settings,
        Err(error) => return (rpc_error(id, -32602, error), None),
    };
    if let Err(error) = apply_extension_network_settings(&mut settings) {
        return (rpc_error(id, -32602, error), None);
    }
    let mut command = Command::new("");
    let output_dir = match apply_download_settings(&mut command, &settings) {
        Ok(output_dir) => output_dir,
        Err(error) => return (rpc_error(id, -32602, error), None),
    };
    command.arg("-f").arg(&format_selector).arg(url);
    let command_args = command
        .get_args()
        .map(|argument| argument.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    let output_template = settings
        .get("outputTemplate")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let duplicate_mode = settings
        .get("duplicateHandling")
        .and_then(Value::as_str)
        .filter(|mode| ["rename", "replace", "abort"].contains(mode))
        .unwrap_or("rename");
    let extension_request_id = uuid::Uuid::new_v4().to_string();
    let request_file = match extension_request_path(&extension_request_id) {
        Ok(path) => path,
        Err(error) => return (rpc_error(id, -32603, error), None),
    };
    let request = json!({
        "extensionRequestId": extension_request_id,
        "url": url,
        "format": format_selector,
        "commandArgs": command_args,
        "outputDirectory": output_dir,
        "outputTemplate": output_template,
        "duplicateMode": duplicate_mode,
        "title": params.get("title").and_then(Value::as_str).unwrap_or(url),
        "formatLabel": params.get("formatLabel").and_then(Value::as_str).unwrap_or(""),
        "qualityLabel": params.get("qualityLabel").and_then(Value::as_str).unwrap_or(""),
        "filesize": params.get("filesize").and_then(Value::as_u64).unwrap_or(0)
    });
    if let Err(error) = write_extension_request(&request_file, &request) {
        return (rpc_error(id, -32603, error), None);
    }
    let executable = match std::env::current_exe() {
        Ok(executable) => executable,
        Err(error) => {
            let _ = std::fs::remove_file(&request_file);
            return (rpc_error(id, -32603, error.to_string()), None);
        }
    };
    if let Err(error) = Command::new(executable)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        let _ = std::fs::remove_file(&request_file);
        return (
            rpc_error(id, -32603, format!("Unable to open Vid-dl: {error}")),
            None,
        );
    }
    let initial_status = json!({
        "downloadId": extension_request_id,
        "status": "queued",
        "percent": 0,
        "downloadedLocation": output_dir
    });
    if let Ok(mut state) = downloads.lock() {
        state.insert(extension_request_id.clone(), initial_status.clone());
    } else {
        let _ = std::fs::remove_file(&request_file);
        return (
            rpc_error(id, -32603, "Download status storage is unavailable"),
            None,
        );
    }

    let (start_worker, wait_to_start) = mpsc::channel();
    let worker_download_id = extension_request_id.clone();
    let worker_output_dir = output_dir.clone();
    thread::spawn(move || {
        if wait_to_start.recv().is_ok() {
            watch_app_download(&worker_download_id, &worker_output_dir, &output, &downloads);
        }
    });

    (
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "queued": true,
                "downloadId": extension_request_id,
                "downloadedLocation": output_dir
            }
        }),
        Some(start_worker),
    )
}

fn extension_data_dir() -> Result<PathBuf, String> {
    Ok(PathBuf::from(crate::app_data_folder()?).join("extension"))
}

fn extension_request_path(id: &str) -> Result<PathBuf, String> {
    if !valid_download_id(id) {
        return Err("Invalid extension download ID.".to_string());
    }
    let folder = extension_data_dir()?.join("requests");
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    Ok(folder.join(format!("{id}.json")))
}

fn extension_status_path(id: &str) -> Result<PathBuf, String> {
    if !valid_download_id(id) {
        return Err("Invalid extension download ID.".to_string());
    }
    let folder = extension_data_dir()?.join("status");
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    Ok(folder.join(format!("{id}.json")))
}

fn valid_download_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|character| character.is_ascii_hexdigit() || character == '-')
}

fn write_extension_request(path: &Path, request: &Value) -> Result<(), String> {
    let temporary_path = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec(request).map_err(|error| error.to_string())?;
    std::fs::write(&temporary_path, bytes).map_err(|error| error.to_string())?;
    std::fs::rename(&temporary_path, path).map_err(|error| {
        let _ = std::fs::remove_file(&temporary_path);
        error.to_string()
    })
}

fn watch_app_download(
    download_id: &str,
    output_dir: &str,
    output: &Arc<Mutex<io::Stdout>>,
    downloads: &Arc<Mutex<HashMap<String, Value>>>,
) {
    let status_path = match extension_status_path(download_id) {
        Ok(path) => path,
        Err(error) => {
            finish_download_error(download_id, error, output, downloads);
            return;
        }
    };
    let started_at = std::time::Instant::now();
    let mut last_status = Value::Null;
    loop {
        if let Ok(contents) = std::fs::read(&status_path) {
            match serde_json::from_slice::<Value>(&contents) {
                Ok(app_status) => {
                    let status_name = app_status
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("queued");
                    let percent = app_status
                        .get("percent")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0);
                    let downloaded_bytes = app_status
                        .get("downloadedBytes")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let total_bytes = app_status
                        .get("totalBytes")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let location = app_status
                        .get("downloadedLocation")
                        .and_then(Value::as_str)
                        .unwrap_or(output_dir);
                    let params = json!({
                        "downloadId": download_id,
                        "status": status_name,
                        "percent": percent,
                        "downloadedBytes": downloaded_bytes,
                        "totalBytes": total_bytes,
                        "downloadedLocation": location,
                        "error": app_status.get("error").and_then(Value::as_str)
                    });
                    if params != last_status {
                        update_download_status(download_id, params.clone(), downloads);
                        match status_name {
                            "completed" => {
                                send_notification(output, "download.completed", params);
                                let _ = std::fs::remove_file(&status_path);
                                return;
                            }
                            "error" => {
                                send_notification(output, "download.error", params);
                                let _ = std::fs::remove_file(&status_path);
                                return;
                            }
                            _ => send_notification(output, "download.progress", params.clone()),
                        }
                        last_status = params;
                    }
                }
                Err(error) => eprintln!("Unable to parse Vid-dl download status: {error}"),
            }
        } else if started_at.elapsed() > Duration::from_secs(120) && last_status.is_null() {
            if let Ok(request_path) = extension_request_path(download_id) {
                let _ = std::fs::remove_file(request_path);
            }
            finish_download_error(
                download_id,
                "Vid-dl did not accept the download request.".to_string(),
                output,
                downloads,
            );
            return;
        }
        thread::sleep(Duration::from_millis(400));
    }
}

fn apply_download_settings(command: &mut Command, settings: &Value) -> Result<String, String> {
    let output_dir = match settings.get("outputDirectory") {
        Some(Value::String(path)) if !path.is_empty() => path.clone(),
        Some(Value::String(_)) | None => crate::args::default_download_dir(),
        Some(_) => return Err("outputDirectory must be a path string.".to_string()),
    };
    validate_setting_text(&output_dir, 32768, "outputDirectory")?;
    command.arg("-P").arg(&output_dir);

    if let Some(template) = settings.get("outputTemplate") {
        let template = template
            .as_str()
            .ok_or_else(|| "outputTemplate must be a string.".to_string())?;
        validate_setting_text(template, 1024, "outputTemplate")?;
        if !template.is_empty() {
            command.arg("-o").arg(template);
        }
        append_source_address(command, settings)?;
    }
    for (setting, argument) in [
        ("embedMetadata", "--embed-metadata"),
        ("writeSubtitles", "--write-subs"),
        ("writeAutoSubtitles", "--write-auto-subs"),
        ("noPlaylist", "--no-playlist"),
        ("playlistReverse", "--playlist-reverse"),
        ("restrictFilenames", "--restrict-filenames"),
        ("forceIpv4", "--force-ipv4"),
        ("embedSubtitles", "--embed-subs"),
        ("writeThumbnail", "--write-thumbnail"),
        ("writeDescription", "--write-description"),
        ("writeInfoJson", "--write-info-json"),
        ("netrc", "--netrc"),
    ] {
        if settings
            .get(setting)
            .map(|value| {
                value
                    .as_bool()
                    .ok_or_else(|| format!("{setting} must be a boolean."))
            })
            .transpose()?
            .unwrap_or(false)
        {
            command.arg(argument);
        }
    }
    if let Some(languages) = settings.get("subtitleLanguages") {
        let languages = languages
            .as_array()
            .ok_or_else(|| "subtitleLanguages must be an array.".to_string())?;
        let codes = languages
            .iter()
            .map(|language| {
                language
                    .as_str()
                    .ok_or_else(|| "subtitleLanguages entries must be strings.".to_string())
            })
            .collect::<Result<Vec<_>, _>>()?;
        if codes.iter().any(|code| {
            code.is_empty()
                || code.len() > 32
                || !code
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || "-_,".contains(character))
        }) {
            return Err("subtitleLanguages contains an invalid language code.".to_string());
        }
        if !codes.is_empty() {
            command.arg("--sub-langs").arg(codes.join(","));
        }
    }
    if let Some(format) = settings.get("subtitleFormat") {
        let format = format
            .as_str()
            .ok_or_else(|| "subtitleFormat must be a string.".to_string())?;
        if !["best", "srt", "vtt", "ass"].contains(&format) {
            return Err("subtitleFormat must be best, srt, vtt, or ass.".to_string());
        }
        command.arg("--sub-format").arg(format);
    }
    if let Some(timeout) = settings.get("socketTimeout") {
        let timeout = timeout
            .as_u64()
            .ok_or_else(|| "socketTimeout must be an integer.".to_string())?;
        if !(1..=600).contains(&timeout) {
            return Err("socketTimeout must be between 1 and 600 seconds.".to_string());
        }
        command.arg("--socket-timeout").arg(timeout.to_string());
    }
    if let Some(rate) = settings.get("rateLimit") {
        let rate = rate
            .as_str()
            .ok_or_else(|| "rateLimit must be a string.".to_string())?;
        if !rate.is_empty()
            && (rate.len() > 16
                || !rate
                    .chars()
                    .all(|character| character.is_ascii_digit() || "KkMmGg".contains(character)))
        {
            return Err(
                "rateLimit must be a number with an optional K, M, or G suffix.".to_string(),
            );
        }
        if !rate.is_empty() {
            command.arg("--limit-rate").arg(rate);
        }
    }
    if let Some(proxy) = settings.get("proxy") {
        let proxy = proxy
            .as_str()
            .ok_or_else(|| "proxy must be a string.".to_string())?;
        validate_setting_text(proxy, 2048, "proxy")?;
        if !proxy.is_empty() {
            if !proxy.contains("://") {
                return Err("proxy must include a URL scheme.".to_string());
            }
            command.arg("--proxy").arg(proxy);
        }
    }
    if let Some(impersonate) = settings.get("impersonate") {
        let impersonate = impersonate
            .as_str()
            .ok_or_else(|| "impersonate must be a string.".to_string())?;
        if !impersonate.is_empty()
            && (impersonate.len() > 128
                || !impersonate.chars().all(|character| {
                    character.is_ascii_alphanumeric() || "-_./".contains(character)
                }))
        {
            return Err("impersonate is invalid.".to_string());
        }
        if !impersonate.is_empty() {
            command.arg("--impersonate").arg(impersonate);
        }
    }
    if let Some(action) = settings.get("sponsorBlockAction") {
        let action = action
            .as_str()
            .ok_or_else(|| "sponsorBlockAction must be a string.".to_string())?;
        if !["mark", "remove"].contains(&action) {
            return Err("sponsorBlockAction must be 'mark' or 'remove'.".to_string());
        }
        let argument = if action == "mark" {
            "--sponsorblock-mark"
        } else {
            "--sponsorblock-remove"
        };
        if let Some(categories) = settings.get("sponsorBlockCategories") {
            let categories = categories
                .as_array()
                .ok_or_else(|| "sponsorBlockCategories must be an array.".to_string())?;
            let categories = categories
                .iter()
                .map(|category| {
                    category
                        .as_str()
                        .ok_or_else(|| "SponsorBlock categories must be strings.".to_string())
                })
                .collect::<Result<Vec<_>, _>>()?;
            if categories.iter().any(|category| {
                ![
                    "sponsor",
                    "selfpromo",
                    "interaction",
                    "intro",
                    "outro",
                    "preview",
                    "music_offtopic",
                    "filler",
                    "chapter",
                ]
                .contains(category)
            }) {
                return Err("SponsorBlock contains an unsupported category.".to_string());
            }
            if !categories.is_empty() {
                command.arg(argument).arg(categories.join(","));
            }
        }
    }
    if let Some(cookie_header) = settings.get("cookieHeader") {
        let cookie_header = cookie_header
            .as_str()
            .ok_or_else(|| "cookieHeader must be a string.".to_string())?;
        if cookie_header.len() > 65536
            || cookie_header
                .chars()
                .any(|character| character.is_control())
        {
            return Err("cookieHeader is invalid or too large.".to_string());
        }
        if !cookie_header.is_empty() {
            command
                .arg("--add-headers")
                .arg(format!("Cookie: {cookie_header}"));
        }
    }
    if let Some(arguments) = settings.get("advancedArgs") {
        let arguments = arguments
            .as_array()
            .ok_or_else(|| "advancedArgs must be an array.".to_string())?;
        for argument in arguments {
            let argument = argument
                .as_str()
                .ok_or_else(|| "advancedArgs entries must be strings.".to_string())?;
            append_safe_advanced_argument(command, argument)?;
        }
    }
    Ok(output_dir.to_string())
}

fn apply_fetch_settings(command: &mut Command, settings: &Value) -> Result<(), String> {
    append_source_address(command, settings)?;
    for (setting, argument) in [
        ("noPlaylist", "--no-playlist"),
        ("forceIpv4", "--force-ipv4"),
        ("netrc", "--netrc"),
    ] {
        if settings
            .get(setting)
            .map(|value| {
                value
                    .as_bool()
                    .ok_or_else(|| format!("{setting} must be a boolean."))
            })
            .transpose()?
            .unwrap_or(false)
        {
            command.arg(argument);
        }
    }
    if let Some(timeout) = settings.get("socketTimeout") {
        let timeout = timeout
            .as_u64()
            .filter(|timeout| (1..=600).contains(timeout))
            .ok_or_else(|| "socketTimeout must be between 1 and 600 seconds.".to_string())?;
        command.arg("--socket-timeout").arg(timeout.to_string());
    }
    if let Some(rate) = settings.get("rateLimit").and_then(Value::as_str) {
        if !rate.is_empty() {
            command.arg("--limit-rate").arg(rate);
        }
    }
    if let Some(proxy) = settings.get("proxy").and_then(Value::as_str) {
        if !proxy.is_empty() {
            command.arg("--proxy").arg(proxy);
        }
    }
    if let Some(cookie_header) = settings.get("cookieHeader").and_then(Value::as_str) {
        if !cookie_header.is_empty() {
            command
                .arg("--add-headers")
                .arg(format!("Cookie: {cookie_header}"));
        }
    }
    if let Some(impersonate) = settings.get("impersonate").and_then(Value::as_str) {
        if !impersonate.is_empty() {
            command.arg("--impersonate").arg(impersonate);
        }
    }
    Ok(())
}

fn append_source_address(command: &mut Command, settings: &Value) -> Result<(), String> {
    if let Some(address) = settings.get("sourceAddress") {
        let address = address
            .as_str()
            .ok_or_else(|| "sourceAddress must be an IPv4 address string.".to_string())?;
        let address = address
            .parse::<std::net::Ipv4Addr>()
            .map_err(|_| "sourceAddress must be a valid IPv4 address.".to_string())?;
        command.arg("--source-address").arg(address.to_string());
    }
    Ok(())
}

fn append_safe_advanced_argument(command: &mut Command, argument: &str) -> Result<(), String> {
    let mut parts = argument.split_whitespace();
    let option = parts
        .next()
        .ok_or_else(|| "An advanced yt-dlp setting cannot be empty.".to_string())?;
    let value = parts.next();
    if parts.next().is_some() {
        return Err(format!("{option} accepts at most one value."));
    }
    match option {
        "--embed-metadata"
        | "--write-subs"
        | "--write-auto-subs"
        | "--no-playlist"
        | "--playlist-reverse"
        | "--restrict-filenames" => {
            if value.is_some() {
                return Err(format!("{option} does not accept a value."));
            }
            command.arg(option);
        }
        "--socket-timeout" => {
            let seconds = value
                .and_then(|value| value.parse::<u64>().ok())
                .filter(|seconds| (1..=600).contains(seconds))
                .ok_or_else(|| "--socket-timeout needs a value from 1 to 600.".to_string())?;
            command.arg(option).arg(seconds.to_string());
        }
        "--limit-rate" => {
            let rate = value
                .filter(|rate| {
                    !rate.is_empty()
                        && rate.len() <= 16
                        && rate
                            .chars()
                            .all(|ch| ch.is_ascii_digit() || "KkMmGg".contains(ch))
                })
                .ok_or_else(|| {
                    "--limit-rate needs a numeric value with optional K/M/G suffix.".to_string()
                })?;
            command.arg(option).arg(rate);
        }
        "--sub-langs" => {
            let languages = value
                .filter(|languages| {
                    !languages.is_empty()
                        && languages.len() <= 128
                        && languages
                            .chars()
                            .all(|ch| ch.is_ascii_alphanumeric() || "-_,+".contains(ch))
                })
                .ok_or_else(|| "--sub-langs needs a comma-separated language list.".to_string())?;
            command.arg(option).arg(languages);
        }
        _ => return Err(format!("yt-dlp setting is not allowed: {option}")),
    }
    Ok(())
}

fn validate_setting_text(value: &str, max_length: usize, name: &str) -> Result<(), String> {
    if value.len() > max_length || value.chars().any(char::is_control) {
        return Err(format!("{name} is invalid or too long."));
    }
    Ok(())
}

fn update_download_status(
    download_id: &str,
    status: Value,
    downloads: &Arc<Mutex<HashMap<String, Value>>>,
) {
    if let Ok(mut downloads) = downloads.lock() {
        downloads.insert(download_id.to_string(), status);
    }
}

fn send_notification(output: &Arc<Mutex<io::Stdout>>, method: &str, params: Value) {
    let message = json!({ "jsonrpc": "2.0", "method": method, "params": params });
    if let Ok(mut output) = output.lock() {
        if let Err(error) = write_message(&mut *output, &message) {
            eprintln!("Failed to send Native Messaging notification: {error}");
        }
    }
}

fn finish_download_error(
    download_id: &str,
    error: String,
    output: &Arc<Mutex<io::Stdout>>,
    downloads: &Arc<Mutex<HashMap<String, Value>>>,
) {
    let result = json!({
        "downloadId": download_id,
        "status": "error",
        "error": error
    });
    update_download_status(download_id, result.clone(), downloads);
    send_notification(output, "download.error", result);
}
fn valid_http_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://"))
        && url.len() <= 8192
        && !url.chars().any(char::is_control)
}

fn valid_quality_id(quality_id: &str) -> bool {
    !quality_id.is_empty()
        && quality_id.len() <= 128
        && !quality_id.starts_with('-')
        && quality_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "_-.".contains(character))
}

fn build_quality_selector(
    quality_id: &str,
    format: &str,
    include_audio: bool,
    quality_has_audio: bool,
) -> Result<String, String> {
    if !valid_quality_id(quality_id) || !["video", "audio"].contains(&format) {
        return Err("A valid qualityId and format are required.".to_string());
    }
    if format == "video" && include_audio && !quality_has_audio {
        Ok(format!("{quality_id}+bestaudio"))
    } else {
        Ok(quality_id.to_string())
    }
}

fn request_format(params: &Value) -> Result<&str, String> {
    match params.get("format").and_then(Value::as_str) {
        Some("video") => Ok("video"),
        Some("audio") => Ok("audio"),
        _ => Err("format must be either 'video' or 'audio'.".to_string()),
    }
}

fn validate_quality_preset(params: &Value) -> Result<(), String> {
    if let Some(enabled) = params.get("qualityPresetEnabled") {
        if !enabled.is_boolean() {
            return Err("qualityPresetEnabled must be a boolean.".to_string());
        }
    }
    if let Some(preset) = params.get("qualityPreset") {
        let preset = preset
            .as_str()
            .ok_or_else(|| "qualityPreset must be a string.".to_string())?;
        validate_setting_text(preset, 128, "qualityPreset")?;
    }
    Ok(())
}

fn request_settings(params: &Value) -> Result<Value, String> {
    let mut settings = params.get("settings").cloned().unwrap_or_else(|| json!({}));
    if !settings.is_object() {
        return Err("settings must be an object.".to_string());
    }
    let supported_settings = [
        "outputDirectory",
        "outputTemplate",
        "embedMetadata",
        "writeSubtitles",
        "writeAutoSubtitles",
        "noPlaylist",
        "playlistReverse",
        "restrictFilenames",
        "forceIpv4",
        "embedSubtitles",
        "writeThumbnail",
        "writeDescription",
        "writeInfoJson",
        "netrc",
        "subtitleLanguages",
        "subtitleFormat",
        "socketTimeout",
        "rateLimit",
        "proxy",
        "impersonate",
        "sponsorBlockAction",
        "sponsorBlockCategories",
        "sourceAddress",
        "cookieHeader",
        "advancedArgs",
    ];
    if let Some((setting, _)) = settings.as_object().and_then(|settings| {
        settings
            .iter()
            .find(|(key, _)| !supported_settings.contains(&key.as_str()))
    }) {
        return Err(format!("Unsupported download setting: {setting}."));
    }
    if let Some(no_playlist) = params.get("noPlaylist") {
        if !no_playlist.is_boolean() {
            return Err("noPlaylist must be a boolean.".to_string());
        }
        settings["noPlaylist"] = no_playlist.clone();
    }
    Ok(settings)
}

fn read_extension_settings() -> Result<Value, String> {
    let settings_path = PathBuf::from(crate::app_data_folder()?).join("settings.json");
    let settings_text = std::fs::read_to_string(&settings_path)
        .map_err(|error| format!("Unable to read Vid-dl settings: {error}"))?;
    serde_json::from_str(&settings_text)
        .map_err(|error| format!("Vid-dl settings are invalid JSON: {error}"))
}

fn configure_extension_network(settings: &Value) -> Result<(bool, Option<String>), String> {
    static NETWORK_PROXY: OnceLock<crate::network::NetworkProxyManager> = OnceLock::new();
    let enabled = settings
        .get("multi_network_enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let adapter_names = settings
        .get("multi_network_adapters")
        .and_then(Value::as_array)
        .map(|names| {
            names
                .iter()
                .map(|name| {
                    name.as_str()
                        .map(str::to_string)
                        .ok_or_else(|| "Saved network adapter names must be strings.".to_string())
                })
                .collect::<Result<Vec<_>, _>>()
        })
        .transpose()?
        .unwrap_or_default();
    let proxy_enabled = settings
        .get("proxy_enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let network_proxy = NETWORK_PROXY.get_or_init(Default::default);
    let internal_proxy = network_proxy.configure(enabled, adapter_names, proxy_enabled)?;
    Ok((enabled, internal_proxy))
}

fn apply_extension_network_settings(settings: &mut Value) -> Result<(), String> {
    let app_settings = read_extension_settings()?;
    let (multi_network_enabled, internal_proxy) = configure_extension_network(&app_settings)?;
    if !multi_network_enabled {
        return Ok(());
    }

    let Some(internal_proxy) = internal_proxy else {
        return Err("Multi-Network proxy is not running.".to_string());
    };
    let explicit_proxy = settings
        .get("proxy")
        .and_then(Value::as_str)
        .filter(|proxy| !proxy.trim().is_empty());
    if explicit_proxy.is_some_and(|proxy| proxy != internal_proxy) {
        return Err("A custom proxy cannot be used while Multi-Network is enabled.".to_string());
    }
    settings["proxy"] = json!(internal_proxy);
    settings["forceIpv4"] = json!(true);
    if let Some(values) = settings.as_object_mut() {
        values.remove("sourceAddress");
    }
    Ok(())
}

fn load_extension_preferences() -> Result<Value, String> {
    let settings = read_extension_settings()?;
    let (multi_network_enabled, internal_proxy) = configure_extension_network(&settings)?;
    let separate_subtitles = settings
        .get("sub_separate")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let subtitle_languages = match settings
        .get("sub_lang_pref")
        .and_then(Value::as_str)
        .unwrap_or("en")
    {
        "all" => vec!["all".to_string()],
        "en_selected" => settings
            .get("sub_langs_custom")
            .and_then(Value::as_str)
            .unwrap_or("")
            .split(',')
            .map(str::trim)
            .filter(|language| !language.is_empty())
            .map(str::to_string)
            .collect(),
        _ => vec!["en".to_string()],
    };
    let proxy = if let Some(internal_proxy) = internal_proxy {
        Some(internal_proxy)
    } else if settings
        .get("proxy_enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        settings
            .get("proxy_url")
            .and_then(Value::as_str)
            .map(str::to_string)
    } else {
        None
    };
    let sponsor_block_action = if settings
        .get("sponsorblock_enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        settings
            .get("sponsorblock_action")
            .and_then(Value::as_str)
            .map(str::to_string)
    } else {
        None
    };
    let source_address = if multi_network_enabled {
        None
    } else {
        match settings
            .get("source_address_name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
        {
            Some(name) => Some(
                crate::get_network_adapters_impl()?
                    .into_iter()
                    .find(|adapter| adapter.name == name)
                    .map(|adapter| adapter.ip)
                    .ok_or_else(|| format!("Saved network adapter '{name}' is not available."))?,
            ),
            None => None,
        }
    };

    Ok(json!({
        "preset": settings.get("preset").and_then(Value::as_str).unwrap_or("choose"),
        "customPresets": settings.get("custom_presets").and_then(Value::as_array).cloned().unwrap_or_default(),
        "videoFilenameTemplate": settings.get("video_filename_template").and_then(Value::as_str).unwrap_or(""),
        "audioFilenameTemplate": settings.get("audio_filename_template").and_then(Value::as_str).unwrap_or(""),
        "outputDirectory": settings.get("output_dir").and_then(Value::as_str).unwrap_or(""),
        "advancedSettings": {
            "embedMetadata": settings.get("metadata").and_then(Value::as_bool).unwrap_or(false),
            "writeSubtitles": settings.get("subs").and_then(Value::as_bool).unwrap_or(false) && separate_subtitles && settings.get("sub_source").and_then(Value::as_str).is_some_and(|source| source == "manual" || source == "both"),
            "writeAutoSubtitles": settings.get("subs").and_then(Value::as_bool).unwrap_or(false) && separate_subtitles && settings.get("sub_source").and_then(Value::as_str).is_some_and(|source| source == "auto" || source == "both"),
            "noPlaylist": settings.get("no_playlist").and_then(Value::as_bool).unwrap_or(true),
            "socketTimeout": settings.get("socket_timeout").and_then(Value::as_str).and_then(|value| value.parse::<u64>().ok()),
            "rateLimit": settings.get("speed_limit").and_then(Value::as_str).unwrap_or(""),
            "proxy": proxy,
            "sourceAddress": source_address,
            "forceIpv4": multi_network_enabled || settings.get("ipv4_enabled").and_then(Value::as_bool).unwrap_or(false),
            "restrictFilenames": settings.get("restrict_filenames").and_then(Value::as_bool).unwrap_or(false),
            "playlistReverse": settings.get("playlist_reverse").and_then(Value::as_bool).unwrap_or(false),
            "embedSubtitles": settings.get("sub_embed").and_then(Value::as_bool).unwrap_or(false),
            "subtitleLanguages": subtitle_languages,
            "subtitleFormat": settings.get("sub_format").and_then(Value::as_str).unwrap_or("best"),
            "netrc": settings.get("netrc_enabled").and_then(Value::as_bool).unwrap_or(false),
            "sponsorBlockAction": sponsor_block_action,
            "sponsorBlockCategories": settings.get("sponsorblock_categories").and_then(Value::as_array).cloned().unwrap_or_default()
        }
    }))
}

fn fetch_formats(url: &str, params: &Value) -> Result<Value, String> {
    request_format(params)?;
    if !params.get("includeAudio").is_some_and(Value::is_boolean) {
        return Err("includeAudio must be a boolean.".to_string());
    }
    validate_quality_preset(params)?;
    let mut settings = request_settings(params)?;
    apply_extension_network_settings(&mut settings)?;
    let mut validation_settings = settings.clone();
    if let Some(values) = validation_settings.as_object_mut() {
        values.remove("sourceAddress");
    }
    apply_download_settings(&mut Command::new(""), &validation_settings)?;
    let mut command = crate::args::new_ytdlp_command();
    suppress_console_window(&mut command);
    apply_fetch_settings(&mut command, &settings)?;
    let output = command
        .args(["--no-warnings", "--dump-single-json", url])
        .output()
        .map_err(|error| format!("Unable to run yt-dlp: {error}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    let video: Value = serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("yt-dlp returned invalid video metadata: {error}"))?;
    let formats = video
        .get("formats")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|format| format.get("format_id").and_then(Value::as_str).is_some())
        .map(|format| {
            let height = format.get("height").and_then(Value::as_u64);
            let has_video = format
                .get("vcodec")
                .and_then(Value::as_str)
                .is_some_and(|codec| codec != "none");
            let has_audio = format
                .get("acodec")
                .and_then(Value::as_str)
                .is_some_and(|codec| codec != "none");
            let quality = format
                .get("resolution")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| height.map(|value| format!("{value}p")))
                .or_else(|| {
                    format
                        .get("abr")
                        .and_then(Value::as_f64)
                        .map(|value| format!("{value:.0} kbps audio"))
                })
                .or_else(|| (!has_video).then(|| "Audio only".to_string()));
            let size = format
                .get("filesize")
                .or_else(|| format.get("filesize_approx"))
                .and_then(Value::as_u64)
                .map(|bytes| format!("{:.1} MB", bytes as f64 / 1024.0 / 1024.0));
            let format_id = format.get("format_id").and_then(Value::as_str);
            json!({
                "formatId": format_id,
                "quality": quality,
                "height": height,
                "abr": format.get("abr"),
                "ext": format.get("ext"),
                "filesize": format.get("filesize").or_else(|| format.get("filesize_approx")),
                "filesizeLabel": size,
                "fps": format.get("fps"),
                "hasVideo": has_video,
                "hasAudio": has_audio
            })
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "video": {
            "title": video.get("title"),
            "uploader": video.get("uploader"),
            "duration": video.get("duration")
        },
        "formats": formats
    }))
}

#[tauri::command]
pub fn register_native_host() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        use std::fs;
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;

        let app_data = std::env::var_os("APPDATA")
            .ok_or_else(|| "Windows AppData directory is unavailable.".to_string())?;
        let manifest_dir = std::path::PathBuf::from(app_data)
            .join("Vid-dl")
            .join("NativeMessaging");
        fs::create_dir_all(&manifest_dir).map_err(|error| error.to_string())?;
        let executable = std::env::current_exe().map_err(|error| error.to_string())?;
        let mut registered_browsers = Vec::new();
        for browser in ["Google\\Chrome", "Microsoft\\Edge"] {
            let manifest_path = manifest_dir.join("com.viddl.companion.chrome.json");
            let manifest = json!({
                "name": "com.viddl.companion",
                "description": "Vid-dl browser companion native messaging host",
                "path": executable.display().to_string(),
                "type": "stdio",
                "allowed_origins": [format!("chrome-extension://{CHROME_EDGE_EXTENSION_ID}/")]
            });
            fs::write(
                &manifest_path,
                serde_json::to_vec_pretty(&manifest).map_err(|error| error.to_string())?,
            )
            .map_err(|error| error.to_string())?;
            let key = RegKey::predef(HKEY_CURRENT_USER)
                .create_subkey(format!(
                    "Software\\{browser}\\NativeMessagingHosts\\com.viddl.companion"
                ))
                .map_err(|error| error.to_string())?
                .0;
            key.set_value("", &manifest_path.to_string_lossy().to_string())
                .map_err(|error| error.to_string())?;
            registered_browsers.push(if browser == "Google\\Chrome" {
                "Chrome"
            } else {
                "Edge"
            });
        }
        let manifest_path = manifest_dir.join("com.viddl.companion.firefox.json");
        let manifest = json!({
            "name": "com.viddl.companion",
            "description": "Vid-dl browser companion native messaging host",
            "path": executable.display().to_string(),
            "type": "stdio",
            "allowed_extensions": [FIREFOX_EXTENSION_ID]
        });
        fs::write(
            &manifest_path,
            serde_json::to_vec_pretty(&manifest).map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())?;
        let key = RegKey::predef(HKEY_CURRENT_USER)
            .create_subkey("Software\\Mozilla\\NativeMessagingHosts\\com.viddl.companion")
            .map_err(|error| error.to_string())?
            .0;
        key.set_value("", &manifest_path.to_string_lossy().to_string())
            .map_err(|error| error.to_string())?;
        registered_browsers.push("Firefox");
        Ok(format!(
            "Native messaging host registered for {}.",
            registered_browsers.join(", ")
        ))
    }

    #[cfg(target_os = "linux")]
    {
        use std::fs;

        let config_dir = dirs::config_dir()
            .ok_or_else(|| "Could not determine the user configuration directory.".to_string())?;
        let executable = crate::app_executable_path()?.to_string_lossy().into_owned();
        let chrome_manifest = json!({
            "name": "com.viddl.companion",
            "description": "Vid-dl browser companion native messaging host",
            "path": executable.clone(),
            "type": "stdio",
            "allowed_origins": [format!("chrome-extension://{CHROME_EDGE_EXTENSION_ID}/")]
        });
        let firefox_manifest = json!({
            "name": "com.viddl.companion",
            "description": "Vid-dl browser companion native messaging host",
            "path": executable,
            "type": "stdio",
            "allowed_extensions": [FIREFOX_EXTENSION_ID]
        });
        let browsers = [
            ("google-chrome", "Chrome"),
            ("chromium", "Chromium"),
            ("microsoft-edge", "Edge"),
            ("BraveSoftware/Brave-Browser", "Brave"),
        ];
        let mut registered = Vec::new();
        let chrome_contents =
            serde_json::to_vec_pretty(&chrome_manifest).map_err(|error| error.to_string())?;
        for (profile, browser) in browsers {
            let directory = config_dir.join(profile).join("NativeMessagingHosts");
            fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
            fs::write(directory.join("com.viddl.companion.json"), &chrome_contents)
                .map_err(|error| error.to_string())?;
            registered.push(browser);
        }
        let firefox_directory = config_dir.join("mozilla").join("native-messaging-hosts");
        fs::create_dir_all(&firefox_directory).map_err(|error| error.to_string())?;
        fs::write(
            firefox_directory.join("com.viddl.companion.json"),
            serde_json::to_vec_pretty(&firefox_manifest).map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())?;
        registered.push("Firefox");
        Ok(format!(
            "Native messaging host registered for {}.",
            registered.join(", ")
        ))
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        Err("Native messaging host registration is not supported on this platform.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_request_uses_json_rpc_and_reports_app_version() {
        let downloads = Arc::new(Mutex::new(HashMap::new()));
        let response = dispatch_native_request(
            json!({
                "jsonrpc": "2.0",
                "id": 7,
                "method": "app.getStatus"
            }),
            &downloads,
        );

        assert_eq!(response["id"], 7);
        assert_eq!(response["result"]["appName"], "Vid-dl");
        assert_eq!(response["result"]["appVersion"], env!("CARGO_PKG_VERSION"));
        assert_eq!(response["result"]["approved"], true);
    }

    #[test]
    fn rejects_invalid_json_rpc_and_unknown_methods() {
        let downloads = Arc::new(Mutex::new(HashMap::new()));
        let invalid =
            dispatch_native_request(json!({ "id": 1, "method": "app.getStatus" }), &downloads);
        assert_eq!(invalid["error"]["code"], -32600);

        let unknown = dispatch_native_request(
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "app.unknown"
            }),
            &downloads,
        );
        assert_eq!(unknown["error"]["code"], -32601);
    }

    #[test]
    fn validates_urls_and_format_selectors() {
        assert!(valid_http_url("https://example.com/watch?v=1"));
        assert!(!valid_http_url("file:///secret"));
        assert!(!valid_http_url("https://example.com/\n"));
        assert!(valid_quality_id("137"));
        assert!(!valid_quality_id("-o"));
        assert!(!valid_quality_id("format id"));
        assert!(!valid_quality_id("137+bestaudio"));
    }

    #[test]
    fn backend_builds_quality_selector_from_plain_quality_id_and_audio_choice() {
        assert_eq!(
            build_quality_selector("137", "video", true, false).unwrap(),
            "137+bestaudio"
        );
        assert_eq!(
            build_quality_selector("22", "video", true, true).unwrap(),
            "22"
        );
        assert_eq!(
            build_quality_selector("140", "audio", false, false).unwrap(),
            "140"
        );
        assert!(build_quality_selector("137+bestaudio", "video", true, false).is_err());
    }

    #[test]
    fn fetch_requests_validate_and_preserve_settings_without_download_only_flags() {
        let params = json!({
            "format": "video",
            "includeAudio": true,
            "noPlaylist": false,
            "qualityPresetEnabled": true,
            "qualityPreset": "choose",
            "settings": {
                "noPlaylist": true,
                "writeSubtitles": true,
                "embedMetadata": true,
                "socketTimeout": 30,
                "proxy": "http://127.0.0.1:8080"
            }
        });
        assert_eq!(request_format(&params).unwrap(), "video");
        validate_quality_preset(&params).unwrap();
        let settings = request_settings(&params).unwrap();
        assert_eq!(settings["noPlaylist"], false);

        let mut command = Command::new("yt-dlp");
        apply_fetch_settings(&mut command, &settings).unwrap();
        let args = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert!(!args.contains(&"--no-playlist".to_string()));
        assert!(args.contains(&"--socket-timeout".to_string()));
        assert!(args.contains(&"--proxy".to_string()));
        assert!(!args.contains(&"--write-subs".to_string()));
        assert!(!args.contains(&"--embed-metadata".to_string()));
        assert!(request_settings(&json!({ "settings": { "unrecognized": true } })).is_err());
    }

    #[test]
    fn validates_download_settings_before_adding_arguments() {
        let mut command = Command::new("yt-dlp");
        let output_dir = apply_download_settings(
            &mut command,
            &json!({
                "outputDirectory": "C:\\Downloads",
                "embedMetadata": true,
                "socketTimeout": 60,
                "subtitleLanguages": ["en", "fr"]
            }),
        )
        .expect("valid settings should be accepted");
        assert_eq!(output_dir, "C:\\Downloads");

        let error = apply_download_settings(
            &mut Command::new("yt-dlp"),
            &json!({ "rateLimit": "--exec=bad" }),
        )
        .expect_err("invalid rate limit should be rejected");
        assert!(error.contains("rateLimit"));

        let error = append_safe_advanced_argument(&mut Command::new("yt-dlp"), "--exec powershell")
            .expect_err("unlisted yt-dlp arguments must be rejected");
        assert!(error.contains("not allowed"));
    }
}
