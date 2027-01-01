use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        mpsc::{self, RecvTimeoutError},
        Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use serde_json::{json, Value};
use tauri::Emitter;

use crate::args::{configured_aria2c_path, default_download_dir};

static ACTIVE_ARIA2_JOBS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static ARIA2_PROCESS_IDS: OnceLock<Mutex<HashMap<String, u32>>> = OnceLock::new();
static ARIA2_PAUSE_REQUESTS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static ARIA2_CANCEL_REQUESTS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static ARIA2_JOB_FILES: OnceLock<Mutex<HashMap<String, Vec<String>>>> = OnceLock::new();
static ARIA2_CANCELLED_FILES: OnceLock<Mutex<HashMap<String, Vec<String>>>> = OnceLock::new();

fn active_aria2_jobs() -> &'static Mutex<HashSet<String>> {
    ACTIVE_ARIA2_JOBS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn aria2_process_ids() -> &'static Mutex<HashMap<String, u32>> {
    ARIA2_PROCESS_IDS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn aria2_pause_requests() -> &'static Mutex<HashSet<String>> {
    ARIA2_PAUSE_REQUESTS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn aria2_cancel_requests() -> &'static Mutex<HashSet<String>> {
    ARIA2_CANCEL_REQUESTS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn aria2_job_files() -> &'static Mutex<HashMap<String, Vec<String>>> {
    ARIA2_JOB_FILES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn aria2_cancelled_files() -> &'static Mutex<HashMap<String, Vec<String>>> {
    ARIA2_CANCELLED_FILES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn track_aria2_job_file(job_id: &str, path: String) -> Result<(), String> {
    let mut files = aria2_job_files()
        .lock()
        .map_err(|error| format!("Could not track aria2 output paths: {error}"))?;
    let paths = files.entry(job_id.to_string()).or_default();
    if !paths.contains(&path) {
        paths.push(path);
    }
    Ok(())
}

fn preserve_cancelled_aria2_files(job_id: &str) -> Result<(), String> {
    let paths = aria2_job_files()
        .lock()
        .map_err(|error| format!("Could not read aria2 output paths: {error}"))?
        .get(job_id)
        .cloned()
        .unwrap_or_default();
    aria2_cancelled_files()
        .lock()
        .map_err(|error| format!("Could not preserve aria2 output paths: {error}"))?
        .insert(job_id.to_string(), paths);
    Ok(())
}

struct ActiveAria2JobGuard(String);

impl ActiveAria2JobGuard {
    fn register(job_id: String) -> Result<Self, String> {
        let mut jobs = active_aria2_jobs()
            .lock()
            .map_err(|error| format!("Could not track active aria2 downloads: {error}"))?;
        if !jobs.insert(job_id.clone()) {
            return Err("This aria2 download is already active.".to_string());
        }
        Ok(Self(job_id))
    }
}

impl Drop for ActiveAria2JobGuard {
    fn drop(&mut self) {
        if let Ok(mut pids) = aria2_process_ids().lock() {
            pids.remove(&self.0);
        }
        if let Ok(mut requests) = aria2_pause_requests().lock() {
            requests.remove(&self.0);
        }
        if let Ok(mut requests) = aria2_cancel_requests().lock() {
            requests.remove(&self.0);
        }
        if let Ok(mut files) = aria2_job_files().lock() {
            files.remove(&self.0);
        }
        match active_aria2_jobs().lock() {
            Ok(mut jobs) => {
                jobs.remove(&self.0);
            }
            Err(error) => eprintln!("Could not clear active aria2 download tracking: {error}"),
        }
    }
}

#[tauri::command]
pub fn pause_aria2_download(job_id: String) -> Result<(), String> {
    let pid = aria2_process_ids()
        .lock()
        .map_err(|error| format!("Could not find the aria2 process: {error}"))?
        .get(&job_id)
        .copied()
        .ok_or_else(|| "This aria2 download is not running.".to_string())?;
    aria2_pause_requests()
        .lock()
        .map_err(|error| format!("Could not pause the aria2 download: {error}"))?
        .insert(job_id.clone());
    if let Err(error) = crate::args::kill_pid(pid) {
        if let Ok(mut requests) = aria2_pause_requests().lock() {
            requests.remove(&job_id);
        }
        return Err(error);
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let active = active_aria2_jobs()
            .lock()
            .map_err(|error| format!("Could not confirm the paused aria2 state: {error}"))?
            .contains(&job_id);
        if !active {
            break;
        }
        if std::time::Instant::now() >= deadline {
            return Err("The aria2 process did not finish pausing in time.".to_string());
        }
        thread::sleep(Duration::from_millis(25));
    }
    Ok(())
}

