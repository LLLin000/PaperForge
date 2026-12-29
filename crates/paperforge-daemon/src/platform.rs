//! Cross-platform OS primitives (Windows, macOS, Linux):
//! - Live RSS memory probe (`process_rss_bytes`)
//! - Zombie-aware & reparenting-aware parent PID liveness (`is_pid_alive`)
//! - Isolated process-group worker spawning & tree termination (`kill_process_tree`)
//! - Crash-safe atomic file writes preserving POSIX permissions (`atomic_write_bytes`)

use std::any::Any;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Monotonic sequence counter for `atomic_write_bytes` temp filenames so concurrent
/// writers within the same OS clock tick (especially on Windows) never collide.
static ATOMIC_WRITE_NONCE: AtomicU64 = AtomicU64::new(0);

/// Windows reparse tag for NTFS symbolic links (`IO_REPARSE_TAG_SYMLINK`).
pub const IO_REPARSE_TAG_SYMLINK: u32 = 0xA000_000C;
/// Windows reparse tag for NTFS directory junctions / mount points (`IO_REPARSE_TAG_MOUNT_POINT`).
pub const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;

/// Acquire a `Mutex` guard, recovering inner state if a prior holder panicked
/// instead of cascading a panic across the daemon.
#[inline]
pub fn lock_or_recover<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Consume a `Mutex`, recovering inner state if poisoned.
#[inline]
pub fn into_inner_or_recover<T>(mutex: Mutex<T>) -> T {
    mutex.into_inner().unwrap_or_else(|e| e.into_inner())
}

/// Process-wide test mutex for tests that mutate process environment variables (`PATH`, etc.)
/// or spawn subprocesses that depend on `PATH` resolution during parallel `cargo test`.
#[cfg(test)]
pub(crate) static PROCESS_ENV_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
pub(crate) fn env_test_lock() -> MutexGuard<'static, ()> {
    lock_or_recover(&PROCESS_ENV_LOCK)
}

/// Extension trait for poison-safe `Mutex` locking with zero syntactic overhead.
pub trait MutexRecoverExt<T> {
    fn lock_recover(&self) -> MutexGuard<'_, T>;
    fn into_inner_recover(self) -> T;
}

impl<T> MutexRecoverExt<T> for Mutex<T> {
    #[inline]
    fn lock_recover(&self) -> MutexGuard<'_, T> {
        self.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[inline]
    fn into_inner_recover(self) -> T {
        self.into_inner().unwrap_or_else(|e| e.into_inner())
    }
}

/// Extract a human-readable message from a `std::panic::catch_unwind` payload.
pub fn panic_payload_message(payload: Box<dyn Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic payload".to_string()
    }
}

/// Zero-dependency bounded counting semaphore for throttling concurrent subprocess spawns.
pub struct CountingSemaphore {
    permits: Mutex<usize>,
    cvar: Condvar,
}

pub struct SemaphorePermit {
    sem: Arc<CountingSemaphore>,
}

impl CountingSemaphore {
    pub fn new(max_permits: usize) -> Arc<Self> {
        Arc::new(Self {
            permits: Mutex::new(max_permits.max(1)),
            cvar: Condvar::new(),
        })
    }

    pub fn acquire(self: &Arc<Self>) -> SemaphorePermit {
        let mut count = lock_or_recover(&self.permits);
        while *count == 0 {
            count = self.cvar.wait(count).unwrap_or_else(|e| e.into_inner());
        }
        *count -= 1;
        SemaphorePermit {
            sem: Arc::clone(self),
        }
    }
}

impl Drop for SemaphorePermit {
    fn drop(&mut self) {
        let mut count = lock_or_recover(&self.sem.permits);
        *count += 1;
        self.sem.cvar.notify_one();
    }
}

/// Returns true ONLY for actual symlink or directory-junction/mount-point reparse tags.
/// Cloud placeholder tags (such as OneDrive Files On-Demand `IO_REPARSE_TAG_CLOUD*`,
/// `0x9000001A`..`0x9000F01A`) return `false` so cloud-backed vaults remain readable.
#[inline]
pub fn is_symlink_or_mount_reparse_tag(tag: u32) -> bool {
    matches!(tag, IO_REPARSE_TAG_SYMLINK | IO_REPARSE_TAG_MOUNT_POINT)
}

#[cfg(windows)]
pub fn windows_reparse_tag(path: &Path) -> Option<u32> {
    use std::os::windows::ffi::OsStrExt;
    // Strip trailing path separators (except drive roots like `C:\`) because
    // FindFirstFileW fails with ERROR_FILE_NOT_FOUND on trailing slashes.
    let raw_str = path.to_string_lossy();
    let trimmed = if raw_str.len() > 3 {
        raw_str.trim_end_matches(['\\', '/'])
    } else {
        raw_str.as_ref()
    };
    let wide: Vec<u16> = std::ffi::OsStr::new(trimmed)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut data: win_ffi::Win32FindDataW = unsafe { std::mem::zeroed() };
    let handle = unsafe { win_ffi::FindFirstFileW(wide.as_ptr(), &mut data) };
    if handle.is_null() || handle == win_ffi::INVALID_HANDLE_VALUE {
        return None;
    }
    unsafe {
        let _ = win_ffi::FindClose(handle);
    }
    if (data.dw_file_attributes & win_ffi::FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        Some(data.dw_reserved0)
    } else {
        None
    }
}

/// Cross-platform check for symlinks and NTFS directory junctions/mount points.
/// Unlike a raw `0x0400` (`FILE_ATTRIBUTE_REPARSE_POINT`) bit check, this inspects
/// `WIN32_FIND_DATAW.dwReserved0` on Windows so OneDrive Files On-Demand placeholders
/// (`IO_REPARSE_TAG_CLOUD_*`) are NOT misclassified as symlinks.
pub fn is_symlink_or_junction(path: &Path, md: &fs::Metadata) -> bool {
    if md.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if (md.file_attributes() & win_ffi::FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return match windows_reparse_tag(path) {
                Some(tag) => is_symlink_or_mount_reparse_tag(tag),
                // Fail closed only if we cannot inspect the reparse tag of a 0x0400 entry.
                None => true,
            };
        }
    }
    #[cfg(not(windows))]
    {
        let _ = path;
    }
    false
}

