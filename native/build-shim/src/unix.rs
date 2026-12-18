use std::collections::{BTreeMap, HashSet};
use std::env;
use std::ffi::{CStr, OsStr, c_char, c_int};
use std::fs;
use std::io::{self, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, exit};
use std::ptr;
use std::time::Duration;

use crate::{
    FIRST_FRAME_TIMEOUT, FRAME_RUN_REQUEST, MAX_REQUEST_FRAME_BYTES, SHIM_VISITED_ENV, SOCKET_ENV,
    ServiceOutcome, ServiceRequest, encode_run_request_json, read_response_loop, write_frame,
};

#[repr(C)]
struct Passwd {
    pw_name: *mut c_char,
    pw_passwd: *mut c_char,
    pw_uid: u32,
    pw_gid: u32,
    pw_gecos: *mut c_char,
    pw_dir: *mut c_char,
    pw_shell: *mut c_char,
}

const ERANGE: c_int = 34;

unsafe extern "C" {
    fn getuid() -> u32;
    fn getpwuid_r(
        uid: u32,
        pwd: *mut Passwd,
        buf: *mut c_char,
        buflen: usize,
        result: *mut *mut Passwd,
    ) -> c_int;
}

pub(crate) fn current_uid() -> u32 {
    // SAFETY: POSIX getuid() takes no arguments and cannot fail.
    unsafe { getuid() }
}

pub(crate) fn passwd_home_dir(uid: u32) -> Option<PathBuf> {
    let mut buf_len = 4096usize;
    while buf_len <= 64 * 1024 {
        let mut pwd = Passwd {
            pw_name: ptr::null_mut(),
            pw_passwd: ptr::null_mut(),
            pw_uid: 0,
            pw_gid: 0,
            pw_gecos: ptr::null_mut(),
            pw_dir: ptr::null_mut(),
            pw_shell: ptr::null_mut(),
        };
        let mut buf = vec![0u8; buf_len];
        let mut result: *mut Passwd = ptr::null_mut();
        // SAFETY: `pwd`, `buf`, and `result` are valid for the call and Linux `struct passwd` matches `Passwd`.
        let rc = unsafe {
            getpwuid_r(
                uid,
                &mut pwd,
                buf.as_mut_ptr().cast::<c_char>(),
                buf.len(),
                &mut result,
            )
        };
        if rc == ERANGE {
            buf_len *= 2;
            continue;
        }
        if rc != 0 || result.is_null() || pwd.pw_dir.is_null() {
            return None;
        }
        // SAFETY: `getpwuid_r` populated a NUL-terminated string inside `buf`.
        let bytes = unsafe { CStr::from_ptr(pwd.pw_dir) }.to_bytes();
        if bytes.is_empty() {
            return None;
        }
        return Some(PathBuf::from(OsStr::from_bytes(bytes)));
    }
    None
}

fn resolve_home_dir(uid: u32) -> Option<PathBuf> {
    env::var("HOME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| passwd_home_dir(uid))
}

pub(crate) fn file_identity(path: &Path) -> Option<(u64, u64)> {
    fs::metadata(path).ok().map(|m| (m.dev(), m.ino()))
}

fn is_executable_file(path: &Path) -> Option<fs::Metadata> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    if meta.permissions().mode() & 0o111 == 0 {
        return None;
    }
    Some(meta)
}

pub(crate) fn find_real_tool_in_dirs(
    tool: &str,
    own: &Path,
    visited: &HashSet<(u64, u64)>,
    dirs: impl IntoIterator<Item = PathBuf>,
) -> Option<PathBuf> {
    let own_canonical = fs::canonicalize(own).ok();
    let own_identity = file_identity(own);

    for dir in dirs {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(tool);
        let Some(meta) = is_executable_file(&candidate) else {
            continue;
        };
        let identity = (meta.dev(), meta.ino());
        if own_identity == Some(identity) || visited.contains(&identity) {
            continue;
        }
        if let Some(ref own_canon) = own_canonical
            && fs::canonicalize(&candidate).ok().as_ref() == Some(own_canon)
        {
            continue;
        }
        return Some(candidate);
    }
    None
}