#[tauri::command]
pub fn cancel_aria2_download(
    job_id: String,
    delete_files: bool,
    output_dir: String,
    output_name: String,
    mut files: Vec<String>,
) -> Result<String, String> {
    let active = active_aria2_jobs()
        .lock()
        .map_err(|error| format!("Could not inspect active aria2 downloads: {error}"))?
        .contains(&job_id);
    if active {
        aria2_cancel_requests()
            .lock()
            .map_err(|error| format!("Could not cancel the aria2 download: {error}"))?
            .insert(job_id.clone());
        let pid = aria2_process_ids()
            .lock()
            .map_err(|error| format!("Could not find the aria2 process: {error}"))?
            .get(&job_id)
            .copied();
        if let Some(pid) = pid {
            if let Err(error) = crate::args::kill_pid(pid) {
                if let Ok(mut requests) = aria2_cancel_requests().lock() {
                    requests.remove(&job_id);
                }
                return Err(error);
            }
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let still_active = active_aria2_jobs()
                .lock()
                .map_err(|error| format!("Could not confirm aria2 cancellation: {error}"))?
                .contains(&job_id);
            if !still_active {
                break;
            }
            if Instant::now() >= deadline {
                return Err("The aria2 download did not stop in time.".to_string());
            }
            thread::sleep(Duration::from_millis(25));
        }
    }

    if let Some(mut tracked_files) = aria2_cancelled_files()
        .lock()
        .map_err(|error| format!("Could not retrieve aria2 output paths: {error}"))?
        .remove(&job_id)
    {
        files.append(&mut tracked_files);
    }

    if delete_files {
        let output_dir = if output_dir.trim().is_empty() {
            default_download_dir()
        } else {
            output_dir
        };
        remove_aria2_partial_files(&output_dir, &output_name, &files).map_err(|error| {
            format!(
                "The aria2 download stopped, but some partial files could not be removed: {error}"
            )
        })?;
    }
    Ok("cancelled".to_string())
}

fn remove_aria2_partial_files(
    output_dir: &str,
    output_name: &str,
    files: &[String],
) -> Result<(), String> {
    let root = Path::new(output_dir)
        .canonicalize()
        .map_err(|error| format!("Could not access the aria2 output folder: {error}"))?;
    let mut targets: Vec<PathBuf> = files
        .iter()
        .filter(|file| !file.trim().is_empty())
        .map(|file| {
            let path = PathBuf::from(file);
            if path.is_absolute() {
                path
            } else {
                root.join(path)
            }
        })
        .collect();
    if !output_name.trim().is_empty() {
        let name = Path::new(output_name);
        if name.components().count() != 1 || name.file_name().is_none() {
            return Err(
                "The aria2 output name is invalid; partial files were not removed.".to_string(),
            );
        }
        targets.push(root.join(name));
    }

    let mut errors = Vec::new();
    for target in targets {
        let control = target.with_file_name(format!(
            "{}.aria2",
            target.file_name().unwrap_or_default().to_string_lossy()
        ));
        let canonical_target = match target.canonicalize() {
            Ok(path) => {
                if !path.starts_with(&root) || !path.is_file() {
                    errors.push(format!(
                        "Refused to remove a partial file outside the output folder: {}",
                        path.display()
                    ));
                    continue;
                }
                Some(path)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => {
                errors.push(format!("{}: {error}", target.display()));
                continue;
            }
        };
        let canonical_control = match control.canonicalize() {
            Ok(path) => {
                if !path.starts_with(&root) || !path.is_file() {
                    errors.push(format!(
                        "Refused to remove a partial control file outside the output folder: {}",
                        path.display()
                    ));
                    continue;
                }
                Some(path)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => {
                errors.push(format!("{}: {error}", control.display()));
                continue;
            }
        };
        if canonical_target.is_some() && canonical_control.is_none() {
            errors.push(format!(
                "Could not verify {} as a partial file because its aria2 control file is missing; it was left unchanged.",
                target.display()
            ));
        }
        if let Some(path) = canonical_target.filter(|_| canonical_control.is_some()) {
            if let Err(error) = fs::remove_file(&path) {
                errors.push(format!("{}: {error}", path.display()));
            }
        }
        if let Some(path) = canonical_control {
            if let Err(error) = fs::remove_file(&path) {
                errors.push(format!("{}: {error}", path.display()));
            }
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "The aria2 download stopped, but some partial files could not be removed: {}",
            errors.join("; ")
        ))
    }
}

#[cfg(test)]
mod aria2_cancel_tests {
    use super::remove_aria2_partial_files;
    use std::fs;

    #[test]
    fn removes_only_partial_files_inside_the_output_folder() {
        let root =
            std::env::temp_dir().join(format!("viddl-aria2-cancel-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create test output folder");
        let partial = root.join("video.mp4");
        let control = root.join("video.mp4.aria2");
        let outside =
            std::env::temp_dir().join(format!("viddl-outside-{}.aria2", uuid::Uuid::new_v4()));
        fs::write(&partial, b"partial").expect("write partial file");
        fs::write(&control, b"control").expect("write control file");
        fs::write(&outside, b"preserve").expect("write outside file");

        let result = remove_aria2_partial_files(
            root.to_str().expect("test path is UTF-8"),
            "",
            &[
                partial.to_string_lossy().into_owned(),
                outside.to_string_lossy().into_owned(),
            ],
        );

        assert!(result.is_err());
        assert!(!partial.exists());
        assert!(!control.exists());
        assert!(outside.exists());
        fs::remove_file(outside).expect("remove outside test file");
        fs::remove_dir_all(root).expect("remove test output folder");
    }
}

#[tauri::command]
pub fn get_active_aria2_downloads() -> Result<Vec<String>, String> {
    active_aria2_jobs()
        .lock()
        .map(|jobs| jobs.iter().cloned().collect())
        .map_err(|error| format!("Could not read active aria2 downloads: {error}"))
}

fn aria2c_path() -> PathBuf {
    configured_aria2c_path().unwrap_or_else(|| PathBuf::from("aria2c"))
}

fn http_url_scheme(source: &str) -> Option<&str> {
    source.split_once(':').map(|(scheme, _)| scheme)
}

fn is_http_url(source: &str) -> bool {
    let Some((scheme, authority_and_path)) = source.split_once("://") else {
        return false;
    };
    matches!(
        scheme.to_ascii_lowercase().as_str(),
        "http" | "https" | "ftp"
    ) && !authority_and_path
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default()
        .is_empty()
        && !source.chars().any(char::is_control)
}

fn is_valid_magnet_source(source: &str) -> bool {
    let Ok(parsed) = url::Url::parse(source) else {
        return false;
    };
    parsed.scheme().eq_ignore_ascii_case("magnet")
        && !source
            .chars()
            .any(|character| character.is_ascii_whitespace() || character.is_ascii_control())
        && parsed.query_pairs().any(|(key, value)| {
            key == "xt"
                && !value.is_empty()
                && !value
                    .chars()
                    .any(|character| character.is_whitespace() || character.is_control())
        })
}

fn safe_filename(filename: &str) -> Option<String> {
    let filename = filename.trim();
    if filename.is_empty() || filename == "." || filename == ".." {
        return None;
    }
    let safe = filename
        .chars()
        .map(|character| {
            if character.is_control() || r#"<>:"/\|?*"#.contains(character) {
                '_'
            } else {
                character
            }
        })
        .collect::<String>()
        .trim_end_matches([' ', '.'])
        .to_string();
    (!safe.is_empty()).then_some(safe)
}

fn filename_from_content_disposition(value: &str) -> Option<String> {
    value.split(';').find_map(|part| {
        let (key, value) = part.trim().split_once('=')?;
        if !key.trim().eq_ignore_ascii_case("filename")
            && !key.trim().eq_ignore_ascii_case("filename*")
        {
            return None;
        }
        let value = value.trim().trim_matches('"');
        let value = value.split_once("''").map_or(value, |(_, encoded)| encoded);
        safe_filename(value)
    })
}

fn filename_from_url(url: &str) -> Option<String> {
    let path = url.split_once("://")?.1.split(['?', '#']).next()?;
    let name = path.rsplit('/').next()?;
    if name.is_empty() {
        return None;
    }
    safe_filename(name)
}

fn content_length(response: &ureq::Response) -> Option<u64> {
    response.header("Content-Length")?.parse().ok()
}

fn content_range_length(response: &ureq::Response) -> Option<u64> {
    response
        .header("Content-Range")?
        .rsplit('/')
        .next()?
        .parse()
        .ok()
}

fn response_metadata(response: &ureq::Response, url: &str) -> Value {
    let filename = response
        .header("Content-Disposition")
        .and_then(filename_from_content_disposition)
        .or_else(|| filename_from_url(response.get_url()));
    let size = content_range_length(response).or_else(|| {
        (response.status() != 206)
            .then(|| content_length(response))
            .flatten()
    });
    json!({
        "url": url,
        "name": filename,
        "size": size
    })
}

fn probe_http_url(url: String) -> Result<Value, String> {
    if !is_http_url(&url) {
        return Err("Enter a valid HTTP, HTTPS, or FTP URL.".to_string());
    }
    if http_url_scheme(&url).is_some_and(|scheme| scheme.eq_ignore_ascii_case("ftp")) {
        return Ok(json!({
            "url": url,
            "name": filename_from_url(&url),
            "size": null
        }));
    }

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .timeout_read(Duration::from_secs(12))
        .redirects(5)
        .build();
    let head = agent.head(&url).set("Accept-Encoding", "identity").call();
    let response = match head {
        Ok(response) => response,
        Err(ureq::Error::Status(405 | 501, _)) => agent
            .get(&url)
            .set("Range", "bytes=0-0")
            .set("Accept-Encoding", "identity")
            .call()
            .map_err(|error| format!("Unable to inspect download URL: {error}"))?,
        Err(error) => return Err(format!("Unable to inspect download URL: {error}")),
    };

    Ok(response_metadata(&response, &url))
}

#[tauri::command]
pub async fn probe_aria2_url(url: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || probe_http_url(url))
        .await
        .map_err(|error| error.to_string())?
}

