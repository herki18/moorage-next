use std::collections::{BTreeMap, HashSet};
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Read, Write};
use std::mem::{self, MaybeUninit};
use std::os::windows::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, exit};
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    BOOL, CloseHandle, ERROR_BROKEN_PIPE, ERROR_FILE_NOT_FOUND, ERROR_IO_PENDING,
    ERROR_MORE_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_NOT_CONNECTED, FALSE, GENERIC_READ,
    GENERIC_WRITE, GetLastError, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE,
    SetHandleInformation, TRUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::{
    EqualSid, GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, PSID,
    SECURITY_ATTRIBUTES, TOKEN_INFORMATION_CLASS, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
    TokenIntegrityLevel, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_OVERLAPPED,
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileInformationByHandle,
    OPEN_EXISTING, ReadFile, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT, WriteFile,
};
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, SetConsoleCtrlHandler,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_BASIC_PROCESS_ID_LIST,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation,
    JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation, QueryInformationJobObject,
    SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::System::Pipes::{
    CreatePipe, GetNamedPipeServerProcessId, WaitNamedPipeW,
};
use windows_sys::Win32::System::ProcessStatus::{
    K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX,
};
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateEventW, CreateProcessW,
    DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess,
    GetExitCodeProcess, INFINITE, InitializeProcThreadAttributeList,
    LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcess, OpenProcessToken, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, ResumeThread, STARTF_USESTDHANDLES,
    STARTUPINFOEXW, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
};

use crate::{
    FIRST_FRAME_TIMEOUT, FRAME_RUN_REQUEST, MAX_REQUEST_FRAME_BYTES, SHIM_VISITED_ENV, SOCKET_ENV,
    ServiceOutcome, ServiceRequest, encode_run_request_json, push_json_string, read_response_loop,
    write_frame,
};

const ROOT_ENV: &str = "MOORAGE_BUILD_ROOT";
const RUNNER_FLAG: &str = "--moorage-job-runner";
const FRAME_RUNNER_STDOUT: u8 = b'o';
const FRAME_RUNNER_STDERR: u8 = b'e';
const FRAME_RUNNER_CONTROL: u8 = b'c';
const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD";

fn to_wide_null(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

fn str_to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[derive(Clone, Copy)]
struct SharedHandle(HANDLE);

// SAFETY: Win32 kernel HANDLEs can be shared across threads with caller synchronization.
unsafe impl Send for SharedHandle {}
// SAFETY: Win32 kernel HANDLEs can be shared across threads with caller synchronization.
unsafe impl Sync for SharedHandle {}

impl SharedHandle {
    fn raw(self) -> HANDLE {
        self.0
    }
}

struct OwnedHandle(HANDLE);

// SAFETY: Win32 kernel HANDLEs (events, pipes, jobs, processes) can be safely transferred across threads.
unsafe impl Send for OwnedHandle {}
// SAFETY: Operations on HANDLEs either synchronize in the kernel or use explicit caller synchronization.
unsafe impl Sync for OwnedHandle {}

impl OwnedHandle {
    fn raw(&self) -> HANDLE {
        self.0
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            // SAFETY: OwnedHandle exclusively owns this handle.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

pub(crate) fn file_identity(path: &Path) -> Option<(u64, u64)> {
    let wide = to_wide_null(path.as_os_str());
    // SAFETY: Opening with 0 access queries metadata without locking or requiring read permission.
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        return None;
    }
    let _guard = OwnedHandle(handle);
    let mut info = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
    // SAFETY: `handle` is valid and `info` points to properly sized storage.
    let ok = unsafe { GetFileInformationByHandle(handle, info.as_mut_ptr()) };
    if ok == 0 {
        return None;
    }
    // SAFETY: `GetFileInformationByHandle` succeeded and initialized `info`.
    let info = unsafe { info.assume_init() };
    let file_index = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
    Some((info.dwVolumeSerialNumber as u64, file_index))
}

fn strip_verbatim_prefix(raw: &str) -> &str {
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        return rest;
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return rest;
    }
    raw
}

fn normalize_windows_dir_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let lossy = resolved.to_string_lossy();
    let stripped = strip_verbatim_prefix(&lossy);
    let mut normalized = stripped.replace('/', "\\").to_ascii_lowercase();
    while normalized.len() > 1
        && normalized.ends_with('\\')
        && !(normalized.len() == 3 && normalized.as_bytes()[1] == b':')
    {
        normalized.pop();
    }
    normalized
}

fn parse_pathext(raw: Option<&str>) -> Vec<String> {
    let source = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_PATHEXT);
    let mut exts = Vec::new();
    for part in source.split(';') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let ext = if trimmed.starts_with('.') {
            trimmed.to_ascii_lowercase()
        } else {
            format!(".{}", trimmed.to_ascii_lowercase())
        };
        if !exts.contains(&ext) {
            exts.push(ext);
        }
    }
    if exts.is_empty() {
        return vec![
            ".com".to_string(),
            ".exe".to_string(),
            ".bat".to_string(),
            ".cmd".to_string(),
        ];
    }
    exts
}

fn find_real_tool_in_dirs_with_pathext(
    tool: &str,
    own: &Path,
    visited: &HashSet<(u64, u64)>,
    dirs: impl IntoIterator<Item = PathBuf>,
    pathext: &[String],
) -> Option<PathBuf> {
    let own_dir_key = own.parent().map(normalize_windows_dir_key);
    let own_file_key = (!own.as_os_str().is_empty()).then(|| normalize_windows_dir_key(own));
    let own_identity = file_identity(own);
    let has_extension = Path::new(tool).extension().is_some();

    for dir in dirs {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if let Some(ref own_dir) = own_dir_key
            && normalize_windows_dir_key(&dir) == *own_dir
        {
            continue;
        }

        let candidates: Vec<PathBuf> = if has_extension {
            vec![dir.join(tool)]
        } else {
            pathext
                .iter()
                .map(|ext| dir.join(format!("{tool}{ext}")))
                .collect()
        };

        for candidate in candidates {
            let Ok(meta) = fs::metadata(&candidate) else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            if let Some(identity) = file_identity(&candidate)
                && (own_identity == Some(identity) || visited.contains(&identity))
            {
                continue;
            }
            if let Some(ref own_key) = own_file_key
                && normalize_windows_dir_key(&candidate) == *own_key
            {
                continue;
            }
            return Some(candidate);
        }
    }
    None
}

fn find_real_tool_in_dirs(
    tool: &str,
    own: &Path,
    visited: &HashSet<(u64, u64)>,
    dirs: impl IntoIterator<Item = PathBuf>,
) -> Option<PathBuf> {
    let pathext_raw = env::var("PATHEXT").ok();
    let pathext = parse_pathext(pathext_raw.as_deref());
    find_real_tool_in_dirs_with_pathext(tool, own, visited, dirs, &pathext)
}

pub(crate) fn real_tool(
    tool: &str,
    own: &Path,
    visited: &HashSet<(u64, u64)>,
) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|p| env::split_paths(&p).collect())
        .unwrap_or_default();

    let user_profile = env::var_os("USERPROFILE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    if tool == "cargo" {
        if let Some(cargo_home) = env::var_os("CARGO_HOME").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(cargo_home).join("bin"));
        }
        if let Some(ref profile) = user_profile {
            dirs.push(profile.join(".cargo").join("bin"));
        }
    } else if tool == "dotnet" {
        if let Some(dotnet_root) = env::var_os("DOTNET_ROOT").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(dotnet_root));
        }
        if let Some(program_files) = env::var_os("ProgramFiles").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(program_files).join("dotnet"));
        }
        if let Some(program_files_x86) =
            env::var_os("ProgramFiles(x86)").filter(|v| !v.is_empty())
        {
            dirs.push(PathBuf::from(program_files_x86).join("dotnet"));
        }
        if let Some(ref profile) = user_profile {
            dirs.push(profile.join(".dotnet"));
        }
    }

    find_real_tool_in_dirs(tool, own, visited, dirs)
}

pub(crate) fn paths_starts_with(path: &Path, base: &Path) -> bool {
    let p = normalize_windows_dir_key(path);
    let b = normalize_windows_dir_key(base);
    if p == b {
        return true;
    }
    if b.ends_with('\\') {
        return p.starts_with(&b);
    }
    p.starts_with(&format!("{b}\\"))
}

