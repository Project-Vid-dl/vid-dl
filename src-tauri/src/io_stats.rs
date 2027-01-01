// ─────────────────────────────────────────────────────────────────────
// DISK I/O STATS — Task-Manager-style disk usage for the terminal header
//
// `get_disk_io` returns cumulative read/write byte totals for every process
// in the download tree:
//
//   yt-dlp pids        → tracked in HandleMap (args.rs sets h.pid on spawn)
//   yt-dlp's ffmpeg    → picked up automatically as descendants of yt-dlp
//   aria2c pids        → tracked for the lifetime of each aria2 download
//   our post-merge ffmpeg → registered via track_ffmpeg() when spawned
//
// Descendants are resolved through a Toolhelp32 process snapshot, so segfault
// helpers / ffmpeg children are counted without any extra bookkeeping. Roots
// are validated against the snapshot's executable name (yt-dlp*/ffmpeg*) so
// recycled pids of unrelated processes are never counted.
//
// Raw kernel32 FFI — zero new Cargo.toml dependencies, same approach as the
// dwm module in main.rs.
// ─────────────────────────────────────────────────────────────────────

use crate::args::HandleMap;
use std::collections::HashSet;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Mutex, OnceLock,
};

/// Pids of engine processes not already covered by yt-dlp's process handles.
static APP_ENGINE_PIDS: Mutex<Vec<u32>> = Mutex::new(Vec::new());
static ACTIVE_ENGINES: AtomicUsize = AtomicUsize::new(0);
static ACTIVE_DOWNLOADS: AtomicUsize = AtomicUsize::new(0);
static ACTIVE_DOWNLOAD_IDS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static ACTIVE_ARIA2_JOBS: Mutex<Vec<String>> = Mutex::new(Vec::new());
static ACTIVE_ARIA2_PIDS: Mutex<Vec<u32>> = Mutex::new(Vec::new());

pub struct EngineActivity;
pub struct DownloadActivity(String);
pub struct Aria2DownloadActivity(Option<u32>);

fn active_download_ids() -> &'static Mutex<HashSet<String>> {
    ACTIVE_DOWNLOAD_IDS.get_or_init(|| Mutex::new(HashSet::new()))
}

impl DownloadActivity {
    pub fn new(id: String) -> Self {
        ACTIVE_DOWNLOADS.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut ids) = active_download_ids().lock() {
            ids.insert(id.clone());
        }
        Self(id)
    }
}

impl Drop for DownloadActivity {
    fn drop(&mut self) {
        ACTIVE_DOWNLOADS.fetch_sub(1, Ordering::SeqCst);
        if let Ok(mut ids) = active_download_ids().lock() {
            ids.remove(&self.0);
        }
    }
}

pub fn is_download_active(id: &str) -> bool {
    active_download_ids()
        .lock()
        .map(|ids| ids.contains(id))
        .unwrap_or(true)
}

impl Aria2DownloadActivity {
    pub fn new() -> Self {
        ACTIVE_DOWNLOADS.fetch_add(1, Ordering::SeqCst);
        Self(None)
    }

    pub fn set_pid(&mut self, pid: u32) -> Result<(), String> {
        let mut pids = ACTIVE_ARIA2_PIDS
            .lock()
            .map_err(|_| "Unable to track active aria2 downloads.".to_string())?;
        if !pids.contains(&pid) {
            pids.push(pid);
        }
        self.0 = Some(pid);
        Ok(())
    }
}

impl Drop for Aria2DownloadActivity {
    fn drop(&mut self) {
        ACTIVE_DOWNLOADS.fetch_sub(1, Ordering::SeqCst);
        if let Some(pid) = self.0 {
            if let Ok(mut pids) = ACTIVE_ARIA2_PIDS.lock() {
                pids.retain(|active_pid| *active_pid != pid);
            }
        }
    }
}

impl EngineActivity {
    pub fn new() -> Self {
        ACTIVE_ENGINES.fetch_add(1, Ordering::SeqCst);
        Self
    }
}

impl Drop for EngineActivity {
    fn drop(&mut self) {
        ACTIVE_ENGINES.fetch_sub(1, Ordering::SeqCst);
    }
}

pub fn has_active_engines() -> bool {
    ACTIVE_ENGINES.load(Ordering::SeqCst) > 0
        || ACTIVE_ARIA2_JOBS
            .lock()
            .map(|jobs| !jobs.is_empty())
            .unwrap_or(true)
}

