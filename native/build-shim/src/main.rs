//! Stand-in binary for build tools (`cargo`, `dotnet`) on Linux.
//! Sends heavy commands through the build service queue and runs everything else directly.

use std::collections::{BTreeMap, HashSet};
use std::env;
use std::ffi::{CStr, OsStr, OsString, c_char, c_int};
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio, exit};
use std::ptr;
use std::time::Duration;

const INSIDE_ENV: &str = "MOORAGE_BUILD_INSIDE";
const SOCKET_ENV: &str = "MOORAGE_BUILD_SOCKET";
const SHIM_VISITED_ENV: &str = "MOORAGE_BUILD_SHIM_VISITED";
const CARGO_TARGET_DIR_ENVS: &[&str] = &["CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR"];

const FRAME_RUN_REQUEST: u8 = b'R';
const FRAME_ACK: u8 = b'a';
const FRAME_STDOUT: u8 = b'o';
const FRAME_STDERR: u8 = b'e';
const FRAME_EXIT: u8 = b'x';
const FRAME_BYPASS: u8 = b'b';
const FRAME_ERROR: u8 = b'E';

const MAX_REQUEST_FRAME_BYTES: usize = 1024 * 1024;
const MAX_RESPONSE_FRAME_BYTES: usize = 4 * 1024 * 1024;
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(10);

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

fn current_uid() -> u32 {
    // SAFETY: POSIX getuid() takes no arguments and cannot fail.
    unsafe { getuid() }
}