pub(crate) fn normalize_windows_pipe_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let normalized = if trimmed.len() >= 9 && trimmed[..9].eq_ignore_ascii_case("//./pipe/") {
        format!(r"\\.\pipe\{}", trimmed[9..].replace('/', "\\"))
    } else {
        trimmed.to_string()
    };
    if normalized.len() <= 9 || !normalized[..9].eq_ignore_ascii_case(r"\\.\pipe\") {
        return None;
    }
    Some(format!(r"\\.\pipe\{}", &normalized[9..]))
}

fn normalize_state_dir_for_hash(raw: &Path) -> String {
    let abs = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(raw)
    };
    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    let lossy = out.to_string_lossy();
    let mut normalized = strip_verbatim_prefix(&lossy)
        .replace('/', "\\")
        .to_ascii_lowercase();
    while normalized.len() > 1
        && normalized.ends_with('\\')
        && !(normalized.len() == 3 && normalized.as_bytes()[1] == b':')
    {
        normalized.pop();
    }
    normalized
}

pub(crate) fn windows_build_pipe_path(state_dir: &Path) -> String {
    let key = normalize_state_dir_for_hash(state_dir);
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in key.as_bytes() {
        hash = (hash ^ (*byte as u64)).wrapping_mul(0x100000001b3);
    }
    format!(r"\\.\pipe\moorage-builds-{hash:016x}")
}

fn resolve_socket_address(
    explicit_socket: Option<&str>,
    explicit_root: Option<&str>,
    local_app_data: Option<&str>,
    user_profile: Option<&str>,
    warn_stderr: &mut impl Write,
) -> Option<String> {
    if let Some(explicit) = explicit_socket.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(pipe) = normalize_windows_pipe_name(explicit) {
            return Some(pipe);
        }
        let _ = writeln!(
            warn_stderr,
            r"[builds] ignoring invalid {SOCKET_ENV}; a \\.\pipe\... path is required."
        );
    }

    let state_dir = explicit_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            local_app_data
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|d| PathBuf::from(d).join("moorage-builds"))
        })
        .or_else(|| {
            user_profile
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|p| PathBuf::from(p).join("AppData").join("Local").join("moorage-builds"))
        })?;

    Some(windows_build_pipe_path(&state_dir))
}

pub(crate) fn default_socket_address() -> Option<String> {
    let explicit_socket = env::var(SOCKET_ENV).ok();
    let explicit_root = env::var(ROOT_ENV).ok();
    let local_app_data = env::var("LOCALAPPDATA").ok();
    let user_profile = env::var("USERPROFILE").ok();
    let mut stderr = io::stderr();
    resolve_socket_address(
        explicit_socket.as_deref(),
        explicit_root.as_deref(),
        local_app_data.as_deref(),
        user_profile.as_deref(),
        &mut stderr,
    )
}

#[derive(Debug, PartialEq, Eq)]
enum PipeConnectError {
    NotFound,
    TimedOut,
    UntrustedServer,
    Other,
}

const SECURITY_MANDATORY_MEDIUM_RID: u32 = 0x2000;

fn query_token_info(token: HANDLE, class: TOKEN_INFORMATION_CLASS) -> Option<Vec<usize>> {
    let mut needed: u32 = 0;
    // SAFETY: Queries required buffer size for `class`.
    unsafe {
        GetTokenInformation(token, class, ptr::null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        return None;
    }
    let word_count = (needed as usize).div_ceil(mem::size_of::<usize>());
    let mut buf = vec![0usize; word_count];
    let mut written: u32 = 0;
    // SAFETY: `buf` is pointer-aligned and sized to at least `needed` bytes.
    let ok = unsafe {
        GetTokenInformation(
            token,
            class,
            buf.as_mut_ptr().cast(),
            (word_count * mem::size_of::<usize>()) as u32,
            &mut written,
        )
    };
    if ok == 0 {
        return None;
    }
    Some(buf)
}

fn token_user_sid(buf: &[usize]) -> PSID {
    // SAFETY: `buf` was populated by `GetTokenInformation(..., TokenUser, ...)` and is pointer-aligned.
    unsafe { (*buf.as_ptr().cast::<TOKEN_USER>()).User.Sid }
}

fn token_integrity_rid(buf: &[usize]) -> Option<u32> {
    // SAFETY: `buf` was populated by `GetTokenInformation(..., TokenIntegrityLevel, ...)` and is pointer-aligned.
    let sid = unsafe { (*buf.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid };
    if sid.is_null() {
        return None;
    }
    // SAFETY: `sid` is a valid mandatory label SID from `GetTokenInformation`.
    let count_ptr = unsafe { GetSidSubAuthorityCount(sid) };
    if count_ptr.is_null() {
        return None;
    }
    // SAFETY: `count_ptr` is non-null and points to the sub-authority count byte.
    let count = unsafe { *count_ptr };
    if count == 0 {
        return None;
    }
    // SAFETY: `(count - 1)` is a valid sub-authority index for `sid`.
    let rid_ptr = unsafe { GetSidSubAuthority(sid, (count - 1) as u32) };
    if rid_ptr.is_null() {
        return None;
    }
    // SAFETY: `rid_ptr` is non-null and points to the integrity level RID.
    Some(unsafe { *rid_ptr })
}

fn query_process_identity(process_handle: HANDLE) -> Option<(Vec<usize>, u32)> {
    let mut token: HANDLE = ptr::null_mut();
    // SAFETY: Opens the process token for read-only user SID and integrity level inspection.
    let ok = unsafe { OpenProcessToken(process_handle, TOKEN_QUERY, &mut token) };
    if ok == 0 || token.is_null() {
        return None;
    }
    let token_guard = OwnedHandle(token);
    let user_buf = query_token_info(token_guard.raw(), TokenUser)?;
    let label_buf = query_token_info(token_guard.raw(), TokenIntegrityLevel)?;
    let integrity_rid = token_integrity_rid(&label_buf)?;
    Some((user_buf, integrity_rid))
}

fn integrity_level_trusted(self_level: u32, server_level: u32) -> bool {
    server_level >= self_level.max(SECURITY_MANDATORY_MEDIUM_RID)
}

fn verify_process_is_current_user(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    // SAFETY: `GetCurrentProcess()` returns a pseudo-handle that must not be closed.
    let Some((self_user, self_integrity)) = query_process_identity(unsafe { GetCurrentProcess() })
    else {
        return false;
    };
    // SAFETY: Opens target process for read-only token query.
    let proc_handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid) };
    if proc_handle.is_null() {
        return false;
    }
    let proc_guard = OwnedHandle(proc_handle);
    let Some((server_user, server_integrity)) = query_process_identity(proc_guard.raw()) else {
        return false;
    };
    if !integrity_level_trusted(self_integrity, server_integrity) {
        return false;
    }
    // SAFETY: Both SID pointers remain valid while `self_user` and `server_user` live.
    unsafe { EqualSid(token_user_sid(&self_user), token_user_sid(&server_user)) != 0 }
}

fn verify_pipe_server_is_current_user(pipe_handle: HANDLE) -> bool {
    let mut server_pid: u32 = 0;
    // SAFETY: `pipe_handle` is a valid connected named pipe client handle.
    let ok = unsafe { GetNamedPipeServerProcessId(pipe_handle, &mut server_pid) };
    if ok == 0 || server_pid == 0 {
        return false;
    }
    verify_process_is_current_user(server_pid)
}

fn create_manual_reset_event() -> io::Result<OwnedHandle> {
    // SAFETY: Creates an anonymous manual-reset unsignaled event.
    let event = unsafe { CreateEventW(ptr::null(), TRUE, FALSE, ptr::null()) };
    if event.is_null() {
        return Err(io::Error::last_os_error());
    }
    Ok(OwnedHandle(event))
}