/// Metadata-rich directory entry yielded by [`read_dir_fast`] in a single OS batch syscall
/// (`FindFirstFileExW` with `FindExInfoBasic` + `FIND_FIRST_EX_LARGE_FETCH` on Windows — zero
/// extra per-file `stat()` / `GetFileAttributesExW` kernel transitions).
#[derive(Clone, Debug)]
pub struct FastDirEntry {
    pub name: String,
    pub is_dir: bool,
    /// `true` ONLY for symlinks or NTFS directory junctions/mount points.
    /// Cloud placeholder reparse points (OneDrive Files On-Demand) return `false`.
    pub is_reparse_point: bool,
    pub bytes: u64,
    pub modified_epoch_secs: f64,
}

#[cfg(windows)]
fn win_filetime_to_unix_secs(ft: &win_ffi::FileTime) -> f64 {
    const TICKS_PER_SEC: u64 = 10_000_000;
    const EPOCH_DIFF_TICKS: u64 = 116_444_736_000 * TICKS_PER_SEC;
    let ticks = ((ft.dw_high_date_time as u64) << 32) | (ft.dw_low_date_time as u64);
    if ticks <= EPOCH_DIFF_TICKS {
        return 0.0;
    }
    (ticks - EPOCH_DIFF_TICKS) as f64 / TICKS_PER_SEC as f64
}

#[cfg(windows)]
fn win_find_pattern(dir: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    let raw = dir.to_string_lossy().replace('/', "\\");
    let trimmed = if raw.len() > 3 && !raw.ends_with(":\\") {
        raw.trim_end_matches('\\').to_string()
    } else {
        raw
    };
    let with_prefix = if trimmed.starts_with("\\\\?\\") || trimmed.starts_with("\\\\.\\") {
        trimmed
    } else if trimmed.len() >= 240 {
        if let Some(rest) = trimmed.strip_prefix("\\\\") {
            format!("\\\\?\\UNC\\{rest}")
        } else if trimmed.as_bytes().get(1) == Some(&b':') {
            format!("\\\\?\\{trimmed}")
        } else {
            trimmed
        }
    } else {
        trimmed
    };
    let pattern = if with_prefix.ends_with('\\') {
        format!("{with_prefix}*")
    } else {
        format!("{with_prefix}\\*")
    };
    std::ffi::OsStr::new(&pattern)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

/// Enumerate direct children of `dir` with inline size, mtime, directory flag, and
/// symlink/junction detection. Zero per-file `fs::metadata()` calls on Windows NTFS.
#[cfg(windows)]
pub fn read_dir_fast(dir: &Path) -> io::Result<Vec<FastDirEntry>> {
    struct FindHandle(*mut std::ffi::c_void);
    impl Drop for FindHandle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != win_ffi::INVALID_HANDLE_VALUE {
                unsafe {
                    let _ = win_ffi::FindClose(self.0);
                }
            }
        }
    }

    let pattern = win_find_pattern(dir);
    let mut data: win_ffi::Win32FindDataW = unsafe { std::mem::zeroed() };
    let handle = unsafe {
        win_ffi::FindFirstFileExW(
            pattern.as_ptr(),
            win_ffi::FIND_EX_INFO_BASIC,
            &mut data,
            win_ffi::FIND_EX_SEARCH_NAME_MATCH,
            std::ptr::null_mut(),
            win_ffi::FIND_FIRST_EX_LARGE_FETCH,
        )
    };
    if handle.is_null() || handle == win_ffi::INVALID_HANDLE_VALUE {
        let code = unsafe { win_ffi::GetLastError() };
        if code == win_ffi::ERROR_FILE_NOT_FOUND || code == win_ffi::ERROR_NO_MORE_FILES {
            return Ok(Vec::new());
        }
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    let _guard = FindHandle(handle);

    let mut out = Vec::new();
    loop {
        let nul = data
            .c_file_name
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(data.c_file_name.len());
        let name_slice = &data.c_file_name[..nul];
        // Skip "." and ".." without heap allocation.
        let is_dot = name_slice == [b'.' as u16] || name_slice == [b'.' as u16, b'.' as u16];
        if !is_dot && !name_slice.is_empty() {
            let attrs = data.dw_file_attributes;
            let is_dir = (attrs & win_ffi::FILE_ATTRIBUTE_DIRECTORY) != 0;
            let is_reparse_point = (attrs & win_ffi::FILE_ATTRIBUTE_REPARSE_POINT) != 0
                && is_symlink_or_mount_reparse_tag(data.dw_reserved0);
            let bytes = if is_dir {
                0
            } else {
                ((data.n_file_size_high as u64) << 32) | (data.n_file_size_low as u64)
            };
            let modified_epoch_secs = win_filetime_to_unix_secs(&data.ft_last_write_time);
            out.push(FastDirEntry {
                name: String::from_utf16_lossy(name_slice),
                is_dir,
                is_reparse_point,
                bytes,
                modified_epoch_secs,
            });
        }
        let ok = unsafe { win_ffi::FindNextFileW(handle, &mut data) };
        if ok == 0 {
            break;
        }
    }
    Ok(out)
}

/// Enumerate direct children of `dir` on non-Windows platforms via `fs::read_dir` +
/// `DirEntry::metadata` (non-following on POSIX via `d_type`/symlink check).
#[cfg(not(windows))]
pub fn read_dir_fast(dir: &Path) -> io::Result<Vec<FastDirEntry>> {
    let mut out = Vec::new();
    for ent in fs::read_dir(dir)? {
        let Ok(ent) = ent else {
            continue;
        };
        let name = ent.file_name().to_string_lossy().into_owned();
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        let Ok(ft) = ent.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            out.push(FastDirEntry {
                name,
                is_dir: false,
                is_reparse_point: true,
                bytes: 0,
                modified_epoch_secs: 0.0,
            });
            continue;
        }
        let Ok(md) = ent.metadata() else {
            continue;
        };
        let is_dir = md.is_dir();
        let bytes = if is_dir { 0 } else { md.len() };
        let modified_epoch_secs = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs_f64())
            .unwrap_or(0.0);
        out.push(FastDirEntry {
            name,
            is_dir,
            is_reparse_point: false,
            bytes,
            modified_epoch_secs,
        });
    }
    Ok(out)
}

pub fn now_unix_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub fn current_ppid() -> Option<u32> {
    #[cfg(unix)]
    {
        Some(std::os::unix::process::parent_id())
    }
    #[cfg(not(unix))]
    {
        None
    }
}