fn passwd_home_dir(uid: u32) -> Option<PathBuf> {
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

#[derive(Debug, PartialEq, Eq)]
enum Action {
    Direct,
    Queue,
    BuildThenRun {
        build_args: Vec<String>,
        run_args_after_build: Vec<String>,
    },
}

#[derive(Debug, PartialEq, Eq)]
enum ServiceOutcome {
    Exited(i32),
    NoService,
    Bypass(String),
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

fn parse_visited_identities(raw: Option<&str>) -> HashSet<(u64, u64)> {
    let mut visited = HashSet::new();
    let Some(raw) = raw else {
        return visited;
    };
    for token in raw.split(',') {
        let Some((dev, ino)) = token.trim().split_once(':') else {
            continue;
        };
        if let (Ok(dev), Ok(ino)) = (dev.parse::<u64>(), ino.parse::<u64>()) {
            visited.insert((dev, ino));
        }
    }
    visited
}

fn next_visited_env(own: &Path, existing: Option<&str>) -> Option<String> {
    let own_identity = fs::metadata(own).ok().map(|m| (m.dev(), m.ino()));
    let mut entries: Vec<String> = existing
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();
    if let Some((dev, ino)) = own_identity {
        let token = format!("{dev}:{ino}");
        if !entries.iter().any(|item| item == &token) {
            entries.push(token);
        }
    }
    if entries.is_empty() {
        None
    } else {
        Some(entries.join(","))
    }
}

fn find_real_tools_in_dirs(
    tool: &str,
    own: &Path,
    visited: &HashSet<(u64, u64)>,
    dirs: impl IntoIterator<Item = PathBuf>,
) -> Vec<PathBuf> {
    let own_canonical = fs::canonicalize(own).ok();
    let own_identity = fs::metadata(own).ok().map(|m| (m.dev(), m.ino()));
    let mut seen = HashSet::new();
    let mut found = Vec::new();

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
        if seen.insert(identity) {
            found.push(candidate);
        }
    }
    found
}

/// Only the dotnet install that has the SDK a `global.json` pins can build there, and only dotnet
/// knows its roll-forward rules, so each install is asked. If none can, the first one shows its error.
fn pick_dotnet(candidates: Vec<PathBuf>, cwd: &Path, visited_env: Option<&str>) -> Option<PathBuf> {
    let has_global_json = cwd.ancestors().any(|dir| dir.join("global.json").is_file());
    if candidates.len() < 2 || !has_global_json {
        return candidates.into_iter().next();
    }
    let satisfied = candidates.iter().position(|candidate| {
        let mut command = Command::new(candidate);
        command
            .arg("--version")
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // A candidate can be another stand-in; this stops it from calling back here.
        if let Some(visited) = visited_env {
            command.env(SHIM_VISITED_ENV, visited);
        }
        command.status().is_ok_and(|status| status.success())
    });
    candidates.into_iter().nth(satisfied.unwrap_or(0))
}

fn real_tool(
    tool: &str,
    own: &Path,
    visited: &HashSet<(u64, u64)>,
    visited_env: Option<&str>,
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

    let candidates = find_real_tools_in_dirs(tool, own, visited, dirs);
    match env::current_dir() {
        Ok(cwd) if tool == "dotnet" => pick_dotnet(candidates, &cwd, visited_env),
        _ => candidates.into_iter().next(),
    }
}

fn is_help_flag(tool: &str, arg: &str) -> bool {
    match tool {
        "cargo" => matches!(arg, "-h" | "--help"),
        "dotnet" => matches!(arg, "-h" | "--help" | "-?" | "/?" | "/h"),
        _ => matches!(arg, "-h" | "--help"),
    }
}

fn subcommand_index(tool: &str, before_sep: &[String]) -> Option<usize> {
    let valued: &[&str] = match tool {
        "cargo" => &["-C", "-Z", "--config", "--color", "--explain"],
        "dotnet" => &[
            "--additionalprobingpath",
            "--additional-deps",
            "--depsfile",
            "--runtimeconfig",
            "--fx-version",
            "--roll-forward",
            "--arch",
            "-a",
            "--os",
        ],
        _ => &[],
    };
    let mut i = 0;
    while i < before_sep.len() {
        let a = before_sep[i].as_str();
        if valued.contains(&a) {
            i += 2;
        } else if a.starts_with('-') || (tool == "cargo" && a.starts_with('+')) {
            i += 1;
        } else {
            return Some(i);
        }
    }
    None
}

fn is_small_subcommand(tool: &str, subcmd: &str) -> bool {
    match tool {
        "cargo" => matches!(
            subcmd,
            "version"
                | "help"
                | "tree"
                | "fmt"
                | "metadata"
                | "locate-project"
                | "pkgid"
                | "read-manifest"
                | "verify-project"
                | "search"
                | "login"
                | "logout"
                | "owner"
                | "yank"
                | "config"
                | "new"
                | "init"
                | "add"
                | "remove"
                | "update"
                | "generate-lockfile"
                | "fetch"
                | "vendor"
                | "info"
                | "report"
                | "clean"
                | "uninstall"
        ),
        "dotnet" => {
            matches!(
                subcmd,
                "new"
                    | "help"
                    | "sln"
                    | "solution"
                    | "add"
                    | "remove"
                    | "list"
                    | "nuget"
                    | "tool"
                    | "workload"
                    | "dev-certs"
                    | "user-secrets"
                    | "user-jwts"
                    | "sdk"
                    | "clean"
                    | "exec"
            ) || subcmd.to_ascii_lowercase().ends_with(".dll")
        }
        _ => true,
    }
}

fn looks_like_dotnet_project_or_file(arg: &str) -> bool {
    let lower = arg.to_ascii_lowercase();
    lower.ends_with(".csproj")
        || lower.ends_with(".fsproj")
        || lower.ends_with(".vbproj")
        || lower.ends_with(".sln")
        || lower.ends_with(".slnx")
        || lower.ends_with(".cs")
}

fn translate_dotnet_run(args: &[String], at: usize, sep: usize) -> Option<Action> {
    let before_sep = &args[..sep];
    let after_run = &before_sep[at + 1..];
    if after_run.iter().any(|a| a == "--no-build") {
        return Some(Action::Direct);
    }

    let mut build_args: Vec<String> = before_sep[..at].to_vec();
    build_args.push("build".to_string());

    let mut has_file = false;
    let mut has_no_cache = false;

    const BUILD_VALUED: &[&str] = &[
        "-c",
        "--configuration",
        "-f",
        "--framework",
        "-r",
        "--runtime",
        "-v",
        "--verbosity",
        "-verbosity",
        "-a",
        "--arch",
        "--os",
        "--artifacts-path",
        "--property",
    ];
    const BUILD_BOOL: &[&str] = &[
        "--no-restore",
        "--interactive",
        "--sc",
        "--self-contained",
        "--no-self-contained",
        "--disable-build-servers",
        "--ucr",
        "--use-current-runtime",
    ];
    const RUN_ONLY_VALUED: &[&str] = &["-lp", "--launch-profile", "-e", "--environment"];
    const RUN_ONLY_BOOL: &[&str] = &["--no-launch-profile", "--no-cache"];

    let mut i = 0;
    while i < after_run.len() {
        let a = after_run[i].as_str();
        if a == "--project" {
            if let Some(val) = after_run.get(i + 1) {
                build_args.push(val.clone());
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if let Some(val) = a.strip_prefix("--project=") {
            build_args.push(val.to_string());
            i += 1;
            continue;
        }
        if a == "--file" {
            has_file = true;
            if let Some(val) = after_run.get(i + 1) {
                build_args.push(val.clone());
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if let Some(val) = a.strip_prefix("--file=") {
            has_file = true;
            build_args.push(val.to_string());
            i += 1;
            continue;
        }
        if RUN_ONLY_VALUED.contains(&a) {
            i += 2;
            continue;
        }
        if RUN_ONLY_VALUED
            .iter()
            .any(|flag| a.starts_with(flag) && a.as_bytes().get(flag.len()) == Some(&b'='))
        {
            i += 1;
            continue;
        }
        if RUN_ONLY_BOOL.contains(&a) {
            if a == "--no-cache" {
                has_no_cache = true;
            }
            i += 1;
            continue;
        }
        if BUILD_VALUED.contains(&a) {
            build_args.push(after_run[i].clone());
            if let Some(val) = after_run.get(i + 1) {
                build_args.push(val.clone());
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if BUILD_VALUED
            .iter()
            .any(|flag| a.starts_with(flag) && a.as_bytes().get(flag.len()) == Some(&b'='))
            || BUILD_BOOL.contains(&a)
            || a.starts_with("-p:")
            || a.starts_with("--property:")
            || a.starts_with("/p:")
            || a.starts_with("-m:")
            || a.starts_with("/m:")
            || a.starts_with("-tl")
            || a.starts_with("--tl")
            || a.starts_with("-bl")
            || a.starts_with("/bl")
        {
            build_args.push(after_run[i].clone());
            i += 1;
            continue;
        }
        if !a.starts_with('-') && !a.starts_with('/') && looks_like_dotnet_project_or_file(a) {
            if a.to_ascii_lowercase().ends_with(".cs") {
                has_file = true;
            }
            build_args.push(after_run[i].clone());
        }
        i += 1;
    }

    let mut run_args_after_build = args.to_vec();
    if !has_file && !has_no_cache {
        run_args_after_build.insert(at + 1, "--no-build".to_string());
    }

    Some(Action::BuildThenRun {
        build_args,
        run_args_after_build,
    })
}

fn classify_command(tool: &str, args: &[String], inside: bool) -> Action {
    if inside || !matches!(tool, "cargo" | "dotnet") {
        return Action::Direct;
    }
    let sep = args.iter().position(|a| a == "--").unwrap_or(args.len());
    let before_sep = &args[..sep];
    if before_sep.iter().any(|a| is_help_flag(tool, a)) {
        return Action::Direct;
    }
    let Some(at) = subcommand_index(tool, before_sep) else {
        return Action::Direct;
    };
    let subcmd = before_sep[at].as_str();
    if tool == "cargo" && matches!(subcmd, "run" | "r") {
        let mut build_args = before_sep.to_vec();
        build_args[at] = "build".to_string();
        return Action::BuildThenRun {
            build_args,
            run_args_after_build: args.to_vec(),
        };
    }
    if tool == "dotnet" && subcmd == "run" {
        return translate_dotnet_run(args, at, sep).unwrap_or(Action::Direct);
    }
    if is_small_subcommand(tool, subcmd) || is_long_running(tool, subcmd, &before_sep[at + 1..]) {
        return Action::Direct;
    }
    Action::Queue
}

/// Watchers and dev servers never end on their own; queued, they would hold the only slot after Ctrl-C.
fn is_long_running(tool: &str, subcmd: &str, rest: &[String]) -> bool {
    match tool {
        "dotnet" => subcmd == "watch",
        "cargo" => {
            const BUILT_IN: &[&str] = &[
                "build", "b", "check", "c", "test", "t", "bench", "doc", "d", "clippy", "rustc",
                "rustdoc", "fix", "install", "package", "publish",
            ];
            subcmd == "watch"
                || (!BUILT_IN.contains(&subcmd)
                    && rest
                        .iter()
                        .any(|a| matches!(a.as_str(), "watch" | "dev" | "serve")))
        }
        _ => false,
    }
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn resolve_path_with_existing_prefix(path: &Path) -> PathBuf {
    let normalized = normalize_lexical(path);
    let mut existing = normalized.as_path();
    let mut tail: Vec<OsString> = Vec::new();
    loop {
        if let Ok(canon) = fs::canonicalize(existing) {
            let mut result = canon;
            for part in tail.into_iter().rev() {
                result.push(part);
            }
            return result;
        }
        let Some(name) = existing.file_name() else {
            return normalized;
        };
        tail.push(name.to_os_string());
        let Some(parent) = existing.parent() else {
            return normalized;
        };
        existing = parent;
    }
}

fn find_cargo_project_root(canonical_cwd: &Path) -> PathBuf {
    let mut nearest_manifest: Option<PathBuf> = None;

    for dir in canonical_cwd.ancestors() {
        let manifest = dir.join("Cargo.toml");
        if manifest.is_file() {
            if nearest_manifest.is_none() {
                nearest_manifest = Some(dir.to_path_buf());
            }
            if let Ok(content) = fs::read_to_string(&manifest)
                && content
                    .lines()
                    .any(|line| line.trim().starts_with("[workspace]"))
            {
                return dir.to_path_buf();
            }
        }
    }

    nearest_manifest.unwrap_or_else(|| canonical_cwd.to_path_buf())
}

fn should_keep_cargo_target_dir(target_dir: &str, canonical_cwd: &Path) -> bool {
    let trimmed = target_dir.trim();
    if trimmed.is_empty() {
        return false;
    }
    let project_root = find_cargo_project_root(canonical_cwd);
    let candidate = Path::new(trimmed);
    let absolute = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        canonical_cwd.join(candidate)
    };
    let resolved = resolve_path_with_existing_prefix(&absolute);
    resolved.starts_with(&project_root)
}

fn sanitize_cargo_env(tool: &str, cwd: &Path, env_map: &mut BTreeMap<String, String>) {
    if tool != "cargo" {
        return;
    }
    let canonical_cwd = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    for key in CARGO_TARGET_DIR_ENVS {
        let keep = env_map
            .get(*key)
            .is_some_and(|target_dir| should_keep_cargo_target_dir(target_dir, &canonical_cwd));
        if !keep {
            env_map.remove(*key);
        }
    }
}

fn push_json_string(out: &mut String, value: &str) {
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn encode_run_request_json(
    tool: &str,
    real: &Path,
    cwd: &Path,
    args: &[String],
    env_map: &BTreeMap<String, String>,
    memory_limit: Option<u64>,
) -> String {
    let mut out = String::with_capacity(4096);
    out.push_str("{\"tool\":");
    push_json_string(&mut out, tool);
    out.push_str(",\"real\":");
    push_json_string(&mut out, &real.to_string_lossy());
    out.push_str(",\"cwd\":");
    push_json_string(&mut out, &cwd.to_string_lossy());
    out.push_str(",\"args\":[");
    for (idx, arg) in args.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        push_json_string(&mut out, arg);
    }
    out.push_str("],\"env\":{");
    for (idx, (k, v)) in env_map.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        push_json_string(&mut out, k);
        out.push(':');
        push_json_string(&mut out, v);
    }
    out.push('}');
    if let Some(bytes) = memory_limit {
        out.push_str(&format!(",\"memoryLimitBytes\":{bytes}"));
    }
    out.push('}');
    out
}

/// The queued build runs in the service's own cgroup, so a limit on this process has to be sent along.
/// Moorage Next's limits on agents are not: builds have a limit of their own, beside the agents'.
fn tightest_memory_limit(proc_cgroup: &str, cgroup_root: &Path) -> Option<u64> {
    let own = proc_cgroup
        .lines()
        .find_map(|line| line.strip_prefix("0::/"))?;
    let own = cgroup_root.join(own);
    own.ancestors()
        .take_while(|dir| dir.starts_with(cgroup_root))
        .filter(|dir| !is_agent_cgroup(dir))
        .filter_map(|dir| fs::read_to_string(dir.join("memory.max")).ok())
        .filter_map(|raw| raw.trim().parse::<u64>().ok())
        .min()
}

/// The units `apps/server/src/process/agentScope.ts` creates.
fn is_agent_cgroup(dir: &Path) -> bool {
    dir.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            name == "app-t3code.slice"
                || (name.starts_with("app-t3code-agents") && name.ends_with(".slice"))
                || (name.starts_with("t3code-") && name.ends_with(".scope"))
        })
}

fn is_usable_run_user_dir(dir: &Path, uid: u32) -> bool {
    fs::symlink_metadata(dir)
        .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.is_dir() && meta.uid() == uid)
}

fn resolve_socket_address(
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

fn default_socket_address() -> Option<String> {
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

fn write_frame(conn: &mut impl Write, kind: u8, payload: &[u8]) -> io::Result<()> {
    if payload.len() > MAX_REQUEST_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "request frame exceeds size limit",
        ));
    }
    let mut header = [0u8; 5];
    header[0] = kind;
    header[1..5].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    conn.write_all(&header)?;
    conn.write_all(payload)?;
    conn.flush()
}

fn read_response_loop(
    conn: &mut impl Read,
    stdout: &mut impl Write,
    stderr: &mut impl Write,
    redirect_stdout_to_stderr: bool,
    mut on_acknowledged: impl FnMut(),
) -> ServiceOutcome {
    let mut head = [0u8; 5];
    let mut acknowledged = false;

    loop {
        if let Err(err) = conn.read_exact(&mut head) {
            if !acknowledged {
                if matches!(
                    err.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) {
                    return ServiceOutcome::Bypass(
                        "build service did not respond in time".to_string(),
                    );
                }
                return ServiceOutcome::Bypass(
                    "build service closed before accepting request".to_string(),
                );
            }
            let _ = writeln!(
                stderr,
                "[builds] the build service stopped; run the command again."
            );
            return ServiceOutcome::Exited(75);
        }
        let kind = head[0];
        let len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]) as usize;
        if len > MAX_RESPONSE_FRAME_BYTES {
            if !acknowledged {
                return ServiceOutcome::Bypass(format!(
                    "build service sent an oversized frame ({len} bytes)"
                ));
            }
            let _ = writeln!(
                stderr,
                "[builds] build service sent an oversized frame ({len} bytes); run the command again."
            );
            return ServiceOutcome::Exited(75);
        }
        let mut data = vec![0u8; len];
        if len > 0
            && let Err(err) = conn.read_exact(&mut data)
        {
            if !acknowledged {
                if matches!(
                    err.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) {
                    return ServiceOutcome::Bypass(
                        "build service did not respond in time".to_string(),
                    );
                }
                return ServiceOutcome::Bypass(
                    "build service closed before accepting request".to_string(),
                );
            }
            let _ = writeln!(
                stderr,
                "[builds] the build service stopped; run the command again."
            );
            return ServiceOutcome::Exited(75);
        }
        match kind {
            FRAME_ACK => {
                if !acknowledged {
                    acknowledged = true;
                    on_acknowledged();
                }
            }
            FRAME_STDOUT => {
                if !acknowledged {
                    acknowledged = true;
                    on_acknowledged();
                }
                let target: &mut dyn Write = if redirect_stdout_to_stderr {
                    stderr
                } else {
                    stdout
                };
                let _ = target.write_all(&data).and_then(|()| target.flush());
            }
            FRAME_STDERR => {
                if !acknowledged {
                    acknowledged = true;
                    on_acknowledged();
                }
                let _ = stderr.write_all(&data).and_then(|()| stderr.flush());
            }
            FRAME_EXIT => {
                let code = String::from_utf8_lossy(&data)
                    .trim()
                    .parse::<i32>()
                    .unwrap_or(1);
                return ServiceOutcome::Exited(code);
            }
            FRAME_BYPASS => {
                let reason = String::from_utf8_lossy(&data).trim().to_string();
                return ServiceOutcome::Bypass(reason);
            }
            FRAME_ERROR => {
                let msg = String::from_utf8_lossy(&data).trim().to_string();
                let reason = if msg.is_empty() {
                    "build service error".to_string()
                } else {
                    format!("build service error ({msg})")
                };
                return ServiceOutcome::Bypass(reason);
            }
            _ => {
                if !acknowledged {
                    return ServiceOutcome::Bypass(format!(
                        "build service sent an unknown frame type ({kind})"
                    ));
                }
                let _ = writeln!(
                    stderr,
                    "[builds] build service sent an unknown frame type ({kind}); run the command again."
                );
                return ServiceOutcome::Exited(75);
            }
        }
    }
}