fn wait_overlapped(
    handle: HANDLE,
    overlapped: &mut OVERLAPPED,
    event: HANDLE,
    timeout: Option<Duration>,
) -> io::Result<usize> {
    let timeout_ms = timeout
        .map(|d| d.as_millis().min(u32::MAX as u128 - 1) as u32)
        .unwrap_or(INFINITE);
    // SAFETY: `event` is a valid event handle owned by caller.
    let wait = unsafe { WaitForSingleObject(event, timeout_ms) };
    if wait == WAIT_OBJECT_0 {
        let mut transferred: u32 = 0;
        // SAFETY: `handle` and `overlapped` remain valid until `GetOverlappedResult` completes.
        let ok = unsafe { GetOverlappedResult(handle, overlapped, &mut transferred, FALSE) };
        if ok != 0 {
            return Ok(transferred as usize);
        }
        // SAFETY: Reads thread-local Win32 error from the immediately preceding API call.
        let err = unsafe { GetLastError() };
        return match err {
            ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED => Ok(0),
            ERROR_MORE_DATA => Ok(transferred as usize),
            _ => Err(io::Error::from_raw_os_error(err as i32)),
        };
    }

    // Cancel pending I/O and block until the kernel stops touching our stack buffer and OVERLAPPED.
    // SAFETY: `handle` and `overlapped` are valid; blocking `GetOverlappedResult` guarantees safe cleanup.
    unsafe {
        CancelIoEx(handle, overlapped);
        let mut transferred: u32 = 0;
        let _ = GetOverlappedResult(handle, overlapped, &mut transferred, TRUE);
    }
    if wait == WAIT_TIMEOUT {
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "named pipe operation timed out",
        ))
    } else {
        Err(io::Error::last_os_error())
    }
}

fn overlapped_read(
    handle: HANDLE,
    buf: &mut [u8],
    timeout: Option<Duration>,
) -> io::Result<usize> {
    if buf.is_empty() {
        return Ok(0);
    }
    let event = create_manual_reset_event()?;
    let mut overlapped: OVERLAPPED = unsafe { mem::zeroed() };
    overlapped.hEvent = event.raw();
    let len = buf.len().min(u32::MAX as usize) as u32;
    let mut immediate: u32 = 0;

    // SAFETY: `buf` and `overlapped` stay pinned on the stack until the overlapped op completes or cancels.
    let ok = unsafe {
        ReadFile(
            handle,
            buf.as_mut_ptr(),
            len,
            &mut immediate,
            &mut overlapped,
        )
    };
    if ok != 0 {
        return Ok(immediate as usize);
    }
    // SAFETY: Reads thread-local error from `ReadFile`.
    let err = unsafe { GetLastError() };
    match err {
        ERROR_IO_PENDING => wait_overlapped(handle, &mut overlapped, event.raw(), timeout),
        ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED => Ok(0),
        ERROR_MORE_DATA => Ok(immediate as usize),
        _ => Err(io::Error::from_raw_os_error(err as i32)),
    }
}

fn overlapped_write(
    handle: HANDLE,
    buf: &[u8],
    timeout: Option<Duration>,
) -> io::Result<usize> {
    if buf.is_empty() {
        return Ok(0);
    }
    let event = create_manual_reset_event()?;
    let mut overlapped: OVERLAPPED = unsafe { mem::zeroed() };
    overlapped.hEvent = event.raw();
    let len = buf.len().min(u32::MAX as usize) as u32;
    let mut immediate: u32 = 0;

    // SAFETY: `buf` and `overlapped` stay pinned on the stack until the overlapped op completes or cancels.
    let ok = unsafe { WriteFile(handle, buf.as_ptr(), len, &mut immediate, &mut overlapped) };
    if ok != 0 {
        return Ok(immediate as usize);
    }
    // SAFETY: Reads thread-local error from `WriteFile`.
    let err = unsafe { GetLastError() };
    match err {
        ERROR_IO_PENDING => wait_overlapped(handle, &mut overlapped, event.raw(), timeout),
        _ => Err(io::Error::from_raw_os_error(err as i32)),
    }
}

fn connect_named_pipe(address: &str, timeout: Duration) -> Result<OwnedHandle, PipeConnectError> {
    let wide = str_to_wide_null(address);
    let deadline = Instant::now() + timeout;

    loop {
        // Cap impersonation at Identification so a squatting pipe server cannot impersonate us.
        // SAFETY: `wide` is NUL-terminated UTF-16; handle is non-inheritable (`lpSecurityAttributes = null`).
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                ptr::null_mut(),
            )
        };
        if handle != INVALID_HANDLE_VALUE && !handle.is_null() {
            let owned = OwnedHandle(handle);
            if !verify_pipe_server_is_current_user(owned.raw()) {
                return Err(PipeConnectError::UntrustedServer);
            }
            return Ok(owned);
        }
        // SAFETY: Reads thread-local error from `CreateFileW`.
        let err = unsafe { GetLastError() };
        match err {
            ERROR_FILE_NOT_FOUND => return Err(PipeConnectError::NotFound),
            ERROR_PIPE_BUSY => {
                let now = Instant::now();
                if now >= deadline {
                    return Err(PipeConnectError::TimedOut);
                }
                let remaining = deadline.saturating_duration_since(now);
                let wait_ms = remaining.as_millis().clamp(1, 250) as u32;
                // SAFETY: `wide` is NUL-terminated UTF-16.
                unsafe {
                    WaitNamedPipeW(wide.as_ptr(), wait_ms);
                }
            }
            _ => return Err(PipeConnectError::Other),
        }
    }
}

struct PipeClientStream {
    handle: OwnedHandle,
    write_timeout: Option<Duration>,
    read_timeout: Option<Duration>,
    read_timeout_enabled: Arc<AtomicBool>,
}

impl Read for PipeClientStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let timeout = if self.read_timeout_enabled.load(Ordering::Relaxed) {
            self.read_timeout
        } else {
            None
        };
        overlapped_read(self.handle.raw(), buf, timeout)
    }
}

impl Write for PipeClientStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        overlapped_write(self.handle.raw(), buf, self.write_timeout)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn through_service_pipe(
    handle: OwnedHandle,
    request: &ServiceRequest<'_>,
    first_frame_timeout: Duration,
    stdout: &mut impl Write,
    stderr: &mut impl Write,
) -> ServiceOutcome {
    let payload = encode_run_request_json(
        request.tool,
        request.real,
        request.cwd,
        request.args,
        request.env_map,
    );
    if payload.len() > MAX_REQUEST_FRAME_BYTES {
        return ServiceOutcome::Bypass("request exceeds size limit".to_string());
    }
    let read_timeout_enabled = Arc::new(AtomicBool::new(true));
    let mut stream = PipeClientStream {
        handle,
        write_timeout: Some(first_frame_timeout),
        read_timeout: Some(first_frame_timeout),
        read_timeout_enabled: Arc::clone(&read_timeout_enabled),
    };
    if write_frame(&mut stream, FRAME_RUN_REQUEST, payload.as_bytes()).is_err() {
        return ServiceOutcome::Bypass("build service did not accept request".to_string());
    }
    stream.write_timeout = None;
    read_response_loop(
        &mut stream,
        stdout,
        stderr,
        request.redirect_stdout_to_stderr,
        || {
            read_timeout_enabled.store(false, Ordering::Relaxed);
        },
    )
}

pub(crate) fn through_service(
    address: Option<&str>,
    request: &ServiceRequest<'_>,
) -> ServiceOutcome {
    let Some(address) = address else {
        return ServiceOutcome::NoService;
    };
    let handle = match connect_named_pipe(address, FIRST_FRAME_TIMEOUT) {
        Ok(h) => h,
        Err(PipeConnectError::NotFound | PipeConnectError::Other) => {
            return ServiceOutcome::NoService;
        }
        Err(PipeConnectError::TimedOut) => {
            return ServiceOutcome::Bypass("build service did not respond in time".to_string());
        }
        Err(PipeConnectError::UntrustedServer) => {
            return ServiceOutcome::Bypass(
                "build service pipe is owned by another user".to_string(),
            );
        }
    };
    let mut stdout = io::stdout();
    let mut stderr = io::stderr();
    through_service_pipe(
        handle,
        request,
        FIRST_FRAME_TIMEOUT,
        &mut stdout,
        &mut stderr,
    )
}

unsafe extern "system" fn ignore_ctrl_c(_ctrl_type: u32) -> BOOL {
    TRUE
}

pub(crate) fn run_real(
    real: &Path,
    args: &[String],
    env_override: Option<&BTreeMap<String, String>>,
    visited_env: Option<&str>,
) -> ! {
    // Let the child process receive and handle Ctrl-C cleanly while we wait for its exit code.
    // SAFETY: `ignore_ctrl_c` matches `PHANDLER_ROUTINE`.
    unsafe {
        SetConsoleCtrlHandler(Some(ignore_ctrl_c), TRUE);
    }

    let mut command = Command::new(real);
    command.args(args);
    if let Some(env_map) = env_override {
        command.env_clear();
        command.envs(env_map);
    }
    if let Some(visited) = visited_env {
        command.env(SHIM_VISITED_ENV, visited);
    }
    match command.status() {
        Ok(status) => exit(status.code().unwrap_or(1)),
        Err(error) => {
            eprintln!("[builds] could not start {}: {error}", real.display());
            exit(127)
        }
    }
}