#[derive(Debug)]
enum BencodeValue {
    Bytes(Vec<u8>),
    Integer(i64),
    List(Vec<BencodeValue>),
    Dictionary(HashMap<Vec<u8>, BencodeValue>),
}

fn parse_bencode_value(
    bytes: &[u8],
    cursor: &mut usize,
    depth: usize,
) -> Result<BencodeValue, String> {
    if depth > 64 {
        return Err("Torrent metadata is nested too deeply.".to_string());
    }
    let token = *bytes
        .get(*cursor)
        .ok_or_else(|| "Torrent metadata is incomplete.".to_string())?;
    match token {
        b'i' => {
            *cursor += 1;
            let end = bytes[*cursor..]
                .iter()
                .position(|byte| *byte == b'e')
                .map(|offset| *cursor + offset)
                .ok_or_else(|| "Torrent metadata has an invalid integer.".to_string())?;
            let value = std::str::from_utf8(&bytes[*cursor..end])
                .ok()
                .and_then(|value| value.parse::<i64>().ok())
                .ok_or_else(|| "Torrent metadata has an invalid integer.".to_string())?;
            *cursor = end + 1;
            Ok(BencodeValue::Integer(value))
        }
        b'l' => {
            *cursor += 1;
            let mut values = Vec::new();
            while bytes.get(*cursor) != Some(&b'e') {
                values.push(parse_bencode_value(bytes, cursor, depth + 1)?);
            }
            *cursor += 1;
            Ok(BencodeValue::List(values))
        }
        b'd' => {
            *cursor += 1;
            let mut values = HashMap::new();
            while bytes.get(*cursor) != Some(&b'e') {
                let BencodeValue::Bytes(key) = parse_bencode_value(bytes, cursor, depth + 1)?
                else {
                    return Err("Torrent metadata contains an invalid dictionary key.".to_string());
                };
                let value = parse_bencode_value(bytes, cursor, depth + 1)?;
                values.insert(key, value);
            }
            *cursor += 1;
            Ok(BencodeValue::Dictionary(values))
        }
        b'0'..=b'9' => {
            let colon = bytes[*cursor..]
                .iter()
                .position(|byte| *byte == b':')
                .map(|offset| *cursor + offset)
                .ok_or_else(|| "Torrent metadata has an invalid byte string.".to_string())?;
            let length = std::str::from_utf8(&bytes[*cursor..colon])
                .ok()
                .and_then(|value| value.parse::<usize>().ok())
                .ok_or_else(|| "Torrent metadata has an invalid byte string.".to_string())?;
            let start = colon + 1;
            let end = start
                .checked_add(length)
                .ok_or_else(|| "Torrent metadata byte string is too large.".to_string())?;
            let value = bytes
                .get(start..end)
                .ok_or_else(|| "Torrent metadata byte string is incomplete.".to_string())?
                .to_vec();
            *cursor = end;
            Ok(BencodeValue::Bytes(value))
        }
        _ => Err("Torrent metadata contains an invalid value.".to_string()),
    }
}