#[cfg(windows)]
mod win_ffi {
    use std::ffi::c_void;

    #[repr(C)]
    pub struct ProcessMemoryCounters {
        pub cb: u32,
        pub page_fault_count: u32,
        pub peak_working_set_size: usize,
        pub working_set_size: usize,
        pub quota_peak_paged_pool_usage: usize,
        pub quota_paged_pool_usage: usize,
        pub quota_peak_non_paged_pool_usage: usize,
        pub quota_non_paged_pool_usage: usize,
        pub pagefile_usage: usize,
        pub peak_pagefile_usage: usize,
    }

    pub const SYNCHRONIZE: u32 = 0x0010_0000;
    pub const WAIT_TIMEOUT: u32 = 0x0000_0102;
    pub const ERROR_ACCESS_DENIED: u32 = 5;
    pub const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: u32 = 9;
    pub const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    pub const LOCKFILE_FAIL_IMMEDIATELY: u32 = 1;
    pub const LOCKFILE_EXCLUSIVE_LOCK: u32 = 2;
    pub const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;
    pub const FILE_LIST_DIRECTORY: u32 = 0x0001;
    pub const FILE_SHARE_READ: u32 = 0x0000_0001;
    pub const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    pub const FILE_SHARE_DELETE: u32 = 0x0000_0004;
    pub const OPEN_EXISTING: u32 = 3;
    pub const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    pub const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
    pub const FILE_NOTIFY_CHANGE_FILE_NAME: u32 = 0x0000_0001;
    pub const FILE_NOTIFY_CHANGE_DIR_NAME: u32 = 0x0000_0002;
    pub const FILE_NOTIFY_CHANGE_SIZE: u32 = 0x0000_0008;
    pub const FILE_NOTIFY_CHANGE_LAST_WRITE: u32 = 0x0000_0010;
    pub const WAIT_OBJECT_0: u32 = 0;
    pub const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
    pub const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    pub const ERROR_FILE_NOT_FOUND: u32 = 2;
    pub const ERROR_NO_MORE_FILES: u32 = 18;
    pub const FIND_EX_INFO_BASIC: u32 = 1;
    pub const FIND_EX_SEARCH_NAME_MATCH: u32 = 0;
    pub const FIND_FIRST_EX_LARGE_FETCH: u32 = 2;

    #[repr(C)]
    pub struct FileTime {
        pub dw_low_date_time: u32,
        pub dw_high_date_time: u32,
    }

    #[repr(C)]
    pub struct Win32FindDataW {
        pub dw_file_attributes: u32,
        pub ft_creation_time: FileTime,
        pub ft_last_access_time: FileTime,
        pub ft_last_write_time: FileTime,
        pub n_file_size_high: u32,
        pub n_file_size_low: u32,
        pub dw_reserved0: u32,
        pub dw_reserved1: u32,
        pub c_file_name: [u16; 260],
        pub c_alternate_file_name: [u16; 14],
    }

    #[repr(C)]
    pub struct FileNotifyInformation {
        pub next_entry_offset: u32,
        pub action: u32,
        pub file_name_length: u32,
        pub file_name: [u16; 1],
    }

    #[repr(C)]
    pub struct Overlapped {
        pub internal: usize,
        pub internal_high: usize,
        pub offset: u32,
        pub offset_high: u32,
        pub h_event: *mut c_void,
    }

    #[repr(C)]
    pub struct JobObjectBasicLimitInformation {
        pub per_process_user_time_limit: i64,
        pub per_job_user_time_limit: i64,
        pub limit_flags: u32,
        pub minimum_working_set_size: usize,
        pub maximum_working_set_size: usize,
        pub active_process_limit: u32,
        pub affinity: usize,
        pub priority_class: u32,
        pub scheduling_class: u32,
    }

    #[repr(C)]
    pub struct IoCounters {
        pub read_operation_count: u64,
        pub write_operation_count: u64,
        pub other_operation_count: u64,
        pub read_transfer_count: u64,
        pub write_transfer_count: u64,
        pub other_transfer_count: u64,
    }

    #[repr(C)]
    pub struct JobObjectExtendedLimitInformation {
        pub basic_limit_information: JobObjectBasicLimitInformation,
        pub io_info: IoCounters,
        pub process_memory_limit: usize,
        pub job_memory_limit: usize,
        pub peak_process_memory_used: usize,
        pub peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        pub fn GetCurrentProcess() -> *mut c_void;
        pub fn GetDiskFreeSpaceExW(path: *const u16, available: *mut u64, total: *mut u64, free: *mut u64) -> i32;
        pub fn K32GetProcessMemoryInfo(
            process: *mut c_void,
            ppsmem_counters: *mut ProcessMemoryCounters,
            cb: u32,
        ) -> i32;
        pub fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> *mut c_void;
        pub fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        pub fn CloseHandle(object: *mut c_void) -> i32;
        pub fn GetLastError() -> u32;
        pub fn CreateJobObjectW(
            job_attributes: *mut c_void,
            name: *const u16,
        ) -> *mut c_void;
        pub fn SetInformationJobObject(
            job: *mut c_void,
            info_class: u32,
            info: *const c_void,
            info_len: u32,
        ) -> i32;
        pub fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
        pub fn LockFileEx(
            h_file: *mut c_void,
            dw_flags: u32,
            dw_reserved: u32,
            n_number_of_bytes_to_lock_low: u32,
            n_number_of_bytes_to_lock_high: u32,
            lp_overlapped: *mut Overlapped,
        ) -> i32;
        pub fn UnlockFileEx(
            h_file: *mut c_void,
            dw_reserved: u32,
            n_number_of_bytes_to_unlock_low: u32,
            n_number_of_bytes_to_unlock_high: u32,
            lp_overlapped: *mut Overlapped,
        ) -> i32;
        pub fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *mut c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: *mut c_void,
        ) -> *mut c_void;
        pub fn CreateEventW(
            lp_event_attributes: *mut c_void,
            b_manual_reset: i32,
            b_initial_state: i32,
            lp_name: *const u16,
        ) -> *mut c_void;
        pub fn ResetEvent(h_event: *mut c_void) -> i32;
        pub fn ReadDirectoryChangesW(
            h_directory: *mut c_void,
            lp_buffer: *mut c_void,
            n_buffer_length: u32,
            b_watch_subtree: i32,
            dw_notify_filter: u32,
            lp_bytes_returned: *mut u32,
            lp_overlapped: *mut Overlapped,
            lp_completion_routine: *mut c_void,
        ) -> i32;
        pub fn GetOverlappedResult(
            h_file: *mut c_void,
            lp_overlapped: *mut Overlapped,
            lp_number_of_bytes_transferred: *mut u32,
            b_wait: i32,
        ) -> i32;
        pub fn CancelIoEx(h_file: *mut c_void, lp_overlapped: *mut Overlapped) -> i32;
        pub fn FindFirstFileW(
            lp_file_name: *const u16,
            lp_find_file_data: *mut Win32FindDataW,
        ) -> *mut c_void;
        pub fn FindFirstFileExW(
            lp_file_name: *const u16,
            f_info_level_id: u32,
            lp_find_file_data: *mut Win32FindDataW,
            f_search_op: u32,
            lp_search_filter: *mut c_void,
            dw_additional_flags: u32,
        ) -> *mut c_void;
        pub fn FindNextFileW(
            h_find_file: *mut c_void,
            lp_find_file_data: *mut Win32FindDataW,
        ) -> i32;
        pub fn FindClose(h_find_file: *mut c_void) -> i32;
    }
}