pub(crate) fn maybe_run_internal_mode(tool: &str, args: &[String]) {
    if tool == "t3-build-shim" && args.first().map(String::as_str) == Some(RUNNER_FLAG) {
        let code = run_job_runner(&args[1..]);
        exit(code);
    }
}

// ============================================================================
// Hidden Windows Job Object Runner (`t3-build-shim.exe --moorage-job-runner`)
// ============================================================================

#[derive(Debug, PartialEq, Eq)]
enum JsonValue {
    Null,
    Bool(bool),
    Number(String),
    String(String),
    Array(Vec<JsonValue>),
    Object(BTreeMap<String, JsonValue>),
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn next_byte(&mut self) -> Result<u8, String> {
        let b = self.peek().ok_or_else(|| "unexpected EOF in JSON".to_string())?;
        self.pos += 1;
        Ok(b)
    }

    fn parse_value(&mut self) -> Result<JsonValue, String> {
        self.skip_ws();
        match self.peek() {
            Some(b'{') => self.parse_object(),
            Some(b'[') => self.parse_array(),
            Some(b'"') => self.parse_string().map(JsonValue::String),
            Some(b't') => {
                self.expect_literal(b"true")?;
                Ok(JsonValue::Bool(true))
            }
            Some(b'f') => {
                self.expect_literal(b"false")?;
                Ok(JsonValue::Bool(false))
            }
            Some(b'n') => {
                self.expect_literal(b"null")?;
                Ok(JsonValue::Null)
            }
            Some(b'-' | b'0'..=b'9') => self.parse_number(),
            Some(other) => Err(format!("unexpected byte 0x{other:02x} in JSON")),
            None => Err("unexpected EOF in JSON".to_string()),
        }
    }

    fn expect_literal(&mut self, lit: &[u8]) -> Result<(), String> {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Ok(())
        } else {
            Err("invalid JSON literal".to_string())
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.pos + 4 > self.bytes.len() {
            return Err("truncated \\u escape".to_string());
        }
        let hex = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
            .map_err(|_| "invalid \\u escape".to_string())?;
        self.pos += 4;
        u16::from_str_radix(hex, 16).map_err(|_| "invalid hex in \\u escape".to_string())
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if self.next_byte()? != b'"' {
            return Err("expected '\"'".to_string());
        }
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                self.pos += 1;
                let esc = self.next_byte()?;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\x08'),
                    b'f' => out.push('\x0c'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if self.pos + 2 <= self.bytes.len()
                                && self.bytes[self.pos] == b'\\'
                                && self.bytes[self.pos + 1] == b'u'
                            {
                                self.pos += 2;
                                let low = self.parse_hex4()?;
                                if (0xDC00..=0xDFFF).contains(&low) {
                                    let combined = 0x10000
                                        + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                    if let Some(ch) = char::from_u32(combined) {
                                        out.push(ch);
                                        continue;
                                    }
                                }
                            }
                            out.push(char::REPLACEMENT_CHARACTER);
                        } else if let Some(ch) = char::from_u32(code as u32) {
                            out.push(ch);
                        } else {
                            out.push(char::REPLACEMENT_CHARACTER);
                        }
                    }
                    _ => return Err("invalid JSON escape".to_string()),
                }
                continue;
            }
            // Copy UTF-8 span up to next quote or backslash.
            let start = self.pos;
            while self.pos < self.bytes.len()
                && self.bytes[self.pos] != b'"'
                && self.bytes[self.pos] != b'\\'
            {
                self.pos += 1;
            }
            let slice = std::str::from_utf8(&self.bytes[start..self.pos])
                .map_err(|_| "invalid UTF-8 in JSON string".to_string())?;
            out.push_str(slice);
        }
        Err("unterminated JSON string".to_string())
    }

    fn parse_number(&mut self) -> Result<JsonValue, String> {
        let start = self.pos;
        while self.pos < self.bytes.len()
            && matches!(
                self.bytes[self.pos],
                b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E'
            )
        {
            self.pos += 1;
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| "invalid number".to_string())?;
        Ok(JsonValue::Number(s.to_string()))
    }

    fn parse_array(&mut self) -> Result<JsonValue, String> {
        self.pos += 1; // '['
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonValue::Array(items));
        }
        loop {
            items.push(self.parse_value()?);
            self.skip_ws();
            match self.next_byte()? {
                b',' => continue,
                b']' => return Ok(JsonValue::Array(items)),
                _ => return Err("expected ',' or ']' in JSON array".to_string()),
            }
        }
    }

    fn parse_object(&mut self) -> Result<JsonValue, String> {
        self.pos += 1; // '{'
        let mut map = BTreeMap::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonValue::Object(map));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.next_byte()? != b':' {
                return Err("expected ':' in JSON object".to_string());
            }
            let val = self.parse_value()?;
            map.insert(key, val);
            self.skip_ws();
            match self.next_byte()? {
                b',' => continue,
                b'}' => return Ok(JsonValue::Object(map)),
                _ => return Err("expected ',' or '}' in JSON object".to_string()),
            }
        }
    }
}

fn parse_json(input: &str) -> Result<JsonValue, String> {
    let mut parser = JsonParser::new(input);
    let value = parser.parse_value()?;
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Err("trailing bytes in JSON".to_string());
    }
    Ok(value)
}

struct StartRequest {
    real: String,
    cwd: String,
    args: Vec<String>,
    env: BTreeMap<String, String>,
}

fn parse_start_request(line: &str) -> Result<StartRequest, String> {
    let JsonValue::Object(mut obj) = parse_json(line)? else {
        return Err("start message must be a JSON object".to_string());
    };
    let Some(JsonValue::String(kind)) = obj.remove("type") else {
        return Err("missing type field".to_string());
    };
    if kind != "start" {
        return Err(format!("expected start message, got {kind}"));
    }
    let Some(JsonValue::String(real)) = obj.remove("real") else {
        return Err("missing real field".to_string());
    };
    let Some(JsonValue::String(cwd)) = obj.remove("cwd") else {
        return Err("missing cwd field".to_string());
    };
    let Some(JsonValue::Array(raw_args)) = obj.remove("args") else {
        return Err("missing args field".to_string());
    };
    let mut args = Vec::with_capacity(raw_args.len());
    for item in raw_args {
        match item {
            JsonValue::String(s) => args.push(s),
            _ => return Err("args must be strings".to_string()),
        }
    }
    let Some(JsonValue::Object(raw_env)) = obj.remove("env") else {
        return Err("missing env field".to_string());
    };
    let mut env_map = BTreeMap::new();
    for (k, v) in raw_env {
        match v {
            JsonValue::String(s) => {
                env_map.insert(k, s);
            }
            _ => return Err("env values must be strings".to_string()),
        }
    }
    Ok(StartRequest {
        real,
        cwd,
        args,
        env: env_map,
    })
}

fn append_windows_arg(out: &mut String, arg: &str) {
    let needs_quotes = arg.is_empty() || arg.bytes().any(|b| matches!(b, b' ' | b'\t' | b'"'));
    if !needs_quotes {
        out.push_str(arg);
        return;
    }
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
}

fn append_windows_cmd_arg(out: &mut String, arg: &str) {
    if arg.is_empty() {
        out.push_str("\"\"");
        return;
    }
    let needs_quoting = arg.bytes().any(|b| {
        matches!(
            b,
            b' ' | b'\t'
                | b'"'
                | b'&'
                | b'|'
                | b'<'
                | b'>'
                | b'^'
                | b'%'
                | b'!'
                | b'('
                | b')'
                | b';'
                | b','
                | b'='
        )
    });
    if !needs_quoting {
        out.push_str(arg);
        return;
    }
    // Keep metacharacters inside quotes, double internal quotes (`""`) to preserve cmd.exe quote
    // parity while decoding to `"` in MSVC/UCRT, and step outside quotes only for `%` as `^%`
    // so cmd.exe never expands `%VAR%`.
    let mut in_quotes = false;
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '%' {
            if in_quotes {
                for _ in 0..(backslashes * 2) {
                    out.push('\\');
                }
                backslashes = 0;
                out.push('"');
                in_quotes = false;
            } else {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
            }
            out.push_str("^%");
            continue;
        }
        if !in_quotes {
            out.push('"');
            in_quotes = true;
        }
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2) {
                out.push('\\');
            }
            backslashes = 0;
            out.push_str("\"\"");
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    if in_quotes {
        for _ in 0..(backslashes * 2) {
            out.push('\\');
        }
        out.push('"');
    } else {
        for _ in 0..backslashes {
            out.push('\\');
        }
    }
}