fn parse_torrent_metadata(bytes: &[u8]) -> Result<(String, u64), String> {
    let mut cursor = 0;
    let BencodeValue::Dictionary(root) = parse_bencode_value(bytes, &mut cursor, 0)? else {
        return Err("Torrent metadata has no root dictionary.".to_string());
    };
    if cursor != bytes.len() {
        return Err("Torrent metadata contains trailing data.".to_string());
    }
    let BencodeValue::Dictionary(info) = root
        .get(b"info".as_slice())
        .ok_or_else(|| "Torrent metadata has no info dictionary.".to_string())?
    else {
        return Err("Torrent metadata has an invalid info dictionary.".to_string());
    };
    let name = [b"name.utf-8".as_slice(), b"name".as_slice()]
        .into_iter()
        .find_map(|key| match info.get(key) {
            Some(BencodeValue::Bytes(value)) => Some(value),
            _ => None,
        })
        .map(|name| String::from_utf8_lossy(name).to_string())
        .map(|name| {
            name.chars()
                .filter(|character| !character.is_control())
                .collect::<String>()
        })
        .filter(|name| !name.trim().is_empty())
        .ok_or_else(|| "Torrent metadata does not contain a valid name.".to_string())?;

    let size = match info.get(b"length".as_slice()) {
        Some(BencodeValue::Integer(size)) if *size >= 0 => *size as u64,
        _ => {
            let Some(BencodeValue::List(files)) = info.get(b"files".as_slice()) else {
                return Err("Torrent metadata does not contain file sizes.".to_string());
            };
            files.iter().try_fold(0_u64, |total, file| {
                let BencodeValue::Dictionary(file) = file else {
                    return Err("Torrent metadata contains an invalid file entry.".to_string());
                };
                let Some(BencodeValue::Integer(size)) = file.get(b"length".as_slice()) else {
                    return Err("Torrent metadata contains an invalid file size.".to_string());
                };
                if *size < 0 {
                    return Err("Torrent metadata contains a negative file size.".to_string());
                }
                total
                    .checked_add(*size as u64)
                    .ok_or_else(|| "Torrent metadata file sizes overflow.".to_string())
            })?
        }
    };
    Ok((name, size))
}

fn probe_aria2_magnet_metadata(source: String, enable_dht: bool) -> Result<Value, String> {
    if !is_valid_magnet_source(&source) {
        return Err("Enter a valid magnet link with an xt parameter.".to_string());
    }

    let metadata_dir =
        std::env::temp_dir().join(format!("viddl-magnet-metadata-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&metadata_dir).map_err(|error| {
        format!("Could not prepare temporary torrent metadata storage: {error}")
    })?;

    let result = (|| {
        let mut command = Command::new(aria2c_path());
        #[cfg(target_os = "windows")]
        command.creation_flags(0x08000000);
        command
            .arg("--enable-color=false")
            .arg("--console-log-level=error")
            .arg("--log-level=error")
            .arg("--bt-metadata-only=true")
            .arg("--bt-save-metadata=true")
            .arg(format!("--enable-dht={enable_dht}"))
            .arg("--seed-time=0")
            .arg("--timeout=15")
            .arg("--dir")
            .arg(&metadata_dir)
            .arg("--")
            .arg(&source)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = command.spawn().map_err(|error| {
            format!("Unable to start aria2c for magnet metadata lookup: {error}")
        })?;
        let started_at = Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {}
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("Unable to monitor aria2c metadata lookup: {error}"));
                }
            }
            if started_at.elapsed() >= Duration::from_secs(60) {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Timed out while fetching magnet metadata.".to_string());
            }
            thread::sleep(Duration::from_millis(150));
        };
        if !status.success() {
            return Err(format!(
                "aria2c could not fetch magnet metadata (exit status {status}). Check the link and peer availability."
            ));
        }

        let mut metadata_file = None;
        for entry in fs::read_dir(&metadata_dir)
            .map_err(|error| format!("Could not read fetched torrent metadata: {error}"))?
        {
            let entry = entry
                .map_err(|error| format!("Could not inspect fetched torrent metadata: {error}"))?;
            let path = entry.path();
            if path
                .extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| extension.eq_ignore_ascii_case("torrent"))
            {
                metadata_file = Some(path);
                break;
            }
        }
        let metadata_file = metadata_file
            .ok_or_else(|| "aria2c completed without saving torrent metadata.".to_string())?;
        let metadata_size = fs::metadata(&metadata_file)
            .map_err(|error| format!("Could not inspect fetched torrent metadata: {error}"))?
            .len();
        if metadata_size > 32 * 1024 * 1024 {
            return Err("Fetched torrent metadata is larger than the supported limit.".to_string());
        }
        let metadata = fs::read(&metadata_file)
            .map_err(|error| format!("Could not read fetched torrent metadata: {error}"))?;
        let (name, size) = parse_torrent_metadata(&metadata)?;
        Ok(json!({ "name": name, "size": size }))
    })();

    if let Err(error) = fs::remove_dir_all(&metadata_dir) {
        eprintln!(
            "Could not remove temporary magnet metadata directory {}: {error}",
            metadata_dir.display()
        );
    }
    result
}

