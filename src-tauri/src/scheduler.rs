use serde::{Deserialize, Serialize};
#[cfg(target_os = "windows")]
use std::ffi::c_void;
#[cfg(not(any(target_os = "windows", target_os = "linux")))]
use std::sync::OnceLock;
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Emitter, Manager, State};

const JOBS_FILE: &str = "scheduled_downloads.json";
#[cfg(target_os = "windows")]
const STORE_MUTEX_NAME: &str = "Local\\VidDlScheduledDownloadsStore";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledDownload {
    pub id: String,
    pub url: String,
    pub format: String,
    pub title: String,
    #[serde(default)]
    pub format_label: String,
    #[serde(default)]
    pub quality_label: String,
    pub size_bytes: u64,
    pub scheduled_at: String,
    pub direct: bool,
    pub speed_limit: Option<String>,
    pub command_args: Vec<String>,
    #[serde(default = "scheduled_status")]
    pub status: String,
    #[serde(default)]
    pub result: String,
    #[serde(default)]
    pub process_id: Option<u32>,
    #[serde(default)]
    pub download_id: Option<String>,
}

fn scheduled_status() -> String {
    "scheduled".into()
}

#[derive(Clone, Default)]
pub struct PendingScheduledJobs(pub Arc<Mutex<Vec<String>>>);

async fn run_on_blocking_thread<T, F>(operation: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|error| format!("Scheduled-download operation failed: {error}"))?
}

fn app_data_dir() -> Result<PathBuf, String> {
    let folder = dirs::data_dir()
        .ok_or_else(|| "Could not determine the application data directory.".to_string())?
        .join("Vid-dl");
    fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    Ok(folder)
}

fn jobs_path() -> Result<PathBuf, String> {
    Ok(app_data_dir()?.join(JOBS_FILE))
}

#[cfg(target_os = "windows")]
struct NamedMutexGuard(isize);

#[cfg(target_os = "windows")]
impl Drop for NamedMutexGuard {
    fn drop(&mut self) {
        unsafe {
            ReleaseMutex(self.0);
            CloseHandle(self.0);
        }
    }
}

#[cfg(target_os = "linux")]
struct FileMutexGuard(fs::File);