pub fn has_active_downloads() -> bool {
    ACTIVE_DOWNLOADS.load(Ordering::SeqCst) > 0
        || ACTIVE_ARIA2_JOBS
            .lock()
            .map(|jobs| !jobs.is_empty())
            .unwrap_or(true)
}

#[tauri::command]
pub fn set_aria2_active(job_id: String, active: bool) -> Result<(), String> {
    if job_id.is_empty() || job_id.len() > 128 || job_id.chars().any(char::is_control) {
        return Err("Invalid aria2 job identifier.".to_string());
    }
    let mut jobs = ACTIVE_ARIA2_JOBS
        .lock()
        .map_err(|_| "Unable to update aria2 activity.".to_string())?;
    if active {
        if !jobs.contains(&job_id) {
            jobs.push(job_id);
        }
    } else {
        jobs.retain(|active_job| active_job != &job_id);
    }
    Ok(())
}

pub fn stop_active_aria2_processes() -> Result<(), String> {
    let pids = ACTIVE_ARIA2_PIDS
        .lock()
        .map_err(|_| "Unable to inspect active aria2 downloads.".to_string())?
        .clone();
    for pid in pids {
        crate::args::kill_pid(pid)
            .map_err(|error| format!("Could not stop aria2c process {pid}: {error}"))?;
    }
    Ok(())
}

/// Register an app-spawned engine pid for disk accounting. Stale entries are
/// pruned automatically during compute_totals().
pub fn track_engine_pid(pid: u32) {
    if let Ok(mut list) = APP_ENGINE_PIDS.lock() {
        if !list.contains(&pid) {
            list.push(pid);
        }
    }
}

pub fn untrack_engine_pid(pid: u32) {
    if let Ok(mut list) = APP_ENGINE_PIDS.lock() {
        list.retain(|tracked_pid| *tracked_pid != pid);
    }
}

pub struct EnginePidGuard(u32);

impl EnginePidGuard {
    pub fn new(pid: u32) -> Self {
        track_engine_pid(pid);
        Self(pid)
    }
}

impl Drop for EnginePidGuard {
    fn drop(&mut self) {
        untrack_engine_pid(self.0);
    }
}

/// Kept for yt-dlp's built-in ffmpeg merge.
pub fn track_ffmpeg(pid: u32) {
    track_engine_pid(pid);
}

#[derive(serde::Serialize, Clone, Default)]
pub struct DiskIoTotals {
    pub read_bytes: u64,
    pub write_bytes: u64,
    pub processes: u32,
}

#[cfg(target_os = "windows")]
mod win {
    // Function names mirror the Win32 API exactly.
    #![allow(non_snake_case)]

    pub const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    pub const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    pub const INVALID_HANDLE_VALUE: isize = -1;

    /// IO_COUNTERS — six ULONGLONG counters; we use transfer counts.
    #[repr(C)]
    pub struct IoCounters {
        pub read_operation_count: u64,
        pub write_operation_count: u64,
        pub other_operation_count: u64,
        pub read_transfer_count: u64,
        pub write_transfer_count: u64,
        pub other_transfer_count: u64,
    }

    /// PROCESSENTRY32W (x64 layout: ULONG_PTR heap id sits 8-byte aligned).
    #[repr(C)]
    pub struct ProcessEntry32W {
        pub dw_size: u32,
        pub cnt_usage: u32,
        pub th32_process_id: u32,
        pub th32_default_heap_id: usize,
        pub th32_module_id: u32,
        pub cnt_threads: u32,
        pub th32_parent_process_id: u32,
        pub pc_pri_class_base: i32,
        pub dw_flags: u32,
        pub sz_exe_file: [u16; 260],
    }

    #[link(name = "kernel32")]
    extern "system" {
        pub fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> isize;
        pub fn CloseHandle(h_object: isize) -> i32;
        pub fn GetProcessIoCounters(h_process: isize, lp_io_counters: *mut IoCounters) -> i32;
        pub fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> isize;
        pub fn Process32FirstW(h_snapshot: isize, lppe: *mut ProcessEntry32W) -> i32;
        pub fn Process32NextW(h_snapshot: isize, lppe: *mut ProcessEntry32W) -> i32;
    }
}

#[cfg(target_os = "windows")]
struct Proc {
    pid: u32,
    ppid: u32,
    name: String,
}