#[tauri::command]
pub async fn probe_aria2_magnet(source: String, enable_dht: bool) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || probe_aria2_magnet_metadata(source, enable_dht))
        .await
        .map_err(|error| error.to_string())?
}

fn resolve_source(source: &str) -> Result<String, String> {
    if source
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("magnet:"))
    {
        return if is_valid_magnet_source(source) {
            Ok(source.to_string())
        } else {
            Err("Enter a valid magnet link with an xt parameter.".to_string())
        };
    }
    let path = Path::new(source);
    if path.is_file() {
        let extension = path
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if extension == "torrent" {
            return Ok(source.to_string());
        }
        if extension == "magnet" {
            let contents = std::fs::read_to_string(path)
                .map_err(|error| format!("Unable to read magnet link file: {error}"))?;
            let magnet = contents
                .lines()
                .map(str::trim)
                .find(|line| {
                    line.get(..7)
                        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("magnet:"))
                })
                .ok_or("The dropped file does not contain a magnet link.")?;
            if magnet.chars().any(char::is_control) {
                return Err("The magnet link contains invalid characters.".to_string());
            }
            return Ok(magnet.to_string());
        }
        return Err("Drop a .torrent or .magnet file.".to_string());
    }
    if is_http_url(source) {
        return Ok(source.to_string());
    }
    Err("Use an HTTP, HTTPS, or FTP URL, or drop a torrent/magnet link.".to_string())
}

fn is_torrent_source(source: &str) -> bool {
    if source
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("magnet:"))
    {
        return true;
    }
    if is_http_url(source) {
        return false;
    }
    Path::new(source)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("torrent"))
}

fn torrent_output_directory(output_dir: &Path, file_paths: &[String]) -> PathBuf {
    let base = fs::canonicalize(output_dir).unwrap_or_else(|_| output_dir.to_path_buf());
    let mut shared_top_level = None;
    for file_path in file_paths {
        let path = fs::canonicalize(file_path).unwrap_or_else(|_| PathBuf::from(file_path));
        let Ok(relative) = path.strip_prefix(&base) else {
            return base;
        };
        let Some(std::path::Component::Normal(top_level)) = relative.components().next() else {
            return base;
        };
        if shared_top_level
            .as_ref()
            .is_some_and(|shared: &std::ffi::OsString| shared != top_level)
        {
            return base;
        }
        shared_top_level.get_or_insert_with(|| top_level.to_os_string());
    }

    let Some(top_level) = shared_top_level else {
        return base;
    };
    let candidate = base.join(top_level);
    if candidate.is_dir() {
        candidate
    } else {
        base
    }
}

fn valid_output_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name
            .chars()
            .any(|character| character.is_control() || r#"<>:"/\|?*"#.contains(character))
}

fn read_progress_lines<R: Read + Send + 'static>(mut reader: R, sender: mpsc::Sender<String>) {
    thread::spawn(move || {
        let mut buffered = Vec::new();
        let mut bytes = [0; 4096];
        loop {
            let count = match reader.read(&mut bytes) {
                Ok(0) | Err(_) => break,
                Ok(count) => count,
            };
            for byte in &bytes[..count] {
                if *byte == b'\n' || *byte == b'\r' {
                    if !buffered.is_empty() {
                        let line = String::from_utf8_lossy(&buffered).trim().to_string();
                        if !line.is_empty() && sender.send(line).is_err() {
                            return;
                        }
                        buffered.clear();
                    }
                } else {
                    buffered.push(*byte);
                }
            }
        }
        if !buffered.is_empty() {
            let _ = sender.send(String::from_utf8_lossy(&buffered).trim().to_string());
        }
    });
}

fn progress_percent(line: &str) -> Option<f64> {
    let percent_end = line.find("%)")?;
    let percent_start = line[..percent_end].rfind('(')? + 1;
    line[percent_start..percent_end].trim().parse::<f64>().ok()
}

fn progress_value<'a>(line: &'a str, marker: &str) -> Option<&'a str> {
    let value = line[line.find(marker)? + marker.len()..]
        .split_whitespace()
        .next()?
        .trim_end_matches(']');
    (!value.is_empty() && value != "--").then_some(value)
}

fn progress_speed(line: &str) -> Option<&str> {
    progress_value(line, "DL:")
}

fn progress_count(line: &str, marker: &str) -> Option<u32> {
    progress_value(line, marker)?.parse().ok()
}

fn progress_eta(line: &str) -> Option<&str> {
    progress_value(line, "ETA:")
}

fn progress_bytes(line: &str) -> Option<(u64, u64)> {
    let percent_start = line.find('(')?;
    let progress = line[..percent_start].split_whitespace().last()?;
    let (downloaded, total) = progress.split_once('/')?;
    Some((parse_size(downloaded)?, parse_size(total)?))
}