fn build_windows_command_line(
    real: &str,
    args: &[String],
) -> Result<(Option<String>, String), String> {
    let lower = real.to_ascii_lowercase();
    if lower.ends_with(".cmd") || lower.ends_with(".bat") {
        if real.contains(['\r', '\n', '\0'])
            || args.iter().any(|a| a.contains(['\r', '\n', '\0']))
        {
            return Err(
                "batch file arguments cannot contain CR, LF, or NUL characters".to_string(),
            );
        }
        let comspec = env::var("ComSpec")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| r"C:\Windows\System32\cmd.exe".to_string());
        let mut inner = String::new();
        append_windows_cmd_arg(&mut inner, real);
        for arg in args {
            inner.push(' ');
            append_windows_cmd_arg(&mut inner, arg);
        }
        let mut cmdline = String::new();
        append_windows_arg(&mut cmdline, &comspec);
        cmdline.push_str(" /d /v:off /s /c \"");
        cmdline.push_str(&inner);
        cmdline.push('"');
        return Ok((Some(comspec), cmdline));
    }

    let mut cmdline = String::new();
    append_windows_arg(&mut cmdline, real);
    for arg in args {
        cmdline.push(' ');
        append_windows_arg(&mut cmdline, arg);
    }
    Ok((Some(real.to_string()), cmdline))
}

fn build_windows_env_block(env_map: &BTreeMap<String, String>) -> Vec<u16> {
    let mut entries: Vec<(&str, &str)> = env_map
        .iter()
        .filter(|(k, v)| !k.is_empty() && !k.contains('=') && !k.contains('\0') && !v.contains('\0'))
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    entries.sort_by(|(a, _), (b, _)| {
        a.to_uppercase()
            .encode_utf16()
            .cmp(b.to_uppercase().encode_utf16())
    });

    let mut block = Vec::new();
    for (k, v) in entries {
        block.extend(k.encode_utf16());
        block.push(b'=' as u16);
        block.extend(v.encode_utf16());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

fn write_all_handle(handle: HANDLE, mut buf: &[u8]) -> io::Result<()> {
    while !buf.is_empty() {
        let len = buf.len().min(u32::MAX as usize) as u32;
        let mut written: u32 = 0;
        // SAFETY: `handle` is a valid synchronous anonymous pipe write handle and `buf` is readable.
        let ok = unsafe { WriteFile(handle, buf.as_ptr(), len, &mut written, ptr::null_mut()) };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        if written == 0 {
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "failed to write to runner stdout pipe",
            ));
        }
        buf = &buf[written as usize..];
    }
    Ok(())
}

fn send_runner_frame(
    stdout_handle: SharedHandle,
    write_lock: &Mutex<()>,
    kind: u8,
    payload: &[u8],
) -> io::Result<()> {
    let _guard = write_lock.lock().unwrap_or_else(|e| e.into_inner());
    let mut header = [0u8; 5];
    header[0] = kind;
    header[1..5].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    write_all_handle(stdout_handle.raw(), &header)?;
    if !payload.is_empty() {
        write_all_handle(stdout_handle.raw(), payload)?;
    }
    Ok(())
}

fn send_runner_control(
    stdout_handle: SharedHandle,
    write_lock: &Mutex<()>,
    json: &str,
) -> io::Result<()> {
    send_runner_frame(stdout_handle, write_lock, FRAME_RUNNER_CONTROL, json.as_bytes())
}

fn send_spawn_error(stdout_handle: SharedHandle, write_lock: &Mutex<()>, message: &str) {
    let mut out = String::from("{\"type\":\"spawn-error\",\"message\":");
    push_json_string(&mut out, message);
    out.push('}');
    let _ = send_runner_control(stdout_handle, write_lock, &out);
}

struct StdinLineReader {
    handle: SharedHandle,
    buf: Vec<u8>,
}

impl StdinLineReader {
    fn new(handle: SharedHandle) -> Self {
        Self {
            handle,
            buf: Vec::new(),
        }
    }

    fn read_line(&mut self) -> io::Result<Option<String>> {
        let mut chunk = [0u8; 4096];
        loop {
            if let Some(pos) = self.buf.iter().position(|&b| b == b'\n') {
                let mut line_bytes: Vec<u8> = self.buf.drain(..=pos).collect();
                while matches!(line_bytes.last(), Some(b'\n' | b'\r')) {
                    line_bytes.pop();
                }
                return Ok(Some(String::from_utf8_lossy(&line_bytes).into_owned()));
            }
            let mut read_bytes: u32 = 0;
            // SAFETY: `self.handle` is a valid synchronous stdin pipe handle and `chunk` is writable.
            let ok = unsafe {
                ReadFile(
                    self.handle.raw(),
                    chunk.as_mut_ptr(),
                    chunk.len() as u32,
                    &mut read_bytes,
                    ptr::null_mut(),
                )
            };
            if ok == 0 {
                // SAFETY: Reads thread-local Win32 error from `ReadFile`.
                let err = unsafe { GetLastError() };
                if err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED {
                    if self.buf.is_empty() {
                        return Ok(None);
                    }
                    let line_bytes = mem::take(&mut self.buf);
                    return Ok(Some(String::from_utf8_lossy(&line_bytes).into_owned()));
                }
                return Err(io::Error::from_raw_os_error(err as i32));
            }
            if read_bytes == 0 {
                if self.buf.is_empty() {
                    return Ok(None);
                }
                let line_bytes = mem::take(&mut self.buf);
                return Ok(Some(String::from_utf8_lossy(&line_bytes).into_owned()));
            }
            self.buf.extend_from_slice(&chunk[..read_bytes as usize]);
            if self.buf.len() > 2 * 1024 * 1024 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "control line exceeds limit",
                ));
            }
        }
    }
}

fn query_job_peak_memory(job: HANDLE) -> Option<u64> {
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { mem::zeroed() };
    let mut ret_len = 0u32;
    // SAFETY: `job` is valid and `info` matches `JobObjectExtendedLimitInformation`.
    let ok = unsafe {
        QueryInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&mut info as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            &mut ret_len,
        )
    };
    if ok == 0 {
        return None;
    }
    let peak = info.PeakJobMemoryUsed as u64;
    Some(peak)
}

fn query_job_current_memory(job: HANDLE) -> Option<u64> {
    let mut capacity: usize = 64;
    loop {
        let header_size = mem::size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
        let extra = capacity.saturating_sub(1) * mem::size_of::<usize>();
        let total_bytes = header_size + extra;
        let word_count = total_bytes.div_ceil(mem::size_of::<usize>());
        let mut storage = vec![0usize; word_count];
        let mut ret_len = 0u32;
        // SAFETY: `storage` is aligned for `usize` (and thus `JOBOBJECT_BASIC_PROCESS_ID_LIST`) and sized to `total_bytes`.
        let ok = unsafe {
            QueryInformationJobObject(
                job,
                JobObjectBasicProcessIdList,
                storage.as_mut_ptr().cast(),
                total_bytes as u32,
                &mut ret_len,
            )
        };
        if ok == 0 {
            // SAFETY: Reads error from `QueryInformationJobObject`.
            let err = unsafe { GetLastError() };
            if err == ERROR_MORE_DATA && capacity < 4096 {
                capacity *= 2;
                continue;
            }
            return None;
        }
        // SAFETY: `storage` was populated by `QueryInformationJobObject`.
        let list_ptr = storage.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
        let count = unsafe { (*list_ptr).NumberOfProcessIdsInList as usize };
        if count == 0 {
            return None;
        }
        let pids_ptr = unsafe { ptr::addr_of!((*list_ptr).ProcessIdList) }.cast::<usize>();
        let mut total: u64 = 0;
        let mut any = false;
        for idx in 0..count {
            // SAFETY: `count` <= `capacity` elements written into `storage`.
            let pid = unsafe { *pids_ptr.add(idx) } as u32;
            // SAFETY: Opens process for read-only memory query.
            let proc_handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid) };
            if proc_handle.is_null() {
                continue;
            }
            let _proc_guard = OwnedHandle(proc_handle);
            let mut counters: PROCESS_MEMORY_COUNTERS_EX = unsafe { mem::zeroed() };
            counters.cb = mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
            // SAFETY: `proc_handle` has `PROCESS_QUERY_LIMITED_INFORMATION` and `counters.cb` is set.
            let mem_ok = unsafe {
                K32GetProcessMemoryInfo(
                    proc_handle,
                    (&mut counters as *mut PROCESS_MEMORY_COUNTERS_EX).cast(),
                    counters.cb,
                )
            };
            if mem_ok != 0 {
                // `PrivateUsage` is commit charge, matching `PeakJobMemoryUsed`'s accounting unit.
                total = total.saturating_add(counters.PrivateUsage as u64);
                any = true;
            }
        }
        return any.then_some(total);
    }
}