#[cfg(target_os = "linux")]
impl Drop for FileMutexGuard {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        unsafe {
            libc::flock(self.0.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

#[cfg(target_os = "windows")]
#[link(name = "Kernel32")]
extern "system" {
    fn CreateMutexW(attributes: *const c_void, initial_owner: i32, name: *const u16) -> isize;
    fn WaitForSingleObject(handle: isize, milliseconds: u32) -> u32;
    fn ReleaseMutex(handle: isize) -> i32;
    fn CloseHandle(handle: isize) -> i32;
    fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    fn GetLocalTime(system_time: *mut WindowsSystemTime);
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct WindowsSystemTime {
    year: u16,
    month: u16,
    day_of_week: u16,
    day: u16,
    hour: u16,
    minute: u16,
    second: u16,
    milliseconds: u16,
}

#[cfg(target_os = "windows")]
fn acquire_store_mutex() -> Result<NamedMutexGuard, String> {
    let name = STORE_MUTEX_NAME
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
    if handle == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    match unsafe { WaitForSingleObject(handle, u32::MAX) } {
        0 | 0x80 => Ok(NamedMutexGuard(handle)),
        _ => {
            let error = std::io::Error::last_os_error().to_string();
            unsafe {
                CloseHandle(handle);
            }
            Err(format!(
                "Could not lock scheduled-download storage: {error}"
            ))
        }
    }
}

#[cfg(target_os = "windows")]
fn with_store_lock<T>(action: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let _guard = acquire_store_mutex()?;
    action()
}

#[cfg(target_os = "linux")]
fn with_store_lock<T>(action: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    use std::os::fd::AsRawFd;

    let lock_path = app_data_dir()?.join("scheduled_downloads.lock");
    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(lock_path)
        .map_err(|error| format!("Could not open scheduled-download storage lock: {error}"))?;
    if unsafe { libc::flock(lock_file.as_raw_fd(), libc::LOCK_EX) } != 0 {
        return Err(format!(
            "Could not lock scheduled-download storage: {}",
            std::io::Error::last_os_error()
        ));
    }
    let _guard = FileMutexGuard(lock_file);
    action()
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn with_store_lock<T>(action: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    static STORE_MUTEX: OnceLock<Mutex<()>> = OnceLock::new();
    let _guard = STORE_MUTEX
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|error| format!("Could not lock scheduled-download storage: {error}"))?;
    action()
}

#[cfg(target_os = "windows")]
fn replace_store_file(temp_path: &Path, path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    let temp = temp_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let target = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    if unsafe { MoveFileExW(temp.as_ptr(), target.as_ptr(), 0x1 | 0x8) } == 0 {
        Err(std::io::Error::last_os_error().to_string())
    } else {
        Ok(())
    }
}

#[cfg(not(target_os = "windows"))]
fn replace_store_file(temp_path: &Path, path: &Path) -> Result<(), String> {
    fs::rename(temp_path, path).map_err(|error| error.to_string())
}

fn read_jobs() -> Result<Vec<ScheduledDownload>, String> {
    let path = jobs_path()?;
    match fs::read(&path) {
        Ok(contents) => serde_json::from_slice(&contents)
            .map_err(|error| format!("Could not read scheduled downloads: {error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(format!("Could not read scheduled downloads: {error}")),
    }
}

fn write_jobs(jobs: &[ScheduledDownload]) -> Result<(), String> {
    let path = jobs_path()?;
    let temp_path =
        path.with_file_name(format!("scheduled_downloads-{}.tmp", uuid::Uuid::new_v4()));
    let contents = serde_json::to_vec_pretty(jobs)
        .map_err(|error| format!("Could not serialize scheduled downloads: {error}"))?;
    fs::write(&temp_path, contents).map_err(|error| error.to_string())?;
    replace_store_file(&temp_path, &path).map_err(|error| {
        let _ = fs::remove_file(&temp_path);
        error.to_string()
    })
}

fn validate_job(job: &ScheduledDownload) -> Result<(), String> {
    if uuid::Uuid::parse_str(&job.id).is_err() {
        return Err("The scheduled download ID is invalid.".into());
    }
    if job.url.len() > 32768 || !(job.url.starts_with("https://") || job.url.starts_with("http://"))
    {
        return Err("Enter a valid HTTP or HTTPS video URL.".into());
    }
    if job.format.is_empty() || job.format.len() > 512 {
        return Err("Select a valid download format.".into());
    }
    if job.command_args.is_empty()
        || job.command_args.len() > 512
        || job.command_args.iter().any(|arg| arg.len() > 32768)
    {
        return Err("The saved yt-dlp arguments are invalid.".into());
    }
    if job.scheduled_at.len() != 19
        || !job
            .scheduled_at
            .bytes()
            .enumerate()
            .all(|(index, byte)| match index {
                4 | 7 => byte == b'-',
                10 => byte == b'T',
                13 | 16 => byte == b':',
                _ => byte.is_ascii_digit(),
            })
    {
        return Err("The scheduled date and time are invalid.".into());
    }
    if !valid_local_datetime(&job.scheduled_at) {
        return Err("The scheduled date and time are not a valid local time.".into());
    }
    if !is_future_local_datetime(&job.scheduled_at) {
        return Err("The scheduled date and time must be in the future.".into());
    }
    Ok(())
}

fn valid_local_datetime(value: &str) -> bool {
    let parts: Vec<&str> = value.split(['-', 'T', ':']).collect();
    if parts.len() != 6 {
        return false;
    }
    let parsed: Option<Vec<u32>> = parts.iter().map(|part| part.parse().ok()).collect();
    let Some(numbers) = parsed else {
        return false;
    };
    let year = numbers[0];
    let month = numbers[1];
    let day = numbers[2];
    let hour = numbers[3];
    let minute = numbers[4];
    let second = numbers[5];
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&day) && hour < 24 && minute < 60 && second < 60
}

#[cfg(target_os = "windows")]
fn is_future_local_datetime(value: &str) -> bool {
    let parts: Vec<u16> = value
        .split(['-', 'T', ':'])
        .filter_map(|part| part.parse().ok())
        .collect();
    if parts.len() != 6 {
        return false;
    }
    let scheduled = (parts[0], parts[1], parts[2], parts[3], parts[4], parts[5]);
    let mut now = WindowsSystemTime {
        year: 0,
        month: 0,
        day_of_week: 0,
        day: 0,
        hour: 0,
        minute: 0,
        second: 0,
        milliseconds: 0,
    };
    unsafe {
        GetLocalTime(&mut now);
    }
    scheduled
        > (
            now.year, now.month, now.day, now.hour, now.minute, now.second,
        )
}

#[cfg(not(target_os = "windows"))]
fn is_future_local_datetime(value: &str) -> bool {
    chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S")
        .is_ok_and(|scheduled| scheduled > chrono::Local::now().naive_local())
}

#[cfg(target_os = "windows")]
fn task_name(id: &str) -> String {
    format!("\\Vid-dl-{id}")
}

#[cfg(target_os = "windows")]
fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(target_os = "windows")]
fn quote_windows_argument(argument: &str) -> String {
    let mut quoted = String::from("\"");
    let mut backslashes = 0;
    for character in argument.chars() {
        match character {
            '\\' => backslashes += 1,
            '"' => {
                quoted.push_str(&"\\".repeat(backslashes * 2 + 1));
                quoted.push('"');
                backslashes = 0;
            }
            _ => {
                quoted.push_str(&"\\".repeat(backslashes));
                quoted.push(character);
                backslashes = 0;
            }
        }
    }
    quoted.push_str(&"\\".repeat(backslashes * 2));
    quoted.push('"');
    quoted
}

#[cfg(target_os = "windows")]
fn scheduled_task_xml(job: &ScheduledDownload) -> Result<String, String> {
    let executable = std::env::current_exe()
        .map_err(|error| format!("Could not resolve the Vid-dl executable: {error}"))?;
    let working_directory = executable
        .parent()
        .ok_or_else(|| "Could not resolve the Vid-dl executable directory.".to_string())?;
    let action_args = if job.direct {
        vec!["--direct-scheduled-job".to_string(), job.id.clone()]
    } else {
        vec!["--scheduled-job".to_string(), job.id.clone()]
    };
    let arguments = action_args
        .iter()
        .map(|argument| quote_windows_argument(argument))
        .collect::<Vec<_>>()
        .join(" ");
    let user = current_windows_user()?;

    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Vid-dl scheduled download {id}</Description></RegistrationInfo>
  <Triggers><TimeTrigger><StartBoundary>{scheduled_at}</StartBoundary><Enabled>true</Enabled></TimeTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>{user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <WakeToRun>true</WakeToRun>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author"><Exec>
    <Command>{command}</Command>
    <Arguments>{arguments}</Arguments>
    <WorkingDirectory>{working_directory}</WorkingDirectory>
  </Exec></Actions>
</Task>"#,
        id = xml_escape(&job.id),
        scheduled_at = xml_escape(&job.scheduled_at),
        user = xml_escape(&user),
        command = xml_escape(&executable.to_string_lossy()),
        arguments = xml_escape(&arguments),
        working_directory = xml_escape(&working_directory.to_string_lossy()),
    ))
}

#[cfg(target_os = "windows")]
fn current_windows_user() -> Result<String, String> {
    let username = std::env::var("USERNAME")
        .map_err(|error| format!("Could not determine the current Windows user: {error}"))?;
    let domain = std::env::var("USERDOMAIN").unwrap_or_default();
    if domain.is_empty() {
        Ok(username)
    } else {
        Ok(format!("{domain}\\{username}"))
    }
}

#[cfg(target_os = "windows")]
fn run_schtasks(arguments: &[String]) -> Result<(), String> {
    let mut command = Command::new("schtasks.exe");
    command
        .args(arguments)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command
        .output()
        .map_err(|error| format!("Could not run Windows Task Scheduler: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let details = String::from_utf8_lossy(&output.stderr);
    let details = if details.trim().is_empty() {
        String::from_utf8_lossy(&output.stdout)
    } else {
        details
    };
    Err(format!(
        "Windows Task Scheduler rejected the request: {}",
        details.trim()
    ))
}

fn register_task(job: &ScheduledDownload) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        return register_systemd_task(job);
    }
    #[cfg(target_os = "windows")]
    {
        let xml = scheduled_task_xml(job)?;
        let temp_path = app_data_dir()?.join(format!("task-{}.xml", job.id));
        let contents = std::iter::once(0xff)
            .chain(std::iter::once(0xfe))
            .chain(xml.encode_utf16().flat_map(u16::to_le_bytes))
            .collect::<Vec<_>>();
        fs::write(&temp_path, contents)
            .map_err(|error| format!("Could not prepare the Windows task: {error}"))?;
        let result = run_schtasks(&[
            "/Create".into(),
            "/TN".into(),
            task_name(&job.id),
            "/XML".into(),
            temp_path.to_string_lossy().into_owned(),
            "/F".into(),
        ]);
        let cleanup_result = fs::remove_file(&temp_path);
        if let Err(error) = cleanup_result {
            if error.kind() != std::io::ErrorKind::NotFound {
                eprintln!("Could not remove temporary scheduled-task XML: {error}");
            }
        }
        result
    }
}

fn delete_task(id: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        return delete_systemd_task(id);
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = id;
        return Err("Scheduled downloads are not supported on this platform.".into());
    }

    #[cfg(target_os = "windows")]
    {
        let task = task_name(id);
        if let Err(error) = run_schtasks(&["/Query".into(), "/TN".into(), task.clone()]) {
            let lower = error.to_lowercase();
            if lower.contains("cannot find") || lower.contains("does not exist") {
                return Ok(());
            }
            return Err(error);
        }
        run_schtasks(&["/Delete".into(), "/TN".into(), task, "/F".into()])
    }
}

#[cfg(target_os = "linux")]
fn systemd_unit_dir() -> Result<PathBuf, String> {
    dirs::config_dir()
        .map(|path| path.join("systemd").join("user"))
        .ok_or_else(|| "Could not determine the user configuration directory.".into())
}

#[cfg(target_os = "linux")]
fn systemd_unit_name(id: &str) -> Result<String, String> {
    if uuid::Uuid::parse_str(id).is_err() {
        return Err("The scheduled download ID is invalid.".into());
    }
    Ok(format!("vid-dl-{id}"))
}

#[cfg(target_os = "linux")]
fn systemd_quote(value: &str) -> Result<String, String> {
    if value.chars().any(char::is_control) {
        return Err("A path contains characters unsupported by systemd units.".into());
    }
    Ok(format!(
        "\"{}\"",
        value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('$', "$$")
            .replace('%', "%%")
    ))
}

#[cfg(target_os = "linux")]
fn run_systemctl(arguments: &[&str]) -> Result<(), String> {
    let output = Command::new("systemctl")
        .arg("--user")
        .args(arguments)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|error| format!("Could not run systemctl --user: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let details = String::from_utf8_lossy(&output.stderr);
    let details = if details.trim().is_empty() {
        String::from_utf8_lossy(&output.stdout)
    } else {
        details
    };
    Err(format!(
        "systemd user service rejected the request: {}",
        details.trim()
    ))
}

#[cfg(target_os = "linux")]
fn register_systemd_task(job: &ScheduledDownload) -> Result<(), String> {
    let executable = crate::app_executable_path()?;
    let working_directory = executable
        .parent()
        .ok_or_else(|| "Could not resolve the Vid-dl executable directory.".to_string())?;
    let unit_dir = systemd_unit_dir()?;
    let unit = systemd_unit_name(&job.id)?;
    let service_path = unit_dir.join(format!("{unit}.service"));
    let timer_path = unit_dir.join(format!("{unit}.timer"));
    let action = if job.direct {
        "--direct-scheduled-job"
    } else {
        "--scheduled-job"
    };
    let executable = systemd_quote(&executable.to_string_lossy())?;
    let working_directory = systemd_quote(&working_directory.to_string_lossy())?;
    let path = std::env::var("PATH").unwrap_or_default();
    let path = systemd_quote(&format!("PATH={path}"))?;
    let service_contents = format!(
        "[Unit]\nDescription=Vid-dl scheduled download {id}\n\n[Service]\nType=oneshot\nWorkingDirectory={working_directory}\nEnvironment={path}\nExecStart={executable} \"{action}\" \"{id}\"\n",
        id = job.id
    );
    let timer_contents = format!(
        "[Unit]\nDescription=Vid-dl scheduled download timer {id}\n\n[Timer]\nOnCalendar={calendar}\nAccuracySec=1s\nPersistent=true\nUnit={unit}.service\n\n[Install]\nWantedBy=timers.target\n",
        id = job.id,
        calendar = job.scheduled_at.replace('T', " "),
        unit = unit
    );

    std::fs::create_dir_all(&unit_dir)
        .map_err(|error| format!("Could not create systemd user unit directory: {error}"))?;
    let previous_service = std::fs::read(&service_path).ok();
    let previous_timer = std::fs::read(&timer_path).ok();
    std::fs::write(&service_path, service_contents)
        .map_err(|error| format!("Could not write scheduled-download service: {error}"))?;
    if let Err(error) = std::fs::write(&timer_path, timer_contents) {
        let _ = std::fs::remove_file(&service_path);
        return Err(format!("Could not write scheduled-download timer: {error}"));
    }

    let result = run_systemctl(&["daemon-reload"])
        .and_then(|()| run_systemctl(&["enable", "--now", &format!("{unit}.timer")]));
    if let Err(error) = result {
        let restore = match (previous_service, previous_timer) {
            (Some(service), Some(timer)) => std::fs::write(&service_path, service)
                .and_then(|()| std::fs::write(&timer_path, timer))
                .map_err(|error| error.to_string()),
            _ => {
                let _ = std::fs::remove_file(&service_path);
                let _ = std::fs::remove_file(&timer_path);
                Ok(())
            }
        };
        let reload = run_systemctl(&["daemon-reload"]);
        return match (restore, reload) {
            (Ok(()), Ok(())) => Err(error),
            (restore, reload) => Err(format!(
                "{error}; failed to restore systemd units: {}; reload error: {}",
                restore.err().unwrap_or_default(),
                reload.err().unwrap_or_default()
            )),
        };
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn set_task_enabled(id: &str, enabled: bool) -> Result<(), String> {
    let unit = systemd_unit_name(id)?;
    if enabled {
        run_systemctl(&["enable", "--now", &format!("{unit}.timer")])
    } else {
        run_systemctl(&["disable", "--now", &format!("{unit}.timer")])
    }
}

#[cfg(target_os = "windows")]
fn set_task_enabled(id: &str, enabled: bool) -> Result<(), String> {
    run_schtasks(&[
        "/Change".into(),
        "/TN".into(),
        task_name(id),
        if enabled {
            "/ENABLE".into()
        } else {
            "/DISABLE".into()
        },
    ])
}

#[cfg(target_os = "linux")]
fn delete_systemd_task(id: &str) -> Result<(), String> {
    let unit = systemd_unit_name(id)?;
    let unit_dir = systemd_unit_dir()?;
    let service_path = unit_dir.join(format!("{unit}.service"));
    let timer_path = unit_dir.join(format!("{unit}.timer"));
    if timer_path.exists() {
        run_systemctl(&["disable", "--now", &format!("{unit}.timer")])?;
    }
    for path in [timer_path, service_path] {
        match std::fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(format!(
                    "Could not remove scheduled-download systemd unit: {error}"
                ))
            }
        }
    }
    run_systemctl(&["daemon-reload"])
}

fn persist_upsert(job: ScheduledDownload) -> Result<ScheduledDownload, String> {
    validate_job(&job)?;
    let mut jobs = read_jobs()?;
    let previous = jobs.iter().find(|saved| saved.id == job.id).cloned();
    let mut job = job;
    job.status = "scheduled".into();
    job.result.clear();
    if let Some(existing) = jobs.iter_mut().find(|saved| saved.id == job.id) {
        *existing = job.clone();
    } else {
        jobs.push(job.clone());
    }
    write_jobs(&jobs)?;
    if let Err(error) = register_task(&job) {
        let mut jobs = read_jobs()?;
        if let Some(previous) = previous {
            if let Some(saved) = jobs.iter_mut().find(|saved| saved.id == job.id) {
                *saved = previous;
            }
        } else {
            jobs.retain(|saved| saved.id != job.id);
        }
        write_jobs(&jobs).map_err(|rollback| {
            format!("{error}; additionally failed to roll back saved job: {rollback}")
        })?;
        return Err(error);
    }
    Ok(job)
}

pub fn initial_managed_job_ids() -> Vec<String> {
    scheduled_ids_from_args(std::env::args().skip(1).collect())
}

fn scheduled_ids_from_args(arguments: Vec<String>) -> Vec<String> {
    arguments
        .windows(2)
        .filter(|pair| pair[0] == "--scheduled-job" && uuid::Uuid::parse_str(&pair[1]).is_ok())
        .map(|pair| pair[1].clone())
        .collect()
}

pub fn accept_single_instance_arguments(app: &AppHandle, arguments: Vec<String>) {
    let ids = scheduled_ids_from_args(arguments);
    if ids.is_empty() {
        return;
    }
    if let Some(pending) = app.try_state::<PendingScheduledJobs>() {
        if let Ok(mut queue) = pending.0.lock() {
            for id in ids {
                if !queue.contains(&id) {
                    queue.push(id);
                }
            }
        }
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("scheduled-download-request", ());
    }
}

#[tauri::command]
pub async fn save_scheduled_download(job: ScheduledDownload) -> Result<ScheduledDownload, String> {
    run_on_blocking_thread(move || with_store_lock(|| persist_upsert(job))).await
}

#[tauri::command]
pub async fn list_scheduled_downloads() -> Result<Vec<ScheduledDownload>, String> {
    run_on_blocking_thread(|| with_store_lock(read_jobs)).await
}

#[tauri::command]
pub async fn claim_pending_scheduled_downloads(
    pending: State<'_, PendingScheduledJobs>,
) -> Result<Vec<ScheduledDownload>, String> {
    let pending = pending.inner().clone();
    run_on_blocking_thread(move || {
        with_store_lock(|| {
            let ids = {
                let mut queue = pending
                    .0
                    .lock()
                    .map_err(|error| format!("Could not access scheduled downloads: {error}"))?;
                std::mem::take(&mut *queue)
            };
            let mut jobs = read_jobs()?;
            let mut claimed = Vec::new();
            let mut changed = false;
            for id in ids {
                if let Some(job) = jobs.iter_mut().find(|job| job.id == id) {
                    if !job.direct && job.status == "scheduled" {
                        job.status = "queued".into();
                        claimed.push(job.clone());
                        changed = true;
                    }
                }
            }
            if changed {
                write_jobs(&jobs)?;
            }
            Ok(claimed)
        })
    })
    .await
}

#[tauri::command]
pub async fn set_scheduled_download_result(
    id: String,
    status: String,
    result: Option<String>,
) -> Result<(), String> {
    if !matches!(
        status.as_str(),
        "queued" | "running" | "completed" | "failed" | "cancelled"
    ) {
        return Err("The scheduled download status is invalid.".into());
    }
    run_on_blocking_thread(move || {
        with_store_lock(|| {
            let mut jobs = read_jobs()?;
            let job = jobs
                .iter_mut()
                .find(|job| job.id == id)
                .ok_or_else(|| "The scheduled download no longer exists.".to_string())?;
            if job.direct {
                return Err("Direct yt-dlp jobs cannot be updated by the Vid-dl queue.".into());
            }
            job.status = status.clone();
            job.result = result.unwrap_or_default();
            if matches!(status.as_str(), "completed" | "failed" | "cancelled") {
                job.download_id = None;
            }
            write_jobs(&jobs)?;
            if matches!(status.as_str(), "completed" | "failed" | "cancelled") {
                if let Err(error) = delete_task(&id) {
                    eprintln!("Could not remove completed scheduled task {id}: {error}");
                }
            }
            Ok(())
        })
    })
    .await
}

#[tauri::command]
pub async fn set_scheduled_download_process(id: String, download_id: String) -> Result<(), String> {
    if download_id.is_empty() || download_id.len() > 128 {
        return Err("The active download ID is invalid.".into());
    }
    run_on_blocking_thread(move || {
        with_store_lock(|| {
            let mut jobs = read_jobs()?;
            let job = jobs
                .iter_mut()
                .find(|job| job.id == id)
                .ok_or_else(|| "The scheduled download no longer exists.".to_string())?;
            if job.direct || job.status != "running" {
                return Err("The scheduled Vid-dl download is not running.".into());
            }
            job.download_id = Some(download_id);
            write_jobs(&jobs)
        })
    })
    .await
}

#[tauri::command]
pub async fn recover_interrupted_scheduled_downloads(
    processes: State<'_, crate::args::ProcessMap>,
) -> Result<Vec<String>, String> {
    let processes = processes.inner().clone();
    run_on_blocking_thread(move || {
        let recovered_ids = with_store_lock(|| {
            let active_ids = processes
                .lock()
                .map_err(|error| format!("Could not inspect active downloads: {error}"))?
                .keys()
                .cloned()
                .collect::<std::collections::HashSet<_>>();
            let mut jobs = read_jobs()?;
            let mut recovered_ids = Vec::new();
            for job in &mut jobs {
                if !job.direct
                    && matches!(job.status.as_str(), "queued" | "running")
                    && !job
                        .download_id
                        .as_ref()
                        .is_some_and(|download_id| active_ids.contains(download_id))
                {
                    job.status = "failed".into();
                    job.result = "Vid-dl closed before this scheduled download finished.".into();
                    job.download_id = None;
                    recovered_ids.push(job.id.clone());
                }
            }
            if !recovered_ids.is_empty() {
                write_jobs(&jobs)?;
            }
            Ok(recovered_ids)
        })?;

        for id in &recovered_ids {
            if let Err(error) = delete_task(id) {
                eprintln!("Could not remove interrupted scheduled task {id}: {error}");
            }
        }
        Ok(recovered_ids)
    })
    .await
}

#[tauri::command]
pub async fn set_scheduled_download_enabled(id: String, enabled: bool) -> Result<(), String> {
    run_on_blocking_thread(move || {
        with_store_lock(|| {
            let mut jobs = read_jobs()?;
            let job = jobs
                .iter_mut()
                .find(|job| job.id == id)
                .ok_or_else(|| "The scheduled download no longer exists.".to_string())?;
            if matches!(job.status.as_str(), "queued" | "running" | "completed") {
                return Err("This scheduled download is already executing or finished.".into());
            }
            let previous_status = job.status.clone();
            set_task_enabled(&id, enabled)?;
            job.status = if enabled {
                "scheduled".into()
            } else {
                "disabled".into()
            };
            if let Err(error) = write_jobs(&jobs) {
                let rollback_action = if previous_status == "disabled" {
                    "/DISABLE"
                } else {
                    "/ENABLE"
                };
                let rollback_enabled = previous_status != "disabled";
                return match set_task_enabled(&id, rollback_enabled) {
                    Ok(()) => Err(error),
                    Err(rollback) => Err(format!(
                        "{error}; additionally failed to restore the previous task state: {rollback} (rollback action was {rollback_action})"
                    )),
                };
            }
            Ok(())
        })
    })
    .await
}

#[tauri::command]
pub async fn delete_scheduled_download(id: String) -> Result<(), String> {
    if uuid::Uuid::parse_str(&id).is_err() {
        return Err("The scheduled download ID is invalid.".into());
    }
    run_on_blocking_thread(move || with_store_lock(|| {
        let mut jobs = read_jobs()?;
        let job = jobs
            .iter()
            .find(|job| job.id == id)
            .ok_or_else(|| "The scheduled download no longer exists.".to_string())?;
        if matches!(job.status.as_str(), "queued" | "running") {
            return Err("A scheduled download cannot be deleted while it is running.".into());
        }
        let previous = job.clone();
        let task_was_pending = matches!(previous.status.as_str(), "scheduled" | "disabled");
        delete_task(&id)?;
        jobs.retain(|job| job.id != id);
        if let Err(error) = write_jobs(&jobs) {
            if task_was_pending {
                let rollback = register_task(&previous).and_then(|_| {
                    if previous.status == "disabled" {
                        set_task_enabled(&id, false)
                    } else {
                        Ok(())
                    }
                });
                return match rollback {
                    Ok(()) => Err(error),
                    Err(rollback_error) => Err(format!(
                        "{error}; additionally failed to restore the scheduled task: {rollback_error}"
                    )),
                };
            }
            return Err(error);
        }
        Ok(())
    })).await
}

#[tauri::command]
pub async fn cancel_scheduled_download(id: String) -> Result<(), String> {
    run_on_blocking_thread(move || with_store_lock(|| {
        let mut jobs = read_jobs()?;
        let job = jobs
            .iter_mut()
            .find(|job| job.id == id)
            .ok_or_else(|| "The scheduled download no longer exists.".to_string())?;
        if !job.direct || job.status != "running" {
            return Err("Only a running direct yt-dlp download can be cancelled here.".into());
        }
        let process_id = job.process_id.ok_or_else(|| {
            "The direct download is starting or finishing; try cancelling again in a moment."
                .to_string()
        })?;
        let previous = job.clone();
        job.status = "cancelled".into();
        job.result = "Cancelled by the user.".into();
        job.process_id = None;
        write_jobs(&jobs)?;
        if let Err(error) = crate::args::kill_pid(process_id) {
            if let Some(job) = jobs.iter_mut().find(|job| job.id == id) {
                *job = previous;
            }
            return match write_jobs(&jobs) {
                Ok(()) => Err(format!("Could not cancel the direct download: {error}")),
                Err(rollback) => Err(format!(
                    "Could not cancel the direct download: {error}; could not restore its saved state: {rollback}"
                )),
            };
        }
        if let Err(error) = delete_task(&id) {
            eprintln!("Could not remove cancelled direct scheduled task {id}: {error}");
        }
        Ok(())
    })).await
}

pub fn run_direct_scheduled_job(id: &str) -> Result<(), String> {
    if uuid::Uuid::parse_str(id).is_err() {
        return Err("The scheduled download ID is invalid.".into());
    }
    let command_args = with_store_lock(|| {
        let mut jobs = read_jobs()?;
        let job = jobs
            .iter_mut()
            .find(|job| job.id == id)
            .ok_or_else(|| "The scheduled download configuration is missing.".to_string())?;
        if !job.direct {
            return Err("The scheduled download is not configured for direct execution.".into());
        }
        if job.status != "scheduled" {
            return Ok(None);
        }
        job.status = "running".into();
        job.result.clear();
        let command_args = job.command_args.clone();
        write_jobs(&jobs)?;
        Ok(Some(command_args))
    })?;
    let Some(command_args) = command_args else {
        return Ok(());
    };

    let network_proxy = crate::network::NetworkProxyManager::default();
    let mut command_args = command_args;
    if let Some(settings) = crate::load_settings_if_exists()? {
        let proxy_url = network_proxy
            .configure(
                settings.multi_network_enabled,
                settings.multi_network_adapters,
                settings.proxy_enabled,
            )
            .map_err(|error| {
                format!("Could not configure scheduled download networking: {error}")
            })?;
        crate::network::apply_internal_proxy(&mut command_args, proxy_url.as_deref())?;
    }

    show_direct_notification("Your scheduled download has started downloading now.");
    let result = run_ytdlp_direct(id, &command_args);
    let cancelled = with_store_lock(|| {
        Ok(read_jobs()?
            .iter()
            .find(|job| job.id == id)
            .map_or(true, |job| job.status == "cancelled"))
    })?;
    if cancelled {
        return Ok(());
    }
    let success = result.is_ok();
    let persist_result = with_store_lock(|| {
        let mut jobs = read_jobs()?;
        if let Some(job) = jobs.iter_mut().find(|job| job.id == id) {
            job.status = if success {
                "completed".into()
            } else {
                "failed".into()
            };
            job.result = result.as_ref().err().cloned().unwrap_or_default();
            job.process_id = None;
        }
        write_jobs(&jobs)
    });
    if success {
        show_direct_notification("Your scheduled download was successfully downloaded.");
    } else {
        show_direct_notification(
            "Your scheduled download failed. Open Vid-dl to review its result.",
        );
    }
    if let Err(error) = delete_task(id) {
        eprintln!("Could not remove completed direct scheduled task {id}: {error}");
    }
    persist_result?;
    result
}

fn run_ytdlp_direct(id: &str, command_args: &[String]) -> Result<(), String> {
    let mut command = crate::args::new_ytdlp_command();
    command
        .args(command_args)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("Could not start yt-dlp: {error}"))?;
    let pid = child.id();
    let process_registered = with_store_lock(|| {
        let mut jobs = read_jobs()?;
        let job = jobs.iter_mut().find(|job| job.id == id).ok_or_else(|| {
            "The scheduled download was removed before yt-dlp started.".to_string()
        })?;
        if job.status == "cancelled" {
            return Ok(false);
        }
        job.process_id = Some(pid);
        write_jobs(&jobs)?;
        Ok(true)
    });
    match process_registered {
        Ok(true) => {}
        Ok(false) => {
            let _ = crate::args::kill_pid(pid);
            let _ = child.wait();
            return Err("The direct scheduled download was cancelled.".into());
        }
        Err(error) => {
            let kill_error = crate::args::kill_pid(pid).err();
            let wait_error = child.wait().err();
            return Err(match (kill_error, wait_error) {
                (Some(kill), Some(wait)) => {
                    format!("{error}; additionally failed to stop yt-dlp: {kill}; {wait}")
                }
                (Some(kill), None) => {
                    format!("{error}; additionally failed to stop yt-dlp: {kill}")
                }
                (None, Some(wait)) => {
                    format!("{error}; additionally failed to wait for yt-dlp: {wait}")
                }
                (None, None) => error,
            });
        }
    }
    let status = child
        .wait()
        .map_err(|error| format!("Could not wait for yt-dlp: {error}"))?;
    with_store_lock(|| {
        let mut jobs = read_jobs()?;
        if let Some(job) = jobs.iter_mut().find(|job| job.id == id) {
            job.process_id = None;
        }
        write_jobs(&jobs)
    })?;
    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "yt-dlp exited with status {}.",
            status
                .code()
                .map_or_else(|| "unknown".into(), |code| code.to_string())
        ))
    }
}