/// One full process snapshot: (pid, ppid, lowercased exe name).
#[cfg(target_os = "windows")]
fn snapshot_processes() -> Vec<Proc> {
    use win::*;

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == 0 || snapshot == INVALID_HANDLE_VALUE {
            return Vec::new();
        }

        let mut entry: ProcessEntry32W = std::mem::zeroed();
        entry.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;
        let mut out: Vec<Proc> = Vec::new();

        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                let len = entry
                    .sz_exe_file
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.sz_exe_file.len());
                let name = String::from_utf16_lossy(&entry.sz_exe_file[..len]).to_lowercase();
                out.push(Proc {
                    pid: entry.th32_process_id,
                    ppid: entry.th32_parent_process_id,
                    name,
                });
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }

        CloseHandle(snapshot);
        out
    }
}

/// Read + write transfer bytes of one process (cumulative).
#[cfg(target_os = "windows")]
fn process_io(pid: u32) -> Option<(u64, u64)> {
    use win::*;

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle == 0 {
            return None;
        }
        let mut counters: IoCounters = std::mem::zeroed();
        let ok = GetProcessIoCounters(handle, &mut counters);
        CloseHandle(handle);
        if ok == 0 {
            None
        } else {
            Some((counters.read_transfer_count, counters.write_transfer_count))
        }
    }
}

#[cfg(target_os = "windows")]
fn is_worker_name(name: &str) -> bool {
    name.contains("yt-dlp") || name.contains("ffmpeg") || name.contains("aria2c")
}

#[cfg(target_os = "windows")]
fn compute_totals(handles: &HandleMap) -> DiskIoTotals {
    use std::collections::HashMap;

    let procs = snapshot_processes();
    if procs.is_empty() {
        return DiskIoTotals::default();
    }

    let by_pid: HashMap<u32, &Proc> = procs.iter().map(|p| (p.pid, p)).collect();

    // Roots: yt-dlp pids tracked in HandleMap + app-spawned aria2c/ffmpeg.
    let mut roots: HashSet<u32> = HashSet::new();
    {
        let map = handles.lock().unwrap();
        for h in map.values() {
            if let Some(pid) = h.pid {
                roots.insert(pid);
            }
        }
    }
    let tracked_engines: Vec<u32> = APP_ENGINE_PIDS
        .lock()
        .map(|list| list.clone())
        .unwrap_or_default();
    roots.extend(tracked_engines.iter().copied());

    // Validate roots: must still exist in the snapshot AND be a worker exe.
    // This drops finished downloads and pids recycled by unrelated processes.
    roots.retain(|pid| by_pid.get(pid).map(|p| is_worker_name(&p.name)) == Some(true));

    // Prune the engine registry the same way (self-maintaining, no hook needed).
    if let Ok(mut list) = APP_ENGINE_PIDS.lock() {
        list.retain(|pid| roots.contains(pid));
    }

    if roots.is_empty() {
        return DiskIoTotals::default();
    }

    // Transitive descendants of every root (yt-dlp's ffmpeg, helpers, ...).
    let mut included: HashSet<u32> = roots;
    loop {
        let mut added = false;
        for p in &procs {
            if included.contains(&p.ppid) && !included.contains(&p.pid) {
                included.insert(p.pid);
                added = true;
            }
        }
        if !added {
            break;
        }
    }

    let mut totals = DiskIoTotals::default();
    for pid in &included {
        if let Some((read, write)) = process_io(*pid) {
            totals.read_bytes += read;
            totals.write_bytes += write;
            totals.processes += 1;
        }
    }
    totals
}

#[cfg(not(target_os = "windows"))]
fn compute_totals(_handles: &HandleMap) -> DiskIoTotals {
    DiskIoTotals::default()
}

/// Cumulative read/write bytes of the whole download process tree.
/// Rates and session totals are derived on the frontend from successive
/// snapshots, so this command stays a cheap, stateless poll.
#[tauri::command]
pub async fn get_disk_io(handles: tauri::State<'_, HandleMap>) -> Result<DiskIoTotals, String> {
    if !has_active_engines() {
        return Ok(DiskIoTotals::default());
    }

    let handles = handles.inner().clone();
    let totals = tauri::async_runtime::spawn_blocking(move || compute_totals(&handles))
        .await
        .map_err(|e| e.to_string())?;
    Ok(totals)
}