struct ServiceRequest<'a> {
    tool: &'a str,
    real: &'a Path,
    cwd: &'a Path,
    args: &'a [String],
    env_map: &'a BTreeMap<String, String>,
    memory_limit: Option<u64>,
    redirect_stdout_to_stderr: bool,
}

fn through_service_stream(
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
        request.memory_limit,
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

fn through_service(address: Option<&str>, request: &ServiceRequest<'_>) -> ServiceOutcome {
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

fn collect_env() -> BTreeMap<String, String> {
    env::vars_os()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.to_string_lossy().into_owned(),
            )
        })
        .collect()
}

fn run_real(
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

fn main() {
    let own = env::current_exe().unwrap_or_default();
    let called = env::args_os().next().map(PathBuf::from).unwrap_or_default();
    let tool = called
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    let args: Vec<String> = env::args_os()
        .skip(1)
        .map(|a: OsString| a.to_string_lossy().into_owned())
        .collect();

    let existing_visited = env::var(SHIM_VISITED_ENV).ok();
    let visited = parse_visited_identities(existing_visited.as_deref());
    let next_visited = next_visited_env(&own, existing_visited.as_deref());

    let Some(real) = real_tool(&tool, &own, &visited, next_visited.as_deref()) else {
        eprintln!("[builds] {tool} is not installed, or not on PATH.");
        exit(127)
    };

    let inside = env::var_os(INSIDE_ENV).is_some_and(|v| !v.is_empty());
    let action = classify_command(&tool, &args, inside);
    if action == Action::Direct {
        run_real(&real, &args, None, next_visited.as_deref());
    }

    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut env_map = collect_env();
    sanitize_cargo_env(&tool, &cwd, &mut env_map);
    if let Some(ref next) = next_visited {
        env_map.insert(SHIM_VISITED_ENV.to_string(), next.clone());
    }
    let address = default_socket_address();
    let memory_limit = fs::read_to_string("/proc/self/cgroup")
        .ok()
        .and_then(|own| tightest_memory_limit(&own, Path::new("/sys/fs/cgroup")));

    match action {
        Action::Direct => run_real(&real, &args, None, next_visited.as_deref()),
        Action::Queue => match through_service(
            address.as_deref(),
            &ServiceRequest {
                tool: &tool,
                real: &real,
                cwd: &cwd,
                args: &args,
                env_map: &env_map,
                memory_limit,
                redirect_stdout_to_stderr: false,
            },
        ) {
            ServiceOutcome::Exited(code) => exit(code),
            ServiceOutcome::NoService => {
                eprintln!("[builds] no build service is running; building directly.");
                run_real(&real, &args, Some(&env_map), next_visited.as_deref());
            }
            ServiceOutcome::Bypass(reason) => {
                if !reason.is_empty() {
                    eprintln!("[builds] {reason}; building directly.");
                }
                run_real(&real, &args, Some(&env_map), next_visited.as_deref());
            }
        },
        Action::BuildThenRun {
            build_args,
            run_args_after_build,
        } => match through_service(
            address.as_deref(),
            &ServiceRequest {
                tool: &tool,
                real: &real,
                cwd: &cwd,
                args: &build_args,
                env_map: &env_map,
                memory_limit,
                // dotnet build writes MSBuild progress to stdout; keep stdout clean for the app run.
                redirect_stdout_to_stderr: tool == "dotnet",
            },
        ) {
            ServiceOutcome::Exited(0) => {
                run_real(
                    &real,
                    &run_args_after_build,
                    Some(&env_map),
                    next_visited.as_deref(),
                );
            }
            ServiceOutcome::Exited(code) => exit(code),
            ServiceOutcome::NoService => {
                eprintln!("[builds] no build service is running; building directly.");
                run_real(&real, &args, Some(&env_map), next_visited.as_deref());
            }
            ServiceOutcome::Bypass(reason) => {
                if !reason.is_empty() {
                    eprintln!("[builds] {reason}; building directly.");
                }
                run_real(&real, &args, Some(&env_map), next_visited.as_deref());
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::os::unix::fs::symlink;
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_string()).collect()
    }

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!(
            "t3-build-shim-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn skips_symlink_to_self_visited_shim_copies_and_non_executable_files() {
        let root = make_temp_dir("real-tool");
        let shim1_dir = root.join("shim1");
        let shim2_dir = root.join("shim2");
        let link_dir = root.join("links");
        let non_exec_dir = root.join("nonexec");
        let real_dir = root.join("real");
        for dir in [&shim1_dir, &shim2_dir, &link_dir, &non_exec_dir, &real_dir] {
            fs::create_dir_all(dir).unwrap();
        }

        let shim1 = shim1_dir.join("cargo");
        fs::write(&shim1, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&shim1, fs::Permissions::from_mode(0o755)).unwrap();

        let shim2 = shim2_dir.join("cargo");
        fs::write(&shim2, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&shim2, fs::Permissions::from_mode(0o755)).unwrap();

        let link = link_dir.join("cargo");
        symlink(&shim1, &link).unwrap();

        let non_exec = non_exec_dir.join("cargo");
        fs::write(&non_exec, "not executable").unwrap();
        fs::set_permissions(&non_exec, fs::Permissions::from_mode(0o644)).unwrap();

        let real = real_dir.join("cargo");
        fs::write(&real, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o755)).unwrap();

        let dirs = vec![
            PathBuf::new(),
            link_dir.clone(),
            shim1_dir.clone(),
            shim2_dir.clone(),
            non_exec_dir.clone(),
            real_dir.clone(),
        ];

        // First shim skips itself and its symlink, finding the second copy on PATH.
        let visited0 = parse_visited_identities(None);
        let first_hop = find_real_tools_in_dirs("cargo", &shim1, &visited0, dirs.clone());
        assert_eq!(first_hop, vec![shim2.clone(), real.clone()]);

        // Second shim receives MOORAGE_BUILD_SHIM_VISITED from shim1 so it skips shim1 and finds real cargo.
        let visited1_raw = next_visited_env(&shim1, None);
        let visited1 = parse_visited_identities(visited1_raw.as_deref());
        let second_hop = find_real_tools_in_dirs("cargo", &shim2, &visited1, dirs.clone());
        assert_eq!(second_hop, vec![real]);

        // If no real cargo exists on PATH, the second shim finds nothing instead of looping back to shim1.
        let only_shims = vec![shim1_dir, shim2_dir];
        let exhausted = find_real_tools_in_dirs("cargo", &shim2, &visited1, only_shims);
        assert!(exhausted.is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn picks_the_dotnet_install_that_satisfies_global_json() {
        let root = make_temp_dir("dotnet-pin");
        let project = root.join("project");
        let nested = project.join("src").join("App");
        fs::create_dir_all(&nested).unwrap();

        // Stands in for the real muxer: it fails unless this install has the SDK the project pins.
        let install = |name: &str, sdk: &str| {
            let path = root.join(name);
            fs::write(
                &path,
                format!("#!/bin/sh\ngrep -q '\"{sdk}\"' ../../global.json\n"),
            )
            .unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        };
        let first = install("first", "10.0.116");
        let second = install("second", "10.0.112");
        let pick = || pick_dotnet(vec![first.clone(), second.clone()], &nested, None);

        assert_eq!(pick(), Some(first.clone()));
        let pin = |sdk: &str| {
            fs::write(
                project.join("global.json"),
                format!("{{\"sdk\":{{\"version\":\"{sdk}\"}}}}"),
            )
            .unwrap();
        };
        pin("10.0.112");
        assert_eq!(pick(), Some(second.clone()));
        pin("9.0.100");
        assert_eq!(pick(), Some(first.clone()));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn queues_by_default_and_runs_only_small_commands_directly() {
        // Small / non-compiling cargo commands go direct.
        for args in [
            &["--version"][..],
            &["-V"][..],
            &["version"][..],
            &["--list"][..],
            &["help", "build"][..],
            &["tree"][..],
            &["fmt", "--check"][..],
            &["metadata"][..],
            &["locate-project"][..],
            &["pkgid"][..],
            &["clean"][..],
            &["add", "serde"][..],
            &["fetch"][..],
            &["build", "--help"][..],
            &["test", "-h"][..],
            &["watch", "-x", "check"][..],
            &["tauri", "dev"][..],
            &["leptos", "serve"][..],
        ] {
            assert_eq!(
                classify_command("cargo", &s(args), false),
                Action::Direct,
                "expected cargo {args:?} to be Direct"
            );
        }

        // Compiling, custom, alias, and unknown cargo subcommands queue by default.
        for args in [
            &["build", "--release"][..],
            &["+nightly", "-C", "sub", "check"][..],
            &["fix", "--allow-dirty"][..],
            &["test", "serve"][..],
            &["package"][..],
            &["publish"][..],
            &["install", "ripgrep"][..],
            &["llvm-cov"][..],
            &["xtask", "codegen"][..],
            &["my-custom-alias"][..],
        ] {
            assert_eq!(
                classify_command("cargo", &s(args), false),
                Action::Queue,
                "expected cargo {args:?} to Queue"
            );
        }
        assert_eq!(
            classify_command("cargo", &s(&["build"]), true),
            Action::Direct
        );

        // Small / non-compiling dotnet commands go direct.
        for args in [
            &["--version"][..],
            &["--info"][..],
            &["--list-sdks"][..],
            &["--list-runtimes"][..],
            &["new", "console"][..],
            &["help", "build"][..],
            &["sln", "list"][..],
            &["add", "package", "Newtonsoft.Json"][..],
            &["nuget", "locals", "all", "--list"][..],
            &["tool", "list"][..],
            &["workload", "list"][..],
            &["dev-certs", "https"][..],
            &["clean"][..],
            &["exec", "App.dll"][..],
            &["bin/Debug/net10.0/App.dll"][..],
            &["build", "--help"][..],
            &["build", "-h"][..],
            &["build", "-?"][..],
            &["watch", "run"][..],
        ] {
            assert_eq!(
                classify_command("dotnet", &s(args), false),
                Action::Direct,
                "expected dotnet {args:?} to be Direct"
            );
        }

        // Heavy / MSBuild dotnet commands queue by default, including restore.
        for args in [
            &["build"][..],
            &["test"][..],
            &["publish"][..],
            &["pack"][..],
            &["msbuild"][..],
            &["restore"][..],
        ] {
            assert_eq!(
                classify_command("dotnet", &s(args), false),
                Action::Queue,
                "expected dotnet {args:?} to Queue"
            );
        }
        assert_eq!(
            classify_command("dotnet", &s(&["build"]), true),
            Action::Direct
        );
    }

    #[test]
    fn splits_cargo_run_and_keeps_help_after_separator() {
        assert_eq!(
            classify_command("cargo", &s(&["run", "--release", "--", "--help"]), false),
            Action::BuildThenRun {
                build_args: s(&["build", "--release"]),
                run_args_after_build: s(&["run", "--release", "--", "--help"]),
            }
        );
        assert_eq!(
            classify_command("cargo", &s(&["run", "--help"]), false),
            Action::Direct
        );
    }

    #[test]
    fn translates_dotnet_run_flags_for_build_phase() {
        assert_eq!(
            classify_command(
                "dotnet",
                &s(&[
                    "run",
                    "--project",
                    "App/App.csproj",
                    "-c",
                    "Release",
                    "-lp",
                    "Dev",
                    "-e",
                    "FOO=bar",
                    "--no-launch-profile",
                    "--",
                    "--help",
                ]),
                false
            ),
            Action::BuildThenRun {
                build_args: s(&["build", "App/App.csproj", "-c", "Release"]),
                run_args_after_build: s(&[
                    "run",
                    "--no-build",
                    "--project",
                    "App/App.csproj",
                    "-c",
                    "Release",
                    "-lp",
                    "Dev",
                    "-e",
                    "FOO=bar",
                    "--no-launch-profile",
                    "--",
                    "--help",
                ]),
            }
        );
        assert_eq!(
            classify_command("dotnet", &s(&["run", "--no-build"]), false),
            Action::Direct
        );
        assert_eq!(
            classify_command("dotnet", &s(&["run", "--help"]), false),
            Action::Direct
        );
    }

    #[test]
    fn resolves_socket_path_without_xdg_runtime_dir() {
        let root = make_temp_dir("socket-path");
        let run_user_base = root.join("run-user");
        let home = root.join("home");
        let uid = current_uid();
        let uid_dir = run_user_base.join(uid.to_string());
        fs::create_dir_all(&uid_dir).unwrap();

        let mut warn = Vec::new();
        // Explicit absolute MOORAGE_BUILD_SOCKET always wins.
        assert_eq!(
            resolve_socket_address(
                Some("/custom/service.sock"),
                uid,
                &run_user_base,
                Some(&home),
                &mut warn,
            ),
            Some("/custom/service.sock".to_string())
        );
        assert!(warn.is_empty());

        // Relative MOORAGE_BUILD_SOCKET is ignored with a warning and falls back to the default path.
        assert_eq!(
            resolve_socket_address(
                Some("relative/service.sock"),
                uid,
                &run_user_base,
                Some(&home),
                &mut warn,
            ),
            Some(
                uid_dir
                    .join("moorage-builds")
                    .join("service.sock")
                    .to_string_lossy()
                    .into_owned()
            )
        );
        assert!(String::from_utf8_lossy(&warn).contains("ignoring relative MOORAGE_BUILD_SOCKET"));

        warn.clear();
        // When /run/user/<uid> exists and is owned by uid, uses it.
        assert_eq!(
            resolve_socket_address(None, uid, &run_user_base, Some(&home), &mut warn),
            Some(
                uid_dir
                    .join("moorage-builds")
                    .join("service.sock")
                    .to_string_lossy()
                    .into_owned()
            )
        );

        // When /run/user/<uid> does not exist, falls back to ~/.local/state/moorage-builds/service.sock.
        let missing_base = root.join("missing-run-user");
        assert_eq!(
            resolve_socket_address(None, uid, &missing_base, Some(&home), &mut warn),
            Some(
                home.join(".local")
                    .join("state")
                    .join("moorage-builds")
                    .join("service.sock")
                    .to_string_lossy()
                    .into_owned()
            )
        );

        // With neither /run/user/<uid> nor a home directory, returns None so the shim builds directly.
        assert_eq!(
            resolve_socket_address(None, uid, &missing_base, None, &mut warn),
            None
        );

        // Passwd lookup resolves an absolute home directory for the current user.
        let passwd_home = passwd_home_dir(uid);
        assert!(passwd_home.as_ref().is_some_and(|p| p.is_absolute()));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sanitizes_cargo_target_dir_outside_project_but_keeps_inside_project() {
        let root = make_temp_dir("target-dir");
        let project = root.join("proj");
        let member = project.join("crates").join("app");
        let shared = root.join("everyone");
        fs::create_dir_all(&member).unwrap();
        fs::create_dir_all(&shared).unwrap();
        fs::write(
            project.join("Cargo.toml"),
            "[workspace]\nmembers = [\"crates/app\"]\n",
        )
        .unwrap();
        fs::write(member.join("Cargo.toml"), "[package]\nname = \"app\"\n").unwrap();

        let canon_member = fs::canonicalize(&member).unwrap();
        assert!(!should_keep_cargo_target_dir(
            &shared.to_string_lossy(),
            &canon_member
        ));
        assert!(should_keep_cargo_target_dir("target-alt", &canon_member));
        assert!(should_keep_cargo_target_dir(
            &project.join("target-custom").to_string_lossy(),
            &canon_member
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn falls_back_to_direct_on_error_frame_and_first_frame_timeout() {
        // Error frame returns Bypass so main() prints one [builds] line and runs directly instead of exiting 75.
        let err_msg = b"Build service could not open build log.";
        let mut raw = Vec::new();
        raw.push(FRAME_ERROR);
        raw.extend_from_slice(&(err_msg.len() as u32).to_le_bytes());
        raw.extend_from_slice(err_msg);

        let mut cursor = Cursor::new(raw);
        let mut out = Vec::new();
        let mut err = Vec::new();
        let outcome = read_response_loop(&mut cursor, &mut out, &mut err, false, || {});
        assert_eq!(
            outcome,
            ServiceOutcome::Bypass(
                "build service error (Build service could not open build log.)".to_string()
            )
        );
        assert!(err.is_empty());

        // No first frame before timeout -> falls back to direct build.
        let (mut client, _silent_server) = UnixStream::pair().unwrap();
        let env_map = BTreeMap::new();
        let args = s(&["build"]);
        let request = ServiceRequest {
            tool: "cargo",
            real: Path::new("/usr/bin/cargo"),
            cwd: Path::new("/tmp"),
            args: &args,
            env_map: &env_map,
            memory_limit: None,
            redirect_stdout_to_stderr: false,
        };
        let mut out = Vec::new();
        let mut err = Vec::new();
        let timed_out = through_service_stream(
            &mut client,
            &request,
            Duration::from_millis(40),
            &mut out,
            &mut err,
        );
        assert_eq!(
            timed_out,
            ServiceOutcome::Bypass("build service did not respond in time".to_string())
        );

        // Once ACK arrives, timeout is cleared so longer queue/build waits succeed.
        let (mut client, mut server) = UnixStream::pair().unwrap();
        let server_thread = thread::spawn(move || {
            let mut head = [0u8; 5];
            server.read_exact(&mut head).unwrap();
            let len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]) as usize;
            let mut req = vec![0u8; len];
            server.read_exact(&mut req).unwrap();
            write_frame(&mut server, FRAME_ACK, b"1").unwrap();
            thread::sleep(Duration::from_millis(80));
            write_frame(&mut server, FRAME_EXIT, b"0").unwrap();
        });
        let mut out = Vec::new();
        let mut err = Vec::new();
        let acked = through_service_stream(
            &mut client,
            &request,
            Duration::from_millis(40),
            &mut out,
            &mut err,
        );
        server_thread.join().unwrap();
        assert_eq!(acked, ServiceOutcome::Exited(0));
    }

    #[test]
    fn sends_a_callers_own_memory_limit_but_not_an_agents() {
        let root = make_temp_dir("memory-limit");
        let agent = "app-t3code.slice/app-t3code-agents.slice/app-t3code-agents-0a.slice/t3code-claude-0a.scope";
        let limits = [
            ("app-t3code.slice/app-t3code-agents.slice", "28"),
            (agent, "16"),
            ("run-1.scope", "8"),
        ];
        for (dir, max) in limits {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("memory.max"), format!("{max}\n")).unwrap();
        }
        assert_eq!(
            tightest_memory_limit(&format!("0::/{agent}\n"), &root),
            None
        );
        assert_eq!(tightest_memory_limit("0::/run-1.scope\n", &root), Some(8));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_oversized_response_frame_without_allocating() {
        let mut raw = Vec::new();
        raw.push(FRAME_ACK);
        raw.extend_from_slice(&1u32.to_le_bytes());
        raw.push(b'1');
        raw.push(FRAME_STDOUT);
        raw.extend_from_slice(&((MAX_RESPONSE_FRAME_BYTES as u32) + 1).to_le_bytes());

        let mut cursor = Cursor::new(raw);
        let mut out = Vec::new();
        let mut err = Vec::new();
        let outcome = read_response_loop(&mut cursor, &mut out, &mut err, false, || {});
        assert_eq!(outcome, ServiceOutcome::Exited(75));
        assert!(String::from_utf8_lossy(&err).contains("oversized frame"));
    }

    #[test]
    fn handles_bypass_frame_for_future_queue_off_seam() {
        let msg = b"build queue is off";
        let mut raw = Vec::new();
        raw.push(FRAME_BYPASS);
        raw.extend_from_slice(&(msg.len() as u32).to_le_bytes());
        raw.extend_from_slice(msg);

        let mut cursor = Cursor::new(raw);
        let mut out = Vec::new();
        let mut err = Vec::new();
        let outcome = read_response_loop(&mut cursor, &mut out, &mut err, false, || {});
        assert_eq!(
            outcome,
            ServiceOutcome::Bypass("build queue is off".to_string())
        );

        // Socket drop after ACK tells the caller the build service stopped and exits 75.
        let mut ack_only = Vec::new();
        ack_only.push(FRAME_ACK);
        ack_only.extend_from_slice(&1u32.to_le_bytes());
        ack_only.push(b'1');

        let mut cursor = Cursor::new(ack_only);
        let mut out = Vec::new();
        let mut err = Vec::new();
        let dropped = read_response_loop(&mut cursor, &mut out, &mut err, false, || {});
        assert_eq!(dropped, ServiceOutcome::Exited(75));
        assert!(
            String::from_utf8_lossy(&err)
                .contains("[builds] the build service stopped; run the command again.")
        );
    }

    #[test]
    fn encodes_escaped_json_request() {
        let mut env_map = BTreeMap::new();
        env_map.insert("K".to_string(), "a\"b\\c\nd".to_string());
        let json = encode_run_request_json(
            "cargo",
            Path::new("/usr/bin/cargo"),
            Path::new("/tmp/p"),
            &s(&["build", "--message-format=short"]),
            &env_map,
            Some(1 << 30),
        );
        assert_eq!(
            json,
            "{\"tool\":\"cargo\",\"real\":\"/usr/bin/cargo\",\"cwd\":\"/tmp/p\",\"args\":[\"build\",\"--message-format=short\"],\"env\":{\"K\":\"a\\\"b\\\\c\\nd\"},\"memoryLimitBytes\":1073741824}"
        );
    }
}