#[cfg(target_os = "windows")]
fn show_direct_notification(message: &str) {
    let script = format!(
        "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; \
         $n=New-Object System.Windows.Forms.NotifyIcon; \
         $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; \
         $n.BalloonTipTitle='Vid-dl'; $n.BalloonTipText='{}'; \
         $n.BalloonTipIcon=[System.Windows.Forms.ToolTipIcon]::Info; \
         $n.ShowBalloonTip(5000); Start-Sleep -Seconds 6; $n.Dispose()",
        message.replace('\'', "''")
    );
    let mut command = Command::new("powershell.exe");
    command
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-STA",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &script,
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    use std::os::windows::process::CommandExt;
    command.creation_flags(0x08000000);
    if let Err(error) = command.status() {
        eprintln!("Could not display the scheduled-download notification: {error}");
    }
}

#[cfg(not(target_os = "windows"))]
fn show_direct_notification(_message: &str) {}

pub fn handle_direct_job_argument() -> bool {
    let mut arguments = std::env::args().skip(1);
    let Some(flag) = arguments.next() else {
        return false;
    };
    if flag != "--direct-scheduled-job" {
        return false;
    }
    let Some(id) = arguments.next() else {
        eprintln!("The scheduled download ID is missing.");
        std::process::exit(2);
    };
    if let Err(error) = run_direct_scheduled_job(&id) {
        eprintln!("{error}");
        std::process::exit(1);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_datetime_rejects_invalid_calendar_values() {
        assert!(valid_local_datetime("2028-02-29T12:30:00"));
        assert!(!valid_local_datetime("2027-02-29T12:30:00"));
        assert!(!valid_local_datetime("2028-13-01T12:30:00"));
        assert!(!valid_local_datetime("2028-12-01T24:00:00"));
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn windows_arguments_preserve_quotes_and_trailing_backslashes() {
        assert_eq!(
            quote_windows_argument(r#"C:\folder with space\"#),
            r#""C:\folder with space\\""#,
        );
        assert_eq!(quote_windows_argument(r#"a\"b"#), r#""a\\\"b""#,);
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn task_xml_escapes_values_and_uses_a_headless_mode_argument() {
        let job = ScheduledDownload {
            id: "c1aa43e0-17d0-41f2-bf4f-4ca313276074".into(),
            url: "https://example.com/watch?v=one&two".into(),
            format: "best".into(),
            title: "title".into(),
            format_label: String::new(),
            quality_label: String::new(),
            size_bytes: 0,
            scheduled_at: "2030-01-02T03:04:00".into(),
            direct: true,
            speed_limit: None,
            command_args: vec!["-f".into(), "best".into()],
            status: "scheduled".into(),
            result: String::new(),
            process_id: None,
            download_id: None,
        };
        let xml = scheduled_task_xml(&job).unwrap();
        assert!(xml.contains("--direct-scheduled-job"));
        assert!(xml.contains("2030-01-02T03:04:00"));
        assert!(!xml.contains("watch?v=one&two"));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn linux_scheduled_time_must_be_in_the_future() {
        let future = (chrono::Local::now().naive_local() + chrono::Duration::minutes(10))
            .format("%Y-%m-%dT%H:%M:%S")
            .to_string();
        let past = (chrono::Local::now().naive_local() - chrono::Duration::minutes(10))
            .format("%Y-%m-%dT%H:%M:%S")
            .to_string();

        assert!(is_future_local_datetime(&future));
        assert!(!is_future_local_datetime(&past));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn systemd_unit_quoting_escapes_special_characters() {
        let quoted = systemd_quote("/opt/Vid-dl $release/\"app\"").unwrap();

        assert!(quoted.contains("$$release"));
        assert!(quoted.contains("\\\"app\\\""));
    }
}