pub(crate) fn real_tool(
    tool: &str,
    own: &Path,
    visited: &HashSet<(u64, u64)>,
) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|p| env::split_paths(&p).collect())
        .unwrap_or_default();

    // Login shells can drop user toolchain folders from PATH.
    let home = resolve_home_dir(current_uid());
    if tool == "cargo" {
        if let Some(cargo_home) = env::var_os("CARGO_HOME").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(cargo_home).join("bin"));
        }
        if let Some(ref home_dir) = home {
            dirs.push(home_dir.join(".cargo").join("bin"));
        }
    } else if tool == "dotnet" {
        if let Some(dotnet_root) = env::var_os("DOTNET_ROOT").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(dotnet_root));
        }
        if let Some(ref home_dir) = home {
            dirs.push(home_dir.join(".dotnet"));
        }
    }

    find_real_tool_in_dirs(tool, own, visited, dirs)
}

fn is_usable_run_user_dir(dir: &Path, uid: u32) -> bool {
    fs::symlink_metadata(dir)
        .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.is_dir() && meta.uid() == uid)
}

pub(crate) fn resolve_socket_address(
    explicit_socket: Option<&str>,
    uid: u32,
    run_user_base: &Path,
    home: Option<&Path>,
    warn_stderr: &mut impl Write,
) -> Option<String> {
    if let Some(explicit) = explicit_socket.map(str::trim).filter(|s| !s.is_empty()) {
        if Path::new(explicit).is_absolute() {
            return Some(explicit.to_string());
        }
        let _ = writeln!(
            warn_stderr,
            "[builds] ignoring relative {SOCKET_ENV}; an absolute path is required."
        );
    }
    let run_user_dir = run_user_base.join(uid.to_string());
    if is_usable_run_user_dir(&run_user_dir, uid) {
        return Some(
            run_user_dir
                .join("moorage-builds")
                .join("service.sock")
                .to_string_lossy()
                .into_owned(),
        );
    }
    home.map(|home_dir| {
        home_dir
            .join(".local")
            .join("state")
            .join("moorage-builds")
            .join("service.sock")
            .to_string_lossy()
            .into_owned()
    })
}

pub(crate) fn default_socket_address() -> Option<String> {
    let explicit = env::var(SOCKET_ENV).ok();
    let uid = current_uid();
    let home = resolve_home_dir(uid);
    let mut stderr = io::stderr();
    resolve_socket_address(
        explicit.as_deref(),
        uid,
        Path::new("/run/user"),
        home.as_deref(),
        &mut stderr,
    )
}

pub(crate) fn through_service_stream(
    conn: &mut UnixStream,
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
    let _ = conn.set_write_timeout(Some(first_frame_timeout));
    if write_frame(conn, FRAME_RUN_REQUEST, payload.as_bytes()).is_err() {
        return ServiceOutcome::Bypass("build service did not accept request".to_string());
    }
    let _ = conn.set_write_timeout(None);
    let _ = conn.set_read_timeout(Some(first_frame_timeout));
    let clear_conn = conn.try_clone().ok();
    read_response_loop(
        conn,
        stdout,
        stderr,
        request.redirect_stdout_to_stderr,
        || {
            if let Some(ref cloned) = clear_conn {
                let _ = cloned.set_read_timeout(None);
            }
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
    let Ok(mut conn) = UnixStream::connect(address) else {
        return ServiceOutcome::NoService;
    };
    let mut stdout = io::stdout();
    let mut stderr = io::stderr();
    through_service_stream(
        &mut conn,
        request,
        FIRST_FRAME_TIMEOUT,
        &mut stdout,
        &mut stderr,
    )
}

pub(crate) fn run_real(
    real: &Path,
    args: &[String],
    env_override: Option<&BTreeMap<String, String>>,
    visited_env: Option<&str>,
) -> ! {
    let mut command = Command::new(real);
    command.args(args);
    if let Some(env_map) = env_override {
        command.env_clear();
        command.envs(env_map);
    }
    if let Some(visited) = visited_env {
        command.env(SHIM_VISITED_ENV, visited);
    }
    let error = command.exec();
    eprintln!("[builds] could not start {}: {error}", real.display());
    exit(127)
}

pub(crate) fn paths_starts_with(path: &Path, base: &Path) -> bool {
    path.starts_with(base)
}

pub(crate) fn maybe_run_internal_mode(_tool: &str, _args: &[String]) {}