fn parse_size(value: &str) -> Option<u64> {
    let split = value.find(|character: char| !character.is_ascii_digit() && character != '.')?;
    let amount = value[..split].parse::<f64>().ok()?;
    let unit = value[split..].trim().to_ascii_lowercase();
    let multiplier = match unit.as_str() {
        "b" => 1.0,
        "kib" | "ki" => 1024.0,
        "mib" | "mi" => 1024.0_f64.powi(2),
        "gib" | "gi" => 1024.0_f64.powi(3),
        "tib" | "ti" => 1024.0_f64.powi(4),
        "kb" | "k" => 1000.0,
        "mb" | "m" => 1000.0_f64.powi(2),
        "gb" | "g" => 1000.0_f64.powi(3),
        "tb" | "t" => 1000.0_f64.powi(4),
        _ => return None,
    };
    let bytes = amount * multiplier;
    (bytes.is_finite() && bytes >= 0.0 && bytes <= u64::MAX as f64).then_some(bytes as u64)
}

fn progress_file_path(line: &str) -> Option<String> {
    let value = line.trim().strip_prefix("FILE:")?.trim();
    let path = value
        .rsplit_once(" (")
        .and_then(|(path, suffix)| {
            suffix
                .strip_suffix("more)")
                .and_then(|count| count.parse::<u32>().ok())
                .map(|_| path)
        })
        .unwrap_or(value);
    let path = path.trim().trim_matches('"');
    (!path.is_empty()).then(|| path.to_string())
}