fn query_job_memory(job: HANDLE) -> (Option<u64>, Option<u64>) {
    let current = query_job_current_memory(job);
    let job_peak = query_job_peak_memory(job);
    let peak = match (job_peak, current) {
        (Some(p), Some(c)) => Some(p.max(c)),
        (Some(p), None) => Some(p),
        (None, Some(c)) => Some(c),
        (None, None) => None,
    };
    (current, peak)
}

fn terminate_and_drain_job(job: HANDLE) {
    // SAFETY: `job` is a valid Job Object handle.
    unsafe {
        let _ = TerminateJobObject(job, 1);
    }
    for _ in 0..200 {
        let mut acct: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { mem::zeroed() };
        let mut ret_len = 0u32;
        // SAFETY: `job` is valid and `acct` matches `JobObjectBasicAccountingInformation`.
        let ok = unsafe {
            QueryInformationJobObject(
                job,
                JobObjectBasicAccountingInformation,
                (&mut acct as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                &mut ret_len,
            )
        };
        if ok == 0 || acct.ActiveProcesses == 0 {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn create_build_job() -> io::Result<OwnedHandle> {
    // SAFETY: Creates an anonymous non-inheritable Job Object.
    let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
    if job.is_null() {
        return Err(io::Error::last_os_error());
    }
    let guard = OwnedHandle(job);
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { mem::zeroed() };
    // Kill all processes when job handle closes; intentionally do NOT grant BREAKAWAY_OK.
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: `job` is valid and `info` matches `JobObjectExtendedLimitInformation`.
    let ok = unsafe {
        SetInformationJobObject(
            guard.raw(),
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(guard)
}

fn open_inheritable_nul() -> io::Result<OwnedHandle> {
    let nul = str_to_wide_null(r"\\.\NUL");
    let sa = SECURITY_ATTRIBUTES {
        nLength: mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: ptr::null_mut(),
        bInheritHandle: TRUE,
    };
    // SAFETY: Opens NUL device with inheritable handle for child stdin.
    let handle = unsafe {
        CreateFileW(
            nul.as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            &sa,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    Ok(OwnedHandle(handle))
}

fn create_child_output_pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
    let mut read_handle: HANDLE = ptr::null_mut();
    let mut write_handle: HANDLE = ptr::null_mut();
    // SAFETY: Creates an anonymous pipe with both ends non-inheritable by default.
    let ok = unsafe { CreatePipe(&mut read_handle, &mut write_handle, ptr::null(), 0) };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let read = OwnedHandle(read_handle);
    let write = OwnedHandle(write_handle);
    // Mark only the write end inheritable so the build child never inherits the read end.
    // SAFETY: `write` is a valid pipe handle.
    let inherit_ok =
        unsafe { SetHandleInformation(write.raw(), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) };
    if inherit_ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((read, write))
}

struct SpawnedChild {
    process: OwnedHandle,
    pid: u32,
    stdout_read: OwnedHandle,
    stderr_read: OwnedHandle,
}

fn spawn_suspended_in_job(job: HANDLE, req: &StartRequest) -> Result<SpawnedChild, String> {
    let nul_stdin = open_inheritable_nul().map_err(|e| format!("open NUL failed: {e}"))?;
    let (stdout_read, stdout_write) =
        create_child_output_pipe().map_err(|e| format!("CreatePipe(stdout) failed: {e}"))?;
    let (stderr_read, stderr_write) =
        create_child_output_pipe().map_err(|e| format!("CreatePipe(stderr) failed: {e}"))?;

    let mut inherit_handles: Vec<HANDLE> =
        vec![nul_stdin.raw(), stdout_write.raw(), stderr_write.raw()];

    let mut attr_list_size: usize = 0;
    // SAFETY: Queries required byte size for a 1-entry attribute list.
    unsafe {
        InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut attr_list_size);
    }
    let mut attr_buf = vec![0usize; attr_list_size.div_ceil(mem::size_of::<usize>())];
    let attr_list = attr_buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
    // SAFETY: `attr_buf` is aligned and sized to `attr_list_size`.
    let init_ok =
        unsafe { InitializeProcThreadAttributeList(attr_list, 1, 0, &mut attr_list_size) };
    if init_ok == 0 {
        return Err(format!(
            "InitializeProcThreadAttributeList failed: {}",
            io::Error::last_os_error()
        ));
    }

    struct AttrListGuard(LPPROC_THREAD_ATTRIBUTE_LIST);
    impl Drop for AttrListGuard {
        fn drop(&mut self) {
            // SAFETY: Matches `InitializeProcThreadAttributeList`.
            unsafe {
                DeleteProcThreadAttributeList(self.0);
            }
        }
    }
    let _attr_guard = AttrListGuard(attr_list);

    // SAFETY: Restricts handle inheritance strictly to `[nul_stdin, stdout_write, stderr_write]`,
    // keeping Job, runner stdin, runner stdout, and pipe read ends private.
    let upd_ok = unsafe {
        UpdateProcThreadAttribute(
            attr_list,
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            inherit_handles.as_mut_ptr().cast(),
            inherit_handles.len() * mem::size_of::<HANDLE>(),
            ptr::null_mut(),
            ptr::null_mut(),
        )
    };
    if upd_ok == 0 {
        return Err(format!(
            "UpdateProcThreadAttribute failed: {}",
            io::Error::last_os_error()
        ));
    }

    let mut startup: STARTUPINFOEXW = unsafe { mem::zeroed() };
    startup.StartupInfo.cb = mem::size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = nul_stdin.raw();
    startup.StartupInfo.hStdOutput = stdout_write.raw();
    startup.StartupInfo.hStdError = stderr_write.raw();
    startup.lpAttributeList = attr_list;

    let (app_opt, cmdline) = build_windows_command_line(&req.real, &req.args)?;
    let app_wide = app_opt.as_deref().map(str_to_wide_null);
    let mut cmdline_wide = str_to_wide_null(&cmdline);
    let cwd_wide = str_to_wide_null(&req.cwd);
    let mut env_block = build_windows_env_block(&req.env);

    let mut pi: PROCESS_INFORMATION = unsafe { mem::zeroed() };
    let flags =
        CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT;

    // SAFETY: All wide buffers and startup info stay alive for the duration of `CreateProcessW`.
    let created = unsafe {
        CreateProcessW(
            app_wide.as_ref().map_or(ptr::null(), |v| v.as_ptr()),
            cmdline_wide.as_mut_ptr(),
            ptr::null(),
            ptr::null(),
            TRUE,
            flags,
            env_block.as_mut_ptr().cast(),
            cwd_wide.as_ptr(),
            &startup.StartupInfo,
            &mut pi,
        )
    };
    if created == 0 {
        return Err(format!(
            "CreateProcessW failed: {}",
            io::Error::last_os_error()
        ));
    }

    let process = OwnedHandle(pi.hProcess);
    let thread_handle = OwnedHandle(pi.hThread);

    // Close the runner's copies of child stdio write ends so relay threads observe EOF once the job drains.
    drop(stdout_write);
    drop(stderr_write);
    drop(nul_stdin);

    // Assign suspended process to the Job Object BEFORE resuming so no child can ever escape.
    // SAFETY: `job` and `process` are valid handles.
    let assigned = unsafe { AssignProcessToJobObject(job, process.raw()) };
    if assigned == 0 {
        let err = io::Error::last_os_error();
        // SAFETY: Process never resumed; terminate it immediately on assignment failure.
        unsafe {
            let _ = TerminateProcess(process.raw(), 1);
        }
        return Err(format!("AssignProcessToJobObject failed: {err}"));
    }

    // SAFETY: Resumes the main thread now that the process is bound to the Job Object.
    let resumed = unsafe { ResumeThread(thread_handle.raw()) };
    if resumed == u32::MAX {
        let err = io::Error::last_os_error();
        terminate_and_drain_job(job);
        return Err(format!("ResumeThread failed: {err}"));
    }

    Ok(SpawnedChild {
        process,
        pid: pi.dwProcessId,
        stdout_read,
        stderr_read,
    })
}

fn relay_child_pipe(
    read_handle: OwnedHandle,
    kind: u8,
    runner_stdout: SharedHandle,
    write_lock: Arc<Mutex<()>>,
) {
    let mut buf = [0u8; 5 + 16 * 1024];
    buf[0] = kind;
    loop {
        let mut read_bytes: u32 = 0;
        // SAFETY: `read_handle` is a valid anonymous pipe read handle and `buf[5..]` is writable.
        let ok = unsafe {
            ReadFile(
                read_handle.raw(),
                buf[5..].as_mut_ptr(),
                (buf.len() - 5) as u32,
                &mut read_bytes,
                ptr::null_mut(),
            )
        };
        if ok == 0 || read_bytes == 0 {
            break;
        }
        buf[1..5].copy_from_slice(&read_bytes.to_le_bytes());
        let _guard = write_lock.lock().unwrap_or_else(|e| e.into_inner());
        if write_all_handle(runner_stdout.raw(), &buf[..5 + read_bytes as usize]).is_err() {
            break;
        }
    }
}

fn run_job_runner(_args: &[String]) -> i32 {
    // SAFETY: Queries inherited anonymous stdio pipes provided by the build service.
    let stdin_raw = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
    let stdout_raw = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    if stdin_raw.is_null()
        || stdin_raw == INVALID_HANDLE_VALUE
        || stdout_raw.is_null()
        || stdout_raw == INVALID_HANDLE_VALUE
    {
        return 2;
    }
    let stdin_handle = SharedHandle(stdin_raw);
    let stdout_handle = SharedHandle(stdout_raw);
    let write_lock = Arc::new(Mutex::new(()));
    let mut reader = StdinLineReader::new(stdin_handle);

    let start_line = match reader.read_line() {
        Ok(Some(line)) => line,
        _ => return 2,
    };
    let req = match parse_start_request(&start_line) {
        Ok(r) => r,
        Err(msg) => {
            send_spawn_error(stdout_handle, &write_lock, &msg);
            return 2;
        }
    };

    let job = match create_build_job() {
        Ok(j) => Arc::new(j),
        Err(err) => {
            send_spawn_error(
                stdout_handle,
                &write_lock,
                &format!("CreateJobObjectW failed: {err}"),
            );
            return 1;
        }
    };

    let child = match spawn_suspended_in_job(job.raw(), &req) {
        Ok(c) => c,
        Err(msg) => {
            send_spawn_error(stdout_handle, &write_lock, &msg);
            return 1;
        }
    };

    if send_runner_control(
        stdout_handle,
        &write_lock,
        &format!("{{\"type\":\"started\",\"pid\":{}}}", child.pid),
    )
    .is_err()
    {
        terminate_and_drain_job(job.raw());
        return 1;
    }

    let stdout_relay = {
        let lock = Arc::clone(&write_lock);
        let read_handle = child.stdout_read;
        thread::spawn(move || {
            relay_child_pipe(read_handle, FRAME_RUNNER_STDOUT, stdout_handle, lock);
        })
    };
    let stderr_relay = {
        let lock = Arc::clone(&write_lock);
        let read_handle = child.stderr_read;
        thread::spawn(move || {
            relay_child_pipe(read_handle, FRAME_RUNNER_STDERR, stdout_handle, lock);
        })
    };

    let main_finished = Arc::new(AtomicBool::new(false));
    let control_job = Arc::clone(&job);
    let control_write_lock = Arc::clone(&write_lock);
    let control_finished = Arc::clone(&main_finished);

    thread::spawn(move || {
        loop {
            match reader.read_line() {
                Ok(Some(line)) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(JsonValue::Object(obj)) = parse_json(trimmed) else {
                        continue;
                    };
                    let Some(JsonValue::String(kind)) = obj.get("type") else {
                        continue;
                    };
                    match kind.as_str() {
                        "sample" => {
                            let (current, peak) = query_job_memory(control_job.raw());
                            let mut resp = String::from("{\"type\":\"memory\"");
                            if let Some(c) = current {
                                resp.push_str(&format!(",\"currentBytes\":{c}"));
                            }
                            if let Some(p) = peak {
                                resp.push_str(&format!(",\"peakBytes\":{p}"));
                            }
                            resp.push('}');
                            let _ = send_runner_control(stdout_handle, &control_write_lock, &resp);
                        }
                        "terminate" => {
                            terminate_and_drain_job(control_job.raw());
                        }
                        _ => {}
                    }
                }
                Ok(None) | Err(_) => {
                    // Service closed stdin or died: kill entire job immediately.
                    if !control_finished.load(Ordering::SeqCst) {
                        terminate_and_drain_job(control_job.raw());
                        exit(1);
                    }
                    return;
                }
            }
        }
    });

    // Wait for the primary build process to exit.
    // SAFETY: `child.process` is a valid process handle.
    unsafe {
        WaitForSingleObject(child.process.raw(), INFINITE);
    }

    let mut raw_code: u32 = 1;
    // SAFETY: `child.process` has exited.
    unsafe {
        let _ = GetExitCodeProcess(child.process.raw(), &mut raw_code);
    }
    let exit_code = raw_code as i32;

    // Sample peak memory before and after draining detached helpers in the job.
    let pre_peak = query_job_peak_memory(job.raw());
    terminate_and_drain_job(job.raw());
    let post_peak = query_job_peak_memory(job.raw());
    let final_peak = match (pre_peak, post_peak) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };

    // Wait for output relays to flush all remaining child bytes before sending the final exit message.
    let _ = stdout_relay.join();
    let _ = stderr_relay.join();

    main_finished.store(true, Ordering::SeqCst);

    let mut exit_msg = format!("{{\"type\":\"exited\",\"exitCode\":{exit_code}");
    if let Some(peak) = final_peak {
        exit_msg.push_str(&format!(",\"peakBytes\":{peak}"));
    }
    exit_msg.push('}');
    let _ = send_runner_control(stdout_handle, &write_lock, &exit_msg);

    exit_code
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::make_temp_dir;

    #[test]
    fn skips_own_folder_and_respects_pathext_on_windows() {
        let root = make_temp_dir("win-real-tool");
        let shim_dir = root.join("builds-bin");
        let cmd_dir = root.join("cmd-dir");
        let exe_dir = root.join("exe-dir");
        for dir in [&shim_dir, &cmd_dir, &exe_dir] {
            fs::create_dir_all(dir).unwrap();
        }

        let own_shim = shim_dir.join("cargo.exe");
        fs::write(&own_shim, "shim").unwrap();

        let real_cmd = cmd_dir.join("cargo.cmd");
        fs::write(&real_cmd, "@echo off\r\n").unwrap();

        let real_exe = exe_dir.join("cargo.exe");
        fs::write(&real_exe, "real").unwrap();

        let pathext = parse_pathext(Some(".COM;.EXE;.BAT;.CMD"));
        let visited = HashSet::new();

        // Skips own folder completely and finds cargo.cmd in cmd_dir via PATHEXT.
        let found_cmd = find_real_tool_in_dirs_with_pathext(
            "cargo",
            &own_shim,
            &visited,
            vec![shim_dir.clone(), cmd_dir.clone(), exe_dir.clone()],
            &pathext,
        );
        assert_eq!(found_cmd, Some(real_cmd));

        // Respects PATHEXT ordering within a single folder (.exe before .cmd).
        let mixed_dir = root.join("mixed");
        fs::create_dir_all(&mixed_dir).unwrap();
        let mixed_cmd = mixed_dir.join("cargo.cmd");
        let mixed_exe = mixed_dir.join("cargo.exe");
        fs::write(&mixed_cmd, "@echo off\r\n").unwrap();
        fs::write(&mixed_exe, "real-exe").unwrap();
        let found_exe = find_real_tool_in_dirs_with_pathext(
            "cargo",
            &own_shim,
            &visited,
            vec![shim_dir, mixed_dir],
            &pathext,
        );
        assert_eq!(found_exe, Some(mixed_exe));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_windows_named_pipe_deterministically() {
        let mut warn = Vec::new();
        let pipe = resolve_socket_address(
            None,
            None,
            Some(r"C:\Users\Alice\AppData\Local"),
            Some(r"C:\Users\Alice"),
            &mut warn,
        )
        .unwrap();
        assert!(pipe.starts_with(r"\\.\pipe\moorage-builds-"));
        assert!(warn.is_empty());

        // Case-insensitive and trailing slash normalization matches RuntimePaths.ts.
        let same = windows_build_pipe_path(Path::new(r"c:/users/alice/appdata/local/moorage-builds\"));
        assert_eq!(same, pipe);

        // Explicit valid named pipe overrides; //./pipe/ normalizes to \\.\pipe\.
        assert_eq!(
            resolve_socket_address(
                Some(r"\\.\pipe\custom-test"),
                None,
                Some(r"C:\Users\Alice\AppData\Local"),
                None,
                &mut warn,
            ),
            Some(r"\\.\pipe\custom-test".to_string())
        );
        assert_eq!(
            resolve_socket_address(
                Some("//./pipe/custom-slash"),
                None,
                Some(r"C:\Users\Alice\AppData\Local"),
                None,
                &mut warn,
            ),
            Some(r"\\.\pipe\custom-slash".to_string())
        );

        // Non-pipe explicit socket warns and falls back.
        let fallback = resolve_socket_address(
            Some(r"C:\not-a-pipe\service.sock"),
            None,
            Some(r"C:\Users\Alice\AppData\Local"),
            None,
            &mut warn,
        );
        assert_eq!(fallback, Some(pipe));
        assert!(String::from_utf8_lossy(&warn).contains("ignoring invalid MOORAGE_BUILD_SOCKET"));
    }

    #[test]
    fn parses_runner_start_json_with_escapes() {
        let raw = r#"{"type":"start","real":"C:\\Program Files\\cargo.exe","cwd":"C:\\repo","args":["build","--msg=\"hi\""],"env":{"FOO":"a\nb\\c"}}"#;
        let req = parse_start_request(raw).unwrap();
        assert_eq!(req.real, r"C:\Program Files\cargo.exe");
        assert_eq!(req.cwd, r"C:\repo");
        assert_eq!(req.args, vec!["build", "--msg=\"hi\""]);
        assert_eq!(req.env.get("FOO").map(String::as_str), Some("a\nb\\c"));
    }

    #[test]
    fn quotes_windows_command_line_args() {
        let (_, cmd) = build_windows_command_line(
            r"C:\Program Files\cargo.exe",
            &[
                "build".to_string(),
                r#"--arg="quoted""#.to_string(),
                r"C:\path with space\".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(
            cmd,
            r#""C:\Program Files\cargo.exe" build "--arg=\"quoted\"" "C:\path with space\\""#
        );
    }

    #[test]
    fn escapes_cmd_batch_args_with_metacharacters_and_percent() {
        let root = make_temp_dir("win-cmd-escape");
        let ps1 = root.join("print-args.ps1");
        let bat = root.join("echo-args.cmd");
        let marker = root.join("injected.txt");
        fs::write(&ps1, "[Console]::Out.Write(($args -join '|'))\r\n").unwrap();
        fs::write(
            &bat,
            format!(
                "@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File \"{}\" %*\r\n",
                ps1.display()
            ),
        )
        .unwrap();

        let verbatim_args = vec![
            "a&b".to_string(),
            "%T3_TEST_SECRET%".to_string(),
            "x&%T3_TEST_SECRET%|y<z>^w!v!".to_string(),
            r#"--msg="quoted""#.to_string(),
        ];
        let injection_arg = format!("p\" & echo BAD > \"{}\" & \"q", marker.display());

        let (app, cmdline) =
            build_windows_command_line(bat.to_str().unwrap(), &verbatim_args).unwrap();
        assert!(app.unwrap().to_ascii_lowercase().ends_with("cmd.exe"));
        assert!(cmdline.contains(" /d /v:off /s /c "));
        assert!(cmdline.contains("\"a&b\""));
        assert!(cmdline.contains("^%\"T3_TEST_SECRET\"^%"));

        // Reject CR/LF in batch arguments rather than letting cmd.exe execute a second line.
        assert!(
            build_windows_command_line(bat.to_str().unwrap(), &["ok\necho bad".to_string()])
                .is_err()
        );

        let run_bat = |run_args: &[String]| {
            let job = create_build_job().unwrap();
            let mut env_map = BTreeMap::new();
            for key in ["SystemRoot", "ComSpec", "PATH", "Path", "TEMP", "TMP"] {
                if let Ok(val) = env::var(key) {
                    env_map.insert(key.to_string(), val);
                }
            }
            env_map.insert("T3_TEST_SECRET".to_string(), "MUST_NOT_EXPAND".to_string());
            let req = StartRequest {
                real: bat.to_string_lossy().into_owned(),
                cwd: root.to_string_lossy().into_owned(),
                args: run_args.to_vec(),
                env: env_map,
            };
            let child = spawn_suspended_in_job(job.raw(), &req).unwrap();
            let read_all = |h: OwnedHandle| {
                let mut out = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    let mut n = 0u32;
                    let ok = unsafe {
                        ReadFile(
                            h.raw(),
                            buf.as_mut_ptr(),
                            buf.len() as u32,
                            &mut n,
                            ptr::null_mut(),
                        )
                    };
                    if ok == 0 || n == 0 {
                        break;
                    }
                    out.extend_from_slice(&buf[..n as usize]);
                }
                out
            };
            let stderr_thread = thread::spawn(move || read_all(child.stderr_read));
            let out = read_all(child.stdout_read);
            let err = stderr_thread.join().unwrap();
            unsafe {
                WaitForSingleObject(child.process.raw(), INFINITE);
            }
            terminate_and_drain_job(job.raw());
            (
                String::from_utf8_lossy(&out).trim().to_string(),
                String::from_utf8_lossy(&err).trim().to_string(),
            )
        };

        // Execute through spawn_suspended_in_job with a fake env var to prove verbatim args and zero expansion.
        let (stdout, stderr) = run_bat(&verbatim_args);
        assert!(
            !stdout.contains("MUST_NOT_EXPAND"),
            "env var expanded in stdout: {stdout}"
        );
        assert_eq!(stdout, verbatim_args.join("|"), "stderr: {stderr}");

        // Quote + `&` injection payload must never execute the redirected command even through `%*`.
        let (inj_out, _) = run_bat(&[injection_arg]);
        assert!(!marker.exists(), "command injection created marker file");
        assert!(!inj_out.contains("MUST_NOT_EXPAND"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn verifies_process_identity_for_named_pipe_server() {
        assert!(verify_process_is_current_user(std::process::id()));
        // PID 0 (System Idle) and PID 4 (System) must never be accepted as the current user.
        assert!(!verify_process_is_current_user(0));
        assert!(!verify_process_is_current_user(4));
    }

    #[test]
    fn requires_server_integrity_at_least_self_and_medium() {
        const UNTRUSTED: u32 = 0x0000;
        const LOW: u32 = 0x1000;
        const MEDIUM: u32 = SECURITY_MANDATORY_MEDIUM_RID;
        const HIGH: u32 = 0x3000;

        // Low/untrusted servers are always rejected, even when the caller is Low.
        assert!(!integrity_level_trusted(MEDIUM, UNTRUSTED));
        assert!(!integrity_level_trusted(MEDIUM, LOW));
        assert!(!integrity_level_trusted(LOW, LOW));

        // Same-or-higher integrity at or above Medium is accepted.
        assert!(integrity_level_trusted(LOW, MEDIUM));
        assert!(integrity_level_trusted(MEDIUM, MEDIUM));
        assert!(integrity_level_trusted(MEDIUM, HIGH));
        assert!(integrity_level_trusted(HIGH, HIGH));

        // Elevated shim must not trust a lower-integrity Medium server.
        assert!(!integrity_level_trusted(HIGH, MEDIUM));
    }

    #[test]
    fn hashes_non_ascii_state_dir_with_ascii_only_lowercasing() {
        // Must match RuntimePaths.ts (`windowsBuildPipePath`) exactly: ASCII A-Z lowercased, Ü untouched.
        let pipe = windows_build_pipe_path(Path::new(r"C:\Users\Ülo\AppData\Local\moorage-builds"));
        assert_eq!(pipe, r"\\.\pipe\moorage-builds-9aff6e444f99ee34");
    }
}