#[cfg(windows)]
fn daemon_job_handle() -> usize {
    use std::sync::OnceLock;
    static JOB: OnceLock<usize> = OnceLock::new();
    *JOB.get_or_init(|| unsafe {
        let h = win_ffi::CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
        if h.is_null() {
            return 0;
        }
        let mut info: win_ffi::JobObjectExtendedLimitInformation = std::mem::zeroed();
        info.basic_limit_information.limit_flags = win_ffi::JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = win_ffi::SetInformationJobObject(
            h,
            win_ffi::JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<win_ffi::JobObjectExtendedLimitInformation>() as u32,
        );
        if ok == 0 {
            let _ = win_ffi::CloseHandle(h);
            return 0;
        }
        h as usize
    })
}

/// Bind a spawned worker child to the daemon's OS-level death-cleanup handle.
/// - Windows: attaches the process to a `KILL_ON_JOB_CLOSE` Job Object.
/// - Linux: `prctl(PR_SET_PDEATHSIG, SIGTERM)` is armed in `configure_worker_command`.
/// - macOS: spawns a zero-CPU `kqueue(EVFILT_PROC, NOTE_EXIT)` reaper helper that
///   watches both daemon PID and child PID and kills the child's process group the
///   instant the daemon dies (even via `SIGKILL`).
pub fn attach_child_to_job(child: &Child) {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        let job = daemon_job_handle();
        if job != 0 {
            unsafe {
                let _ = win_ffi::AssignProcessToJobObject(
                    job as *mut std::ffi::c_void,
                    child.as_raw_handle() as *mut std::ffi::c_void,
                );
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::process::CommandExt;
        if let Ok(exe) = std::env::current_exe() {
            let parent_pid = std::process::id().to_string();
            let child_pid = child.id().to_string();
            let mut reaper = Command::new(exe);
            reaper
                .args(["--reap-on-parent-exit", &parent_pid, &child_pid])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .process_group(0);
            if let Ok(mut reaper_child) = reaper.spawn() {
                // Reap the helper child's exit status in a background thread so
                // repeated worker runs never accumulate POSIX zombie processes.
                thread::spawn(move || {
                    let _ = reaper_child.wait();
                });
            }
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = child;
}

/// macOS kernel-level zero-polling orphan reaper invoked via
/// `paperforge-daemon --reap-on-parent-exit <parent_pid> <child_pid>`.
#[cfg(target_os = "macos")]
pub fn run_macos_kqueue_reaper(parent_pid: u32, child_pid: u32) {
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct KEvent {
        ident: usize,
        filter: i16,
        flags: u16,
        fflags: u32,
        data: isize,
        udata: *mut std::ffi::c_void,
    }
    const EVFILT_PROC: i16 = -5;
    const EV_ADD: u16 = 0x0001;
    const EV_ONESHOT: u16 = 0x0010;
    const NOTE_EXIT: u32 = 0x8000_0000;

    extern "C" {
        fn kqueue() -> i32;
        fn kevent(
            kq: i32,
            changelist: *const KEvent,
            nchanges: i32,
            eventlist: *mut KEvent,
            nevents: i32,
            timeout: *const std::ffi::c_void,
        ) -> i32;
        fn close(fd: i32) -> i32;
    }

    if parent_pid == 0 || child_pid == 0 {
        return;
    }

    let kq = unsafe { kqueue() };
    if kq < 0 {
        // Fallback polling if kqueue fd unavailable
        while is_pid_alive(child_pid, None) {
            if !is_pid_alive(parent_pid, None) {
                kill_pid_tree(child_pid);
                return;
            }
            thread::sleep(Duration::from_millis(150));
        }
        return;
    }

    let make_ev = |pid: u32| KEvent {
        ident: pid as usize,
        filter: EVFILT_PROC,
        flags: EV_ADD | EV_ONESHOT,
        fflags: NOTE_EXIT,
        data: 0,
        udata: std::ptr::null_mut(),
    };

    let parent_ev = make_ev(parent_pid);
    if unsafe { kevent(kq, &parent_ev, 1, std::ptr::null_mut(), 0, std::ptr::null()) } < 0 {
        // Parent already exited before registration -> reap child immediately.
        kill_pid_tree(child_pid);
        unsafe { close(kq) };
        return;
    }

    let child_ev = make_ev(child_pid);
    if unsafe { kevent(kq, &child_ev, 1, std::ptr::null_mut(), 0, std::ptr::null()) } < 0 {
        // Child already exited cleanly.
        unsafe { close(kq) };
        return;
    }

    // Re-check parent liveness after registration to close any tiny fork race.
    if !is_pid_alive(parent_pid, None) {
        kill_pid_tree(child_pid);
        unsafe { close(kq) };
        return;
    }

    let mut fired = KEvent {
        ident: 0,
        filter: 0,
        flags: 0,
        fflags: 0,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    let n = unsafe { kevent(kq, std::ptr::null(), 0, &mut fired, 1, std::ptr::null()) };
    unsafe { close(kq) };
    if n > 0 && fired.ident == parent_pid as usize {
        kill_pid_tree(child_pid);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn run_macos_kqueue_reaper(_parent_pid: u32, _child_pid: u32) {}

pub fn process_rss_bytes() -> u64 {
    #[cfg(windows)]
    unsafe {
        let mut counters = std::mem::zeroed::<win_ffi::ProcessMemoryCounters>();
        counters.cb = std::mem::size_of::<win_ffi::ProcessMemoryCounters>() as u32;
        let ok = win_ffi::K32GetProcessMemoryInfo(
            win_ffi::GetCurrentProcess(),
            &mut counters,
            counters.cb,
        );
        if ok != 0 {
            return counters.working_set_size as u64;
        }
        0
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(statm) = fs::read_to_string("/proc/self/statm") {
            if let Some(res_pages) = statm.split_whitespace().nth(1) {
                if let Ok(pages) = res_pages.parse::<u64>() {
                    return pages.saturating_mul(4096);
                }
            }
        }
        0
    }

    #[cfg(target_os = "macos")]
    {
        let pid_str = std::process::id().to_string();
        if let Ok(out) = Command::new("/bin/ps")
            .args(["-o", "rss=", "-p", &pid_str])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
        {
            if let Ok(s) = String::from_utf8(out.stdout) {
                if let Ok(kb) = s.trim().parse::<u64>() {
                    return kb.saturating_mul(1024);
                }
            }
        }
        0
    }

    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        0
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn is_linux_zombie_stat(stat_text: &str) -> bool {
    if let Some(rparen) = stat_text.rfind(')') {
        if let Some(rest) = stat_text.get(rparen + 2..rparen + 3) {
            return matches!(rest, "Z" | "X" | "x");
        }
    }
    false
}

pub fn is_pid_alive(pid: u32, initial_ppid: Option<u32>) -> bool {
    if pid == 0 {
        return true;
    }

    #[cfg(unix)]
    {
        if let Some(init_ppid) = initial_ppid {
            if pid == init_ppid && std::os::unix::process::parent_id() != init_ppid {
                return false;
            }
        }
    }
    #[cfg(not(unix))]
    let _ = initial_ppid;

    #[cfg(windows)]
    unsafe {
        let handle = win_ffi::OpenProcess(win_ffi::SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return win_ffi::GetLastError() == win_ffi::ERROR_ACCESS_DENIED;
        }
        let rc = win_ffi::WaitForSingleObject(handle, 0);
        let _ = win_ffi::CloseHandle(handle);
        rc == win_ffi::WAIT_TIMEOUT
    }

    #[cfg(unix)]
    {
        #[cfg(target_os = "linux")]
        {
            let stat_path = format!("/proc/{pid}/stat");
            if let Ok(txt) = fs::read_to_string(stat_path) {
                if is_linux_zombie_stat(&txt) {
                    return false;
                }
            }
        }
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        let rc = unsafe { kill(pid as i32, 0) };
        if rc == 0 {
            return true;
        }
        matches!(io::Error::last_os_error().raw_os_error(), Some(1)) // EPERM == 1 => alive
    }
}

#[cfg(target_os = "linux")]
fn is_linux_main_thread() -> bool {
    let pid = std::process::id().to_string();
    fs::read_link("/proc/thread-self")
        .ok()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy() == pid))
        .unwrap_or(false)
}

/// Configure a persistent child worker (e.g. warm `paperforge-embed`) that must
/// outlive the spawning thread on Linux while still staying isolated from console windows.
pub fn configure_persistent_worker_command(cmd: &mut Command) {
    cmd.env("PAPERFORGE_PARENT_PID", std::process::id().to_string());
    cmd.env("PYTHONUTF8", "1");
    cmd.env("PYTHONIOENCODING", "utf-8");

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
}

pub fn configure_worker_command(cmd: &mut Command) {
    // Propagate daemon PID and force UTF-8 stdio in child workers (prevents Windows GBK pipe errors).
    configure_persistent_worker_command(cmd);

    #[cfg(target_os = "linux")]
    // Only bind PR_SET_PDEATHSIG when running on the process main thread.
    // On Linux, PR_SET_PDEATHSIG tracks the calling *thread* TID, so arming it
    // from a short-lived worker thread (e.g. `embed.warmup` or a Deferred RPC)
    // prematurely kills long-lived companions such as `paperforge-embed`.
    if is_linux_main_thread() {
        use std::os::unix::process::CommandExt;
        unsafe {
            extern "C" {
                fn prctl(option: i32, arg2: usize, arg3: usize, arg4: usize, arg5: usize) -> i32;
            }
            const PR_SET_PDEATHSIG: i32 = 1;
            const SIGTERM: usize = 15;
            cmd.pre_exec(|| {
                let _ = prctl(PR_SET_PDEATHSIG, SIGTERM, 0, 0, 0);
                Ok(())
            });
        }
    }
}

fn extract_url_host(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let after_scheme = trimmed
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    let host_port = authority
        .rsplit_once('@')
        .map(|(_, hp)| hp)
        .unwrap_or(authority);
    if host_port.starts_with('[') {
        host_port
            .strip_prefix('[')
            .and_then(|s| s.split_once(']'))
            .map(|(h, _)| h.to_ascii_lowercase())
    } else {
        let h = host_port
            .split_once(':')
            .map(|(h, _)| h)
            .unwrap_or(host_port);
        if h.is_empty() {
            None
        } else {
            Some(h.to_ascii_lowercase())
        }
    }
}

fn should_bypass_proxy(target_url: Option<&str>, no_proxy_raw: Option<&str>) -> bool {
    let Some(host) = target_url.and_then(extract_url_host) else {
        return false;
    };
    if matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1" | "0.0.0.0")
        || host.ends_with(".localhost")
    {
        return true;
    }
    let Some(raw) = no_proxy_raw else {
        return false;
    };
    for entry in raw.split(',') {
        let pat = entry.trim().to_ascii_lowercase();
        if pat.is_empty() {
            continue;
        }
        if pat == "*" {
            return true;
        }
        let pat_host = pat.split(':').next().unwrap_or(&pat);
        let stripped = pat_host.trim_start_matches('.');
        if !stripped.is_empty() && (host == stripped || host.ends_with(&format!(".{stripped}"))) {
            return true;
        }
    }
    false
}

/// Resolve the effective proxy URL for `target_url` from environment variables.
pub fn resolve_proxy_url(target_url: Option<&str>) -> Option<String> {
    let no_proxy = std::env::var("NO_PROXY")
        .or_else(|_| std::env::var("no_proxy"))
        .ok();
    if should_bypass_proxy(target_url, no_proxy.as_deref()) {
        return None;
    }
    for var in [
        "PAPERFORGE_PROXY",
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ] {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Build a `ureq::AgentBuilder` configured with `timeout` and proxy environment variables
/// (`PAPERFORGE_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY`), bypassing loopback & `NO_PROXY` hosts.
pub fn http_agent_builder(timeout: Duration, target_url: Option<&str>) -> ureq::AgentBuilder {
    let mut builder = ureq::AgentBuilder::new().timeout(timeout);
    if let Some(proxy_url) = resolve_proxy_url(target_url) {
        if let Ok(proxy) = ureq::Proxy::new(&proxy_url) {
            builder = builder.proxy(proxy);
        }
    }
    builder
}

pub fn kill_pid_tree(pid: u32) {
    if pid == 0 {
        return;
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }

    #[cfg(unix)]
    {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        const SIGKILL: i32 = 9;
        unsafe {
            let _ = kill(-(pid as i32), SIGKILL);
            let _ = kill(pid as i32, SIGKILL);
        }
    }
}

pub fn kill_process_tree(child: &mut Child) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }
    let pid = child.id();
    kill_pid_tree(pid);
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(windows)]
pub(crate) fn require_space(dir: &Path, required: u64) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    let probe = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let wide: Vec<u16> = probe.as_os_str().encode_wide().chain([0]).collect();
    let mut available = 0;
    // SAFETY: wide is NUL-terminated and available is valid for the call.
    let ok = unsafe {
        win_ffi::GetDiskFreeSpaceExW(wide.as_ptr(), &mut available, std::ptr::null_mut(), std::ptr::null_mut())
    };
    if ok == 0 { return Err(io::Error::last_os_error()); }
    if available < required { return Err(io::Error::from_raw_os_error(112)); }
    Ok(())
}

/// Return `(available_bytes, total_bytes)` for the volume containing `path`.
pub fn disk_space_stats(path: &Path) -> Option<(u64, u64)> {
    let probe = if path.exists() {
        path
    } else {
        path.parent().filter(|p| p.exists())?
    };
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<u16> = probe.as_os_str().encode_wide().chain([0]).collect();
        let mut available: u64 = 0;
        let mut total: u64 = 0;
        let ok = unsafe {
            win_ffi::GetDiskFreeSpaceExW(
                wide.as_ptr(),
                &mut available,
                &mut total,
                std::ptr::null_mut(),
            )
        };
        if ok != 0 {
            Some((available, total))
        } else {
            None
        }
    }
    #[cfg(not(windows))]
    {
        let out = Command::new("df")
            .args(["-kP", &probe.to_string_lossy()])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let last_line = text.lines().rev().find(|l| !l.trim().is_empty())?;
        // POSIX df -kP columns: Filesystem 1024-blocks Used Available Capacity Mounted-on
        let cols: Vec<&str> = last_line.split_whitespace().collect();
        if cols.len() >= 5 {
            // Parse from the right around the % column in case filesystem name has spaces
            if let Some(pct_idx) = cols.iter().position(|c| c.ends_with('%')) {
                if pct_idx >= 3 {
                    let total_kb: u64 = cols[pct_idx - 3].parse().ok()?;
                    let avail_kb: u64 = cols[pct_idx - 1].parse().ok()?;
                    return Some((avail_kb.saturating_mul(1024), total_kb.saturating_mul(1024)));
                }
            }
        }
        None
    }
}

/// Watch `dir` recursively for file/directory changes until `stop` becomes true.
/// Invokes `on_paths` with batches of changed relative paths.
pub fn watch_directory_changes<F>(dir: PathBuf, stop: Arc<AtomicBool>, on_paths: F)
where
    F: Fn(Vec<PathBuf>) + Send + 'static,
{
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
        let h_dir = unsafe {
            win_ffi::CreateFileW(
                wide.as_ptr(),
                win_ffi::FILE_LIST_DIRECTORY,
                win_ffi::FILE_SHARE_READ | win_ffi::FILE_SHARE_WRITE | win_ffi::FILE_SHARE_DELETE,
                std::ptr::null_mut(),
                win_ffi::OPEN_EXISTING,
                win_ffi::FILE_FLAG_BACKUP_SEMANTICS | win_ffi::FILE_FLAG_OVERLAPPED,
                std::ptr::null_mut(),
            )
        };
        if h_dir.is_null() || h_dir == win_ffi::INVALID_HANDLE_VALUE {
            return;
        }
        let h_event = unsafe { win_ffi::CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
        if h_event.is_null() {
            unsafe {
                let _ = win_ffi::CloseHandle(h_dir);
            }
            return;
        }

        let mut buf = vec![0u32; 16 * 1024]; // 64 KiB aligned buffer
        let filter = win_ffi::FILE_NOTIFY_CHANGE_FILE_NAME
            | win_ffi::FILE_NOTIFY_CHANGE_DIR_NAME
            | win_ffi::FILE_NOTIFY_CHANGE_SIZE
            | win_ffi::FILE_NOTIFY_CHANGE_LAST_WRITE;

        while !stop.load(Ordering::Relaxed) {
            unsafe {
                let _ = win_ffi::ResetEvent(h_event);
            }
            let mut ov: win_ffi::Overlapped = unsafe { std::mem::zeroed() };
            ov.h_event = h_event;
            let mut returned: u32 = 0;
            let issued = unsafe {
                win_ffi::ReadDirectoryChangesW(
                    h_dir,
                    buf.as_mut_ptr() as *mut std::ffi::c_void,
                    (buf.len() * 4) as u32,
                    1,
                    filter,
                    &mut returned,
                    &mut ov,
                    std::ptr::null_mut(),
                )
            };
            if issued == 0 {
                break;
            }
            loop {
                if stop.load(Ordering::Relaxed) {
                    unsafe {
                        let _ = win_ffi::CancelIoEx(h_dir, &mut ov);
                    }
                    break;
                }
                let wait = unsafe { win_ffi::WaitForSingleObject(h_event, 250) };
                if wait == win_ffi::WAIT_OBJECT_0 {
                    let mut transferred: u32 = 0;
                    let ok = unsafe { win_ffi::GetOverlappedResult(h_dir, &mut ov, &mut transferred, 0) };
                    if ok != 0 && transferred == 0 {
                        on_paths(vec![PathBuf::from("__OVERFLOW__")]);
                        break;
                    }
                    if ok == 0 {
                        let code = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
                        if code == 1022 {
                            on_paths(vec![PathBuf::from("__OVERFLOW__")]);
                        }
                        break;
                    }
                    if transferred > 0 {
                        let bytes = unsafe {
                            std::slice::from_raw_parts(buf.as_ptr() as *const u8, transferred as usize)
                        };
                        let mut paths = Vec::new();
                        let mut offset = 0usize;
                        while offset + std::mem::size_of::<win_ffi::FileNotifyInformation>() <= bytes.len() {
                            let info = unsafe {
                                &*(bytes.as_ptr().add(offset) as *const win_ffi::FileNotifyInformation)
                            };
                            let name_bytes = info.file_name_length as usize;
                            let name_offset = offset + 12; // offsetof(FILE_NOTIFY_INFORMATION, FileName)
                            if name_offset + name_bytes <= bytes.len() && name_bytes >= 2 {
                                let u16_slice = unsafe {
                                    std::slice::from_raw_parts(
                                        bytes.as_ptr().add(name_offset) as *const u16,
                                        name_bytes / 2,
                                    )
                                };
                                let rel = String::from_utf16_lossy(u16_slice);
                                if !rel.is_empty() {
                                    paths.push(PathBuf::from(rel));
                                }
                            }
                            if info.next_entry_offset == 0 {
                                break;
                            }
                            let next = offset.saturating_add(info.next_entry_offset as usize);
                            if next <= offset {
                                break;
                            }
                            offset = next;
                        }
                        if !paths.is_empty() {
                            on_paths(paths);
                        }
                    }
                    break;
                }
            }
        }
        unsafe {
            let _ = win_ffi::CloseHandle(h_event);
            let _ = win_ffi::CloseHandle(h_dir);
        }
    }

    #[cfg(not(windows))]
    {
        use std::collections::HashMap;
        let subdirs = [
            "",
            "ocr",
            "indexes",
            "indexes/.state-seq.json",
            "indexes/paperforge.db-wal",
            "backups",
            "trash",
            "cache",
            "state",
        ];
        let mut last_mtimes: HashMap<String, Option<SystemTime>> = HashMap::new();
        let collect_targets = |root: &Path| -> Vec<String> {
            let mut list: Vec<String> = subdirs.iter().map(|s| (*s).to_string()).collect();
            if let Ok(rd) = fs::read_dir(root) {
                for ent in rd.flatten().take(2048) {
                    if let Ok(ft) = ent.file_type() {
                        if ft.is_dir() {
                            let name = ent.file_name().to_string_lossy().into_owned();
                            if !list.iter().any(|x| x == &name) {
                                list.push(name);
                            }
                        }
                    }
                }
            }
            list
        };
        let mut targets = collect_targets(&dir);
        for s in &targets {
            let p = if s.is_empty() { dir.clone() } else { dir.join(s) };
            let m = fs::metadata(p).and_then(|md| md.modified()).ok();
            last_mtimes.insert(s.clone(), m);
        }
        let mut tick = 0u8;
        while !stop.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_millis(250));
            if stop.load(Ordering::Relaxed) {
                break;
            }
            tick = tick.wrapping_add(1);
            if tick % 4 != 0 {
                continue;
            }
            if tick % 20 == 0 {
                targets = collect_targets(&dir);
            }
            let mut changed = Vec::new();
            for s in &targets {
                let p = if s.is_empty() { dir.clone() } else { dir.join(s) };
                let m = fs::metadata(p).and_then(|md| md.modified()).ok();
                if last_mtimes.get(s).cloned().flatten() != m {
                    last_mtimes.insert(s.clone(), m);
                    changed.push(PathBuf::from(if s.is_empty() { "." } else { s.as_str() }));
                }
            }
            if !changed.is_empty() {
                on_paths(changed);
            }
        }
    }
}

pub fn atomic_write_bytes(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut target_path = path.to_path_buf();
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)?;
        #[cfg(windows)]
        {
            // Canonicalize parent to a verbatim `\\?\` path when deep so Windows
            // MAX_PATH (260 chars) never breaks atomic temp-file writes or renames.
            if let Ok(canon_parent) = fs::canonicalize(parent) {
                require_space(&canon_parent, data.len() as u64)?;
                if let Some(name) = path.file_name() {
                    if path.as_os_str().len() >= 220 {
                        target_path = canon_parent.join(name);
                    }
                }
            } else {
                require_space(parent, data.len() as u64)?;
            }
        }
    }
    let seq = ATOMIC_WRITE_NONCE.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".pf.{}.{seq}.tmp", std::process::id());
    let tmp_path = target_path.with_file_name(tmp_name);

    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        if let Err(err) = f.write_all(data).and_then(|_| f.sync_all()) {
            drop(f);
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(&target_path) {
            let mode = meta.permissions().mode() & 0o777;
            let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(mode));
        }
    }

    let mut last_err = None;
    for attempt in 0..4 {
        match fs::rename(&tmp_path, &target_path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                thread::sleep(Duration::from_millis(15 * (attempt + 1)));
            }
        }
    }
    let _ = fs::remove_file(&tmp_path);
    Err(last_err.unwrap_or_else(|| io::Error::other("atomic rename failed")))
}