fn has_progress_fields(line: &str) -> bool {
    progress_bytes(line).is_some()
        || progress_percent(line).is_some()
        || progress_speed(line).is_some()
        || progress_count(line, "CN:").is_some()
        || progress_count(line, "SD:").is_some()
        || progress_value(line, "UP:").is_some()
        || progress_eta(line).is_some()
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn run_aria2_download(
    job_id: String,
    source: String,
    output_dir: String,
    output_name: String,
    speed_limit_kib: u32,
    connections: u8,
    split: u8,
    max_tries: u8,
    retry_wait: u8,
    min_split_size_mib: u16,
    upload_limit_kib: u32,
    file_allocation: String,
    check_integrity: bool,
    enable_dht: bool,
    disable_ipv6: bool,
    app_handle: tauri::AppHandle,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if job_id.is_empty() || job_id.chars().any(char::is_control) {
            return Err("Download job identifier is invalid.".to_string());
        }
        let _active_job = ActiveAria2JobGuard::register(job_id.clone())?;
        let source = resolve_source(&source)?;
        if connections == 0 || connections > 16 || split == 0 || split > 16 {
            return Err("Connections and segments must be between 1 and 16.".to_string());
        }
        if speed_limit_kib > 100_000 {
            return Err("Maximum download speed must be between 0 and 100000 KiB/s.".to_string());
        }
        if max_tries == 0 || max_tries > 10 || retry_wait > 60 {
            return Err("Retry attempts must be 1–10 and retry wait 0–60 seconds.".to_string());
        }
        if min_split_size_mib == 0 || min_split_size_mib > 1024 || upload_limit_kib > 100_000 {
            return Err("Minimum segment size must be 1–1024 MiB and upload limit 0–100000 KiB/s.".to_string());
        }
        if !matches!(file_allocation.as_str(), "none" | "prealloc" | "trunc") {
            return Err("Choose a supported file allocation method.".to_string());
        }
        if !output_name.is_empty() && !valid_output_name(&output_name) {
            return Err("File name cannot contain path separators or reserved characters.".to_string());
        }

        let output_dir = if output_dir.trim().is_empty() {
            default_download_dir()
        } else {
            output_dir
        };
        let directory = Path::new(&output_dir);
        if !directory.is_dir() {
            return Err("Choose an existing download folder.".to_string());
        }

        aria2_job_files()
            .lock()
            .map_err(|error| format!("Could not track aria2 output paths: {error}"))?
            .insert(job_id.clone(), Vec::new());

        let _activity = crate::io_stats::EngineActivity::new();
        let mut download_activity = crate::io_stats::Aria2DownloadActivity::new();
        let mut command = Command::new(aria2c_path());
        #[cfg(target_os = "windows")]
        command.creation_flags(0x08000000);
        command
            .arg("--enable-color=false")
            .arg("--summary-interval=1")
            .arg("--console-log-level=notice")
            .arg("--show-console-readout=true")
            .arg("--download-result=full")
            .arg("--log=-")
            .arg("--log-level=notice")
            .arg("--seed-time=0")
            .arg("--seed-ratio=0")
            .arg(format!("--file-allocation={file_allocation}"))
            .arg(format!("--min-split-size={min_split_size_mib}M"))
            .arg(format!("--enable-dht={enable_dht}"))
            .arg("--max-connection-per-server")
            .arg(connections.to_string())
            .arg("--split")
            .arg(split.to_string())
            .arg("--max-tries")
            .arg(max_tries.to_string())
            .arg("--retry-wait")
            .arg(retry_wait.to_string())
            .arg("--dir")
            .arg(directory)
            .arg("--continue=true")
            .arg(format!("--check-integrity={check_integrity}"));
        if disable_ipv6 {
            command.arg("--disable-ipv6=true");
        }
        if upload_limit_kib > 0 {
            command.arg("--max-overall-upload-limit").arg(format!("{upload_limit_kib}K"));
        }
        if speed_limit_kib > 0 {
            command
                .arg("--max-overall-download-limit")
                .arg(format!("{speed_limit_kib}K"));
        }
        let torrent_source = is_torrent_source(&source);
        if !output_name.is_empty() && !torrent_source {
            command.arg("--out").arg(&output_name);
        }
        command
            .arg("--")
            .arg(&source)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command
            .spawn()
            .map_err(|error| format!("Unable to start aria2c. Install or select aria2c in Preferences > Dependencies. {error}"))?;
        match aria2_process_ids().lock() {
            Ok(mut pids) => {
                pids.insert(job_id.clone(), child.id());
            }
            Err(error) => {
                let _ = child.kill();
                return Err(format!("Could not track the aria2 process: {error}"));
            }
        }
        let cancel_requested = aria2_cancel_requests()
            .lock()
            .map_err(|error| format!("Could not check aria2 cancellation state: {error}"))?
            .contains(&job_id);
        if cancel_requested {
            preserve_cancelled_aria2_files(&job_id)?;
            crate::args::kill_pid(child.id())?;
            let _ = child.wait();
            let _ = app_handle.emit(
                "aria2-progress",
                json!({ "jobId": job_id, "status": "cancelled" }),
            );
            return Ok("cancelled".to_string());
        }
        if let Err(error) = download_activity.set_pid(child.id()) {
            let _ = child.kill();
            return Err(error);
        }
        let _pid_tracking = crate::io_stats::EnginePidGuard::new(child.id());
        let stdout = child.stdout.take().ok_or("Unable to read aria2 output.")?;
        let stderr = child.stderr.take().ok_or("Unable to read aria2 output.")?;
        let (sender, receiver) = mpsc::channel();
        read_progress_lines(stdout, sender.clone());
        read_progress_lines(stderr, sender);

        let _ = app_handle.emit(
            "aria2-progress",
            json!({ "jobId": job_id, "status": "starting", "source": source }),
        );
        let mut recent = VecDeque::new();
        let mut last_file_path = None;
        let mut torrent_file_paths = Vec::new();
        let mut exit_status = None;
        let status = loop {
            match receiver.recv_timeout(Duration::from_millis(150)) {
                Ok(line) => {
                    let _ = app_handle.emit(
                        "aria2-output",
                        json!({ "jobId": job_id, "line": line }),
                    );
                    if recent.len() >= 12 {
                        recent.pop_front();
                    }
                    recent.push_back(line.clone());
                    if let Some(path) = progress_file_path(&line) {
                        track_aria2_job_file(&job_id, path.clone())?;
                        if torrent_source {
                            torrent_file_paths.push(path.clone());
                        }
                        last_file_path = Some(path);
                    }
                    let bytes = progress_bytes(&line);
                    let percent = progress_percent(&line);
                    let speed = progress_speed(&line);
                    let connections = progress_count(&line, "CN:");
                    let seeders = progress_count(&line, "SD:");
                    let upload_speed = progress_value(&line, "UP:");
                    let eta = progress_eta(&line);
                    if has_progress_fields(&line) {
                        let _ = app_handle.emit(
                            "aria2-progress",
                            json!({
                                "jobId": job_id,
                                "status": "processing",
                                "percent": percent,
                                "downloadedBytes": bytes.map(|(downloaded, _)| downloaded),
                                "totalBytes": bytes.map(|(_, total)| total),
                                "speed": speed,
                                "connections": connections,
                                "seeders": seeders,
                                "uploadSpeed": upload_speed,
                                "eta": eta
                            }),
                        );
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    if exit_status.is_none() {
                        exit_status = child
                            .try_wait()
                            .map_err(|error| format!("Unable to monitor aria2c: {error}"))?;
                    }
                }
                Err(RecvTimeoutError::Disconnected) => {
                    break match exit_status {
                        Some(status) => status,
                        None => child
                            .wait()
                            .map_err(|error| format!("Unable to wait for aria2c: {error}"))?,
                    };
                }
            }
        };

        if let Ok(mut pids) = aria2_process_ids().lock() {
            pids.remove(&job_id);
        }
        let cancelled = aria2_cancel_requests()
            .lock()
            .map_err(|error| format!("Could not check aria2 cancellation state: {error}"))?
            .remove(&job_id);
        if cancelled {
            preserve_cancelled_aria2_files(&job_id)?;
            let _ = app_handle.emit(
                "aria2-progress",
                json!({ "jobId": job_id, "status": "cancelled" }),
            );
            return Ok("cancelled".to_string());
        }
        let paused = aria2_pause_requests()
            .lock()
            .map_err(|error| format!("Could not check aria2 pause state: {error}"))?
            .remove(&job_id);
        if paused {
            let _ = app_handle.emit(
                "aria2-progress",
                json!({ "jobId": job_id, "status": "paused" }),
            );
            return Ok("paused".to_string());
        }
        if !status.success() {
            let error = if recent.is_empty() {
                format!("aria2c exited with status {status}.")
            } else {
                recent.into_iter().collect::<Vec<_>>().join("\n")
            };
            let _ = app_handle.emit(
                "aria2-progress",
                json!({ "jobId": job_id, "status": "error", "detail": error }),
            );
            return Err(error);
        }
        let result = if torrent_source {
            let folder = torrent_output_directory(directory, &torrent_file_paths);
            fs::canonicalize(&folder)
                .unwrap_or(folder)
                .to_string_lossy()
                .into_owned()
        } else if output_name.is_empty() {
            last_file_path
                .and_then(|path| std::fs::canonicalize(path).ok())
                .filter(|path| path.is_file())
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_default()
        } else {
            directory.join(output_name).to_string_lossy().to_string()
        };
        let _ = app_handle.emit(
            "aria2-progress",
            json!({ "jobId": job_id, "status": "completed", "percent": 100, "result": result }),
        );
        Ok(result)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::{
        active_aria2_jobs, filename_from_content_disposition, filename_from_url,
        has_progress_fields, is_http_url, is_torrent_source, is_valid_magnet_source,
        parse_torrent_metadata, progress_bytes, progress_count, progress_eta, progress_file_path,
        progress_percent, progress_speed, progress_value, safe_filename, torrent_output_directory,
        ActiveAria2JobGuard,
    };
    use std::fs;

    #[test]
    fn validates_aria2_url_schemes_and_controls() {
        assert!(is_http_url("https://example.com/archive.zip"));
        assert!(is_http_url("ftp://example.com/archive.zip"));
        assert!(!is_http_url("https:archive.zip"));
        assert!(!is_http_url("https:///archive.zip"));
        assert!(!is_http_url("file:///C:/archive.zip"));
        assert!(!is_http_url("https://example.com/\n--help"));
    }

    #[test]
    fn sanitizes_untrusted_download_names() {
        assert_eq!(
            filename_from_content_disposition("attachment; filename=\"bad:name.zip\""),
            Some("bad_name.zip".to_string())
        );
        assert_eq!(
            filename_from_url("https://example.com/path/archive.zip?token=secret"),
            Some("archive.zip".to_string())
        );
        assert_eq!(safe_filename(".."), None);
    }

    #[test]
    fn parses_aria2_progress_readout() {
        let line = "[#abc123 4.0MiB/10MiB(40%) CN:8 SD:11 DL:1.2MiB UP:3KiB ETA:5s]";
        assert_eq!(progress_percent(line), Some(40.0));
        assert_eq!(progress_speed(line), Some("1.2MiB"));
        assert_eq!(progress_value(line, "UP:"), Some("3KiB"));
        assert_eq!(progress_count(line, "CN:"), Some(8));
        assert_eq!(progress_count(line, "SD:"), Some(11));
        assert_eq!(progress_eta(line), Some("5s"));
        assert_eq!(progress_bytes(line), Some((4_194_304, 10_485_760)));
        assert_eq!(
            progress_bytes("[#abc123 512KiB/2MiB(25%) CN:4 DL:128KiB ETA:1m]"),
            Some((524_288, 2_097_152))
        );
    }

    #[test]
    fn parses_torrent_file_paths_from_summary_lines() {
        assert_eq!(
            progress_file_path("FILE: D://downloads/movie/video.mp4 (6more)"),
            Some("D://downloads/movie/video.mp4".to_string())
        );
        assert_eq!(
            progress_file_path("FILE: \"D://downloads/archive.zip\""),
            Some("D://downloads/archive.zip".to_string())
        );
        assert_eq!(
            progress_file_path("*** Download Progress Summary as of now ***"),
            None
        );
    }

    #[test]
    fn parses_single_and_multi_file_torrent_metadata() {
        let single = b"d4:infod4:name5:Movie6:lengthi42eee";
        assert_eq!(
            parse_torrent_metadata(single).unwrap(),
            ("Movie".to_string(), 42)
        );

        let multi = b"d4:infod4:name5:Movie5:filesld6:lengthi12eed6:lengthi30eeeee";
        assert_eq!(
            parse_torrent_metadata(multi).unwrap(),
            ("Movie".to_string(), 42)
        );
        assert!(parse_torrent_metadata(b"d4:infod4:name5:Movie6:lengthi-1eee").is_err());
    }

    #[test]
    fn identifies_torrent_sources() {
        assert!(is_torrent_source("magnet:?xt=urn:btih:abc"));
        assert!(is_torrent_source(r"C:\Downloads\movie.torrent"));
        assert!(!is_torrent_source("https://example.com/movie.torrent"));
        assert!(!is_torrent_source("https://example.com/movie.mp4"));
    }

    #[test]
    fn validates_magnet_topic_and_allows_encoded_display_names() {
        assert!(is_valid_magnet_source(
            "magnet:?xt=urn:btih:0123456789012345678901234567890123456789&dn=A%20Movie"
        ));
        assert!(!is_valid_magnet_source("magnet:?dn=missing-topic"));
        assert!(!is_valid_magnet_source("magnet:?xt=urn:btih:abc%20def"));
    }

    #[test]
    fn selects_the_torrent_root_folder_for_history() {
        let root =
            std::env::temp_dir().join(format!("aria2-torrent-path-{}", uuid::Uuid::new_v4()));
        let torrent_root = root.join("Movie.Release");
        fs::create_dir_all(torrent_root.join("Subs")).unwrap();
        let video = torrent_root.join("movie.mkv");
        let subtitle = torrent_root.join("Subs").join("movie.srt");
        fs::write(&video, b"").unwrap();
        fs::write(&subtitle, b"").unwrap();

        let result = torrent_output_directory(
            &root,
            &[
                video.to_string_lossy().into_owned(),
                subtitle.to_string_lossy().into_owned(),
            ],
        );
        assert_eq!(result, fs::canonicalize(&torrent_root).unwrap());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn ignores_summary_and_separator_lines_as_progress() {
        assert!(!has_progress_fields(
            "*** Download Progress Summary as of Fri Dec 04 22:35:47 2026 ***"
        ));
        assert!(!has_progress_fields(
            "==============================================================================="
        ));
        assert!(has_progress_fields(
            "[#abc123 4.0MiB/10MiB(40%) CN:8 DL:1.2MiB ETA:5s]"
        ));
    }

    #[test]
    fn tracks_active_aria2_jobs_until_the_download_finishes() {
        let job_id = uuid::Uuid::new_v4().to_string();
        let guard = ActiveAria2JobGuard::register(job_id.clone()).unwrap();

        assert!(active_aria2_jobs().lock().unwrap().contains(&job_id));

        drop(guard);
        assert!(!active_aria2_jobs().lock().unwrap().contains(&job_id));
    }
}