/// Cross-platform advisory file lock compatible with Python `filelock.FileLock`.
pub struct AdvisoryFileLock {
    file: fs::File,
}

impl Drop for AdvisoryFileLock {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            use std::os::windows::io::AsRawHandle;
            let mut ov: win_ffi::Overlapped = std::mem::zeroed();
            let _ = win_ffi::UnlockFileEx(
                self.file.as_raw_handle() as *mut std::ffi::c_void,
                0,
                1,
                0,
                &mut ov,
            );
        }
        #[cfg(unix)]
        unsafe {
            use std::os::unix::io::AsRawFd;
            extern "C" {
                fn flock(fd: i32, operation: i32) -> i32;
            }
            const LOCK_UN: i32 = 8;
            let _ = flock(self.file.as_raw_fd(), LOCK_UN);
        }
    }
}

pub fn acquire_advisory_lock(lock_path: &Path, timeout_ms: u64) -> io::Result<AdvisoryFileLock> {
    if let Some(parent) = lock_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)?;

    let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        let locked = {
            #[cfg(windows)]
            unsafe {
                use std::os::windows::io::AsRawHandle;
                let mut ov: win_ffi::Overlapped = std::mem::zeroed();
                win_ffi::LockFileEx(
                    file.as_raw_handle() as *mut std::ffi::c_void,
                    win_ffi::LOCKFILE_EXCLUSIVE_LOCK | win_ffi::LOCKFILE_FAIL_IMMEDIATELY,
                    0,
                    1,
                    0,
                    &mut ov,
                ) != 0
            }
            #[cfg(unix)]
            unsafe {
                use std::os::unix::io::AsRawFd;
                extern "C" {
                    fn flock(fd: i32, operation: i32) -> i32;
                }
                const LOCK_EX: i32 = 2;
                const LOCK_NB: i32 = 4;
                flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) == 0
            }
            #[cfg(not(any(windows, unix)))]
            {
                true
            }
        };
        if locked {
            return Ok(AdvisoryFileLock { file });
        }
        if std::time::Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("Timed out waiting for lock {}", lock_path.display()),
            ));
        }
        thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn reparse_tag_allows_onedrive_cloud_and_blocks_symlinks_and_junctions() {
        // Real symlinks & directory junctions MUST be classified as true
        assert!(is_symlink_or_mount_reparse_tag(IO_REPARSE_TAG_SYMLINK));
        assert!(is_symlink_or_mount_reparse_tag(IO_REPARSE_TAG_MOUNT_POINT));

        // OneDrive Files On-Demand cloud placeholder tags MUST NOT be treated as symlinks
        for cloud_tag in [
            0x9000_001Au32, // IO_REPARSE_TAG_CLOUD
            0x9000_101A,    // IO_REPARSE_TAG_CLOUD_1
            0x9000_201A,    // IO_REPARSE_TAG_CLOUD_2
            0x9000_301A,    // IO_REPARSE_TAG_CLOUD_3
            0x9000_601A,    // IO_REPARSE_TAG_CLOUD_6
            0x9000_F01A,    // IO_REPARSE_TAG_CLOUD_F
            0x8000_001A,    // IO_REPARSE_TAG_CLOUD_MASK variant
            0x9000_001C,    // IO_REPARSE_TAG_PROJFS
            0x0000_0000,
        ] {
            assert!(
                !is_symlink_or_mount_reparse_tag(cloud_tag),
                "cloud/non-link tag 0x{cloud_tag:08X} must not be treated as symlink"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_junction_detected_via_find_first_file_and_regular_dir_allowed() {
        let base = std::env::temp_dir().join(format!(
            "pf-reparse-win-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        let target_dir = base.join("real_target");
        let junction_dir = base.join("dir_junction");
        fs::create_dir_all(&target_dir).unwrap();
        fs::write(target_dir.join("hello.txt"), b"ok").unwrap();

        let status = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &junction_dir.to_string_lossy(),
                &target_dir.to_string_lossy(),
            ])
            .status()
            .unwrap();
        assert!(status.success(), "mklink /J must succeed without elevation");

        let real_md = fs::symlink_metadata(&target_dir).unwrap();
        assert!(!is_symlink_or_junction(&target_dir, &real_md));
        assert_eq!(windows_reparse_tag(&target_dir), None);

        let junc_md = fs::symlink_metadata(&junction_dir).unwrap();
        assert_eq!(
            windows_reparse_tag(&junction_dir),
            Some(IO_REPARSE_TAG_MOUNT_POINT)
        );
        assert!(is_symlink_or_junction(&junction_dir, &junc_md));

        let _ = fs::remove_dir(&junction_dir);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn atomic_write_bytes_concurrent_same_tick_never_collides() {
        let dir = std::env::temp_dir().join(format!(
            "pf-atomic-concurrent-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("shared.json");

        let mut handles = Vec::new();
        for tid in 0..8usize {
            let p = target.clone();
            handles.push(thread::spawn(move || {
                for iter in 0..10usize {
                    let payload = format!(r#"{{"t":{tid},"i":{iter}}}"#);
                    // On Windows, concurrent rename to the exact same destination may
                    // rarely hit AccessDenied under heavy contention, but must NEVER
                    // hit AlreadyExists from temp-filename collision!
                    if let Err(e) = atomic_write_bytes(&p, payload.as_bytes()) {
                        assert_ne!(
                            e.kind(),
                            io::ErrorKind::AlreadyExists,
                            "temp filename collided on same clock tick: {e}"
                        );
                    }
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert!(target.is_file());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn counting_semaphore_bounds_concurrency_and_recovers_on_panic() {
        let sem = CountingSemaphore::new(4);
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let completed = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for i in 0..12usize {
            let s = sem.clone();
            let a = active.clone();
            let p = peak.clone();
            let c = completed.clone();
            handles.push(thread::spawn(move || {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let _permit = s.acquire();
                    let cur = a.fetch_add(1, Ordering::SeqCst) + 1;
                    p.fetch_max(cur, Ordering::SeqCst);
                    thread::sleep(Duration::from_millis(10));
                    a.fetch_sub(1, Ordering::SeqCst);
                    if i == 2 {
                        panic!("simulated worker panic");
                    }
                    c.fetch_add(1, Ordering::SeqCst);
                }));
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert!(peak.load(Ordering::SeqCst) <= 4, "peak exceeded 4 permits");
        assert_eq!(completed.load(Ordering::SeqCst), 11);
        assert_eq!(active.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn mutex_lock_recover_survives_poisoned_mutex() {
        let m = Arc::new(Mutex::new(41u32));
        let m2 = m.clone();
        let _ = thread::spawn(move || {
            let mut g = m2.lock().unwrap();
            *g = 42;
            panic!("poison mutex intentionally");
        })
        .join();
        assert!(m.is_poisoned());
        assert_eq!(*m.lock_recover(), 42);
    }

    #[test]
    fn proxy_bypass_skips_loopback_and_no_proxy_hosts() {
        assert!(should_bypass_proxy(Some("http://127.0.0.1:11434/api/tags"), None));
        assert!(should_bypass_proxy(Some("http://localhost:8080/v1/models"), None));
        assert!(should_bypass_proxy(Some("http://[::1]:11434/v1/models"), None));
        assert!(should_bypass_proxy(
            Some("https://internal.corp.local/v1/models"),
            Some("foo.bar, .corp.local")
        ));
        assert!(!should_bypass_proxy(
            Some("https://api.openai.com/v1/models"),
            Some("localhost,.corp.local")
        ));
        assert!(should_bypass_proxy(
            Some("https://api.openai.com/v1/models"),
            Some("*")
        ));
    }
}
