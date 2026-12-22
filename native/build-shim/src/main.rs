//! Stand-in binary for `cargo`, `dotnet` and the programs people added, on Linux.
//! Sends heavy commands through the build service queue and runs everything else directly.
//! Called as `t3-build-service` it is the queue's command line.

mod cli;
mod launch;
mod rules;

use std::collections::{BTreeMap, HashSet};
use std::env;
use std::ffi::{CStr, OsStr, OsString, c_char, c_int};
use std::fs;
use std::io::{self, Read, Write};
use std::mem::ManuallyDrop;
use std::os::fd::FromRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio, exit};
use std::ptr;
use std::time::{Duration, Instant};

const INSIDE_ENV: &str = "MOORAGE_BUILD_INSIDE";
const SOCKET_ENV: &str = "MOORAGE_BUILD_SOCKET";
const ROOT_ENV: &str = "MOORAGE_BUILD_ROOT";
const SHIM_VISITED_ENV: &str = "MOORAGE_BUILD_SHIM_VISITED";

const FRAME_RUN_REQUEST: u8 = b'R';
/// Nobody reads this command's output any more: `o` or `e`.
const FRAME_OUTPUT_CLOSED: u8 = b'P';
const FRAME_SNAPSHOT_REQUEST: u8 = b'S';
const FRAME_CONTROL_REQUEST: u8 = b'C';
const FRAME_CONTROL_REPLY: u8 = b'c';
const FRAME_SNAPSHOT: u8 = b's';
const FRAME_ACK: u8 = b'a';
const FRAME_STDOUT: u8 = b'o';
const FRAME_STDERR: u8 = b'e';
const FRAME_EXIT: u8 = b'x';
const FRAME_BYPASS: u8 = b'b';
/// The service restarts before this command began: connect again.
const FRAME_RETRY: u8 = b'r';
const FRAME_ERROR: u8 = b'E';

const MAX_REQUEST_FRAME_BYTES: usize = 1024 * 1024;
const MAX_RESPONSE_FRAME_BYTES: usize = 4 * 1024 * 1024;
/// How long a command waits for a service that said it restarts. Starting one took 17 s on a busy computer.
const RESTART_WAIT: Duration = Duration::from_secs(60);
const RECONNECT_INTERVAL: Duration = Duration::from_millis(250);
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
    /// It hung up before it took the command.
    Lost,
    /// With when the command was first asked for.
    Retry(String),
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

fn path_dirs() -> Vec<PathBuf> {
    env::var_os("PATH")
        .map(|p| env::split_paths(&p).collect())
        .unwrap_or_default()
}

/// This process and where it was called.
struct Caller {
    own: PathBuf,
    cwd: PathBuf,
    /// The stand-ins already passed on the way here.
    visited: HashSet<(u64, u64)>,
    visited_env: Option<String>,
    /// A command started by a queued one: queueing it again would wait for its own parent.
    inside: bool,
}

impl Caller {
    fn new() -> Self {
        let own = env::current_exe().unwrap_or_default();
        let existing = env::var(SHIM_VISITED_ENV).ok();
        Self {
            cwd: env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            visited: parse_visited_identities(existing.as_deref()),
            visited_env: next_visited_env(&own, existing.as_deref()),
            inside: env::var_os(INSIDE_ENV).is_some_and(|v| !v.is_empty()),
            own,
        }
    }

    /// Beside the queue's own state, so tests and a second queue have their own list.
    fn rules_path(&self) -> Option<PathBuf> {
        env::var_os(ROOT_ENV)
            .map(PathBuf::from)
            .filter(|root| root.is_absolute())
            .or_else(|| {
                resolve_home_dir(current_uid())
                    .map(|home| home.join(".local").join("state").join("moorage-builds"))
            })
            .map(|root| root.join("programs.conf"))
    }

    fn dotnet_folder(&self) -> PathBuf {
        self.own.with_file_name("dotnet")
    }

    fn is_stand_in_dotnet(&self, path: &Path) -> bool {
        fs::canonicalize(path).ok() == fs::canonicalize(self.dotnet_folder().join("dotnet")).ok()
    }

    fn search_dirs(&self, tool: &str) -> Vec<PathBuf> {
        let mut dirs = path_dirs();
        // Login shells can drop user toolchain folders from PATH.
        let home = resolve_home_dir(current_uid());
        let (variable, below_variable, below_home) = match tool {
            "cargo" => ("CARGO_HOME", "bin", ".cargo/bin"),
            "dotnet" => ("DOTNET_ROOT", "", ".dotnet"),
            _ => return dirs,
        };
        if let Some(root) = env::var_os(variable).filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(root).join(below_variable));
        }
        if let Some(home) = home {
            dirs.push(home.join(below_home));
        }
        dirs
    }

    fn real_tool(&self, tool: &str) -> Option<PathBuf> {
        let candidates =
            find_real_tools_in_dirs(tool, &self.own, &self.visited, self.search_dirs(tool));
        // The dotnet stand-in is a file of its own, which only its own identity check would skip.
        let candidates: Vec<PathBuf> = candidates
            .into_iter()
            .filter(|found| tool != "dotnet" || !self.is_stand_in_dotnet(found))
            .collect();
        if tool == "dotnet" {
            pick_dotnet(candidates, &self.cwd, self.visited_env.as_deref())
        } else {
            candidates.into_iter().next()
        }
    }

    fn run_real<A: AsRef<OsStr>>(&self, real: &Path, args: &[A]) -> ! {
        let mut command = Command::new(real);
        command.args(args);
        if let Some(visited) = &self.visited_env {
            command.env(SHIM_VISITED_ENV, visited);
        }
        let error = command.exec();
        eprintln!("[builds] could not start {}: {error}", real.display());
        exit(127)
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

fn encode_run_request_json(request: &ServiceRequest<'_>) -> String {
    let ServiceRequest {
        tool,
        real,
        cwd,
        args,
        env_map,
        memory_limit,
        ..
    } = *request;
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
    if let Some(bytes) = request.minimum_estimate {
        out.push_str(&format!(",\"minimumEstimateBytes\":{bytes}"));
    }
    if let Some(bytes) = request.first_estimate {
        out.push_str(&format!(",\"firstEstimateBytes\":{bytes}"));
    }
    if let Some(name) = request.name {
        out.push_str(",\"name\":");
        push_json_string(&mut out, name);
    }
    out.push_str(",\"launch\":{\"launcher\":");
    push_json_string(&mut out, &request.launcher.to_string_lossy());
    out.push_str(&format!(
        ",\"umask\":{},\"openFiles\":{}",
        request.umask, request.open_files
    ));
    if let Some((socket, kind)) = request.input {
        out.push_str(",\"input\":{\"socket\":");
        push_json_string(&mut out, &socket.to_string_lossy());
        let given = kind == launch::InputKind::Given;
        out.push_str(&format!(",\"given\":{given}}}"));
    }
    out.push_str("},\"reconnects\":true");
    if let Some(asked_at) = request
        .asked_at
        .filter(|at| at.parse::<f64>().is_ok_and(f64::is_finite))
    {
        out.push_str(&format!(",\"askedAt\":{asked_at}"));
    }
    if request.lock_folder {
        out.push_str(",\"lockFolder\":true");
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

/// Whether the bytes were taken. Unlike `write_all`, waits when someone made our output non-blocking.
fn write_fully(to: &mut (impl Write + ?Sized), mut data: &[u8]) -> bool {
    while !data.is_empty() {
        match to.write(data) {
            Ok(0) => return false,
            Ok(count) => data = &data[count..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => return false,
        }
    }
    to.flush().is_ok()
}

fn read_response_loop(
    conn: &mut impl Read,
    stdout: &mut impl Write,
    stderr: &mut impl Write,
    redirect_stdout_to_stderr: bool,
    mut on_acknowledged: impl FnMut(),
    mut on_output_closed: impl FnMut(&[u8]),
) -> ServiceOutcome {
    let mut stdout_open = true;
    let mut stderr_open = true;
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
                return ServiceOutcome::Lost;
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
                return ServiceOutcome::Lost;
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
                // The command has to learn it, or `yes | head -1` would never end.
                if stdout_open && !write_fully(target, &data) {
                    stdout_open = false;
                    on_output_closed(b"o");
                }
            }
            FRAME_STDERR => {
                if !acknowledged {
                    acknowledged = true;
                    on_acknowledged();
                }
                if stderr_open && !write_fully(stderr, &data) {
                    stderr_open = false;
                    on_output_closed(b"e");
                }
            }
            FRAME_EXIT => {
                let code = String::from_utf8_lossy(&data)
                    .trim()
                    .parse::<i32>()
                    .unwrap_or(1);
                return ServiceOutcome::Exited(code);
            }
            FRAME_RETRY => {
                let asked_at = String::from_utf8_lossy(&data).trim().to_string();
                return ServiceOutcome::Retry(asked_at);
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
    launcher: &'a Path,
    umask: u32,
    open_files: u64,
    asked_at: Option<&'a str>,
    input: Option<(&'a Path, launch::InputKind)>,
    tool: &'a str,
    real: &'a Path,
    cwd: &'a Path,
    args: &'a [String],
    env_map: &'a BTreeMap<String, String>,
    memory_limit: Option<u64>,
    minimum_estimate: Option<u64>,
    first_estimate: Option<u64>,
    name: Option<&'a str>,
    lock_folder: bool,
    redirect_stdout_to_stderr: bool,
}

fn through_service_stream(
    conn: &mut UnixStream,
    request: &ServiceRequest<'_>,
    first_frame_timeout: Duration,
    stdout: &mut impl Write,
    stderr: &mut impl Write,
) -> ServiceOutcome {
    let payload = encode_run_request_json(request);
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
    let mut closing_conn = conn.try_clone().ok();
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
        |stream| {
            if let Some(conn) = &mut closing_conn {
                let _ = write_frame(conn, FRAME_OUTPUT_CLOSED, stream);
            }
        },
    )
}

/// Left by a service that closed properly, which is most likely back in a moment.
fn is_restarting(address: &str) -> bool {
    fs::metadata(Path::new(address).with_file_name("restarting"))
        .and_then(|meta| meta.modified())
        .is_ok_and(|at| at.elapsed().is_ok_and(|age| age < RESTART_WAIT))
}

/// None at once when there is no service, and after a bounded wait when one only restarts.
fn connect(address: &str, told_to_retry: Option<Instant>) -> Option<UnixStream> {
    let started = Instant::now();
    let mut announced = told_to_retry.is_some();
    loop {
        if let Ok(conn) = UnixStream::connect(address) {
            return Some(conn);
        }
        if !told_to_retry.is_some_and(|at| at.elapsed() < RESTART_WAIT) && !is_restarting(address) {
            return None;
        }
        if !announced && started.elapsed() > Duration::from_secs(1) {
            announced = true;
            eprintln!("[builds] the build queue restarts; waiting for it.");
        }
        std::thread::sleep(RECONNECT_INTERVAL);
    }
}

fn through_service(
    address: Option<&str>,
    takes_input: bool,
    request: &ServiceRequest<'_>,
) -> ServiceOutcome {
    let Some(address) = address else {
        return ServiceOutcome::NoService;
    };
    let mut asked_at: Option<String> = None;
    let mut told_to_retry = None;
    loop {
        let Some(mut conn) = connect(address, told_to_retry) else {
            return ServiceOutcome::NoService;
        };
        match ask_service(
            &mut conn,
            address,
            takes_input,
            asked_at.as_deref(),
            request,
        ) {
            ServiceOutcome::Retry(at) => {
                if told_to_retry.is_none() {
                    eprintln!("[builds] the build queue restarts; this command keeps its place.");
                }
                asked_at.get_or_insert(at);
                told_to_retry = Some(Instant::now());
            }
            ServiceOutcome::Lost if !is_restarting(address) => {
                return ServiceOutcome::Bypass(
                    "build service closed before accepting request".to_string(),
                );
            }
            ServiceOutcome::Lost => {}
            outcome => return outcome,
        }
        std::thread::sleep(RECONNECT_INTERVAL);
    }
}

fn ask_service(
    conn: &mut UnixStream,
    address: &str,
    takes_input: bool,
    asked_at: Option<&str>,
    request: &ServiceRequest<'_>,
) -> ServiceOutcome {
    let kind = if takes_input { launch::kind() } else { None };
    // Kept until the command has ended: it collects the input only once it starts.
    let folder = Path::new(address).parent().unwrap_or(Path::new("/"));
    let offer = match kind.map(|_| launch::Offer::new(folder)) {
        None => None,
        Some(Ok(offer)) => Some(offer),
        Some(Err(error)) => {
            return ServiceOutcome::Bypass(format!("the queue can't take its input ({error})"));
        }
    };
    let input = offer
        .as_ref()
        .zip(kind)
        .map(|(offer, kind)| (offer.socket.as_path(), kind));
    let request = ServiceRequest {
        input,
        asked_at,
        ..*request
    };
    // Not io::stdout(): its line buffer would keep a part back when a write fails halfway.
    // SAFETY: both stay open as long as this process.
    let (stdout, stderr) = unsafe { (fs::File::from_raw_fd(1), fs::File::from_raw_fd(2)) };
    let (mut stdout, mut stderr) = (ManuallyDrop::new(stdout), ManuallyDrop::new(stderr));
    through_service_stream(
        conn,
        &request,
        FIRST_FRAME_TIMEOUT,
        &mut *stdout,
        &mut *stderr,
    )
}

/// Sends one question and returns the answer's kind and text.
fn ask(kind: u8, payload: &[u8]) -> Option<(u8, String)> {
    let mut conn = connect(&default_socket_address()?, None)?;
    conn.set_read_timeout(Some(FIRST_FRAME_TIMEOUT)).ok()?;
    write_frame(&mut conn, kind, payload).ok()?;
    let mut head = [0u8; 5];
    conn.read_exact(&mut head).ok()?;
    let len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]);
    // The part that matters stands first; a list of builds can be long.
    let mut start = Vec::new();
    conn.take(u64::from(len.min(4096)))
        .read_to_end(&mut start)
        .ok()?;
    Some((head[0], String::from_utf8_lossy(&start).into_owned()))
}

/// None when a name or value can't be sent as it is.
fn collect_env() -> Option<BTreeMap<String, String>> {
    env::vars_os()
        .map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect()
}

/// `running`, `paused`, `draining` or `off`, or None when no service answers.
fn queue_mode() -> Option<String> {
    let (kind, start) = ask(FRAME_SNAPSHOT_REQUEST, b"")?;
    // It stands before the builds, so no command can be mistaken for it.
    let (_, after) = start.split_once("\"mode\":\"")?;
    (kind == FRAME_SNAPSHOT).then(|| after.split('"').next().unwrap_or_default().to_string())
}

/// Stops a build this agent, or this person's terminals, asked for.
fn stop_own_build(id: u32) -> Result<(), String> {
    let requester = env::var("T3CODE_THREAD_ID").unwrap_or_default();
    let requester = if requester.trim().is_empty() {
        "you"
    } else {
        requester.trim()
    };
    let mut request = format!("{{\"action\":\"stop\",\"buildId\":{id},\"requester\":");
    push_json_string(&mut request, requester);
    request.push('}');
    match ask(FRAME_CONTROL_REQUEST, request.as_bytes()) {
        Some((FRAME_CONTROL_REPLY, _)) => Ok(()),
        Some((_, why)) => Err(why),
        None => Err("No build service answers.".to_string()),
    }
}

struct QueueRequest<'a> {
    tool: &'a str,
    real: &'a Path,
    args: &'a [String],
    minimum_estimate: Option<u64>,
    first_estimate: Option<u64>,
    name: Option<&'a str>,
    lock_folder: bool,
}

/// Runs `request` through the queue and ends with its result. Without a queue the whole command,
/// `direct_args`, runs directly instead.
fn queue_or_run(caller: &Caller, request: &QueueRequest<'_>, direct_args: &[OsString]) -> ! {
    let sent = if direct_args.iter().all(|arg| arg.to_str().is_some()) {
        send_to_queue(caller, request, false, true)
    } else {
        eprintln!("[builds] {NOT_TEXT}; {}.", directly(request.tool));
        None
    };
    match sent {
        Some(code) => exit(code),
        None => caller.run_real(request.real, direct_args),
    }
}

const NOT_TEXT: &str = "its arguments, folder or environment aren't valid UTF-8 text";

fn directly(tool: &str) -> &'static str {
    if matches!(tool, "cargo" | "dotnet") {
        "building directly"
    } else {
        "running it directly"
    }
}

/// The exit code, or None after saying why the command has to run directly.
fn send_to_queue(
    caller: &Caller,
    request: &QueueRequest<'_>,
    redirect_stdout_to_stderr: bool,
    takes_input: bool,
) -> Option<i32> {
    let directly = directly(request.tool);
    let sendable = collect_env().filter(|_| {
        // Without a folder there is nothing to name either: it was deleted.
        env::current_dir().is_ok_and(|cwd| cwd.to_str().is_some())
            && request.real.to_str().is_some()
    });
    let Some(mut env_map) = sendable else {
        eprintln!("[builds] {NOT_TEXT}; {directly}.");
        return None;
    };
    if let Some(visited) = &caller.visited_env {
        env_map.insert(SHIM_VISITED_ENV.to_string(), visited.clone());
    }
    let memory_limit = fs::read_to_string("/proc/self/cgroup")
        .ok()
        .and_then(|own| tightest_memory_limit(&own, Path::new("/sys/fs/cgroup")));
    let outcome = through_service(
        default_socket_address().as_deref(),
        takes_input,
        &ServiceRequest {
            launcher: &caller.own,
            umask: launch::current_umask(),
            open_files: launch::open_files(),
            asked_at: None,
            input: None,
            tool: request.tool,
            real: request.real,
            cwd: &caller.cwd,
            args: request.args,
            env_map: &env_map,
            memory_limit,
            minimum_estimate: request.minimum_estimate,
            first_estimate: request.first_estimate,
            name: request.name,
            lock_folder: request.lock_folder,
            redirect_stdout_to_stderr,
        },
    );
    match outcome {
        ServiceOutcome::Exited(code) => return Some(code),
        // Both were dealt with while connecting.
        ServiceOutcome::Lost | ServiceOutcome::Retry(_) => {}
        ServiceOutcome::NoService => {
            eprintln!("[builds] no build service is running; {directly}.");
        }
        ServiceOutcome::Bypass(reason) if !reason.is_empty() => {
            eprintln!("[builds] {reason}; {directly}.");
        }
        ServiceOutcome::Bypass(_) => {}
    }
    None
}

fn main() {
    let raw: Vec<OsString> = env::args_os().skip(1).collect();
    if raw.first().is_some_and(|verb| verb == launch::LAUNCH_VERB) {
        launch::launch(&raw[1..]);
    }
    let caller = Caller::new();
    let called = env::args_os().next().map(PathBuf::from).unwrap_or_default();
    let tool = called
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let args: Vec<String> = raw
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();

    if matches!(tool.as_str(), "t3-build-service" | "t3-build-shim") {
        cli::main(&caller, &args, &raw);
    }

    let Some(real) = caller.real_tool(&tool) else {
        eprintln!("[builds] {tool} is not installed, or not on PATH.");
        exit(127)
    };

    let built_in = matches!(tool.as_str(), "cargo" | "dotnet");
    let (action, rule) = if built_in || caller.inside {
        (classify_command(&tool, &args, caller.inside), None)
    } else {
        cli::added_action(&caller, &tool, &args)
    };
    let request = |args| QueueRequest {
        tool: &tool,
        real: &real,
        args,
        minimum_estimate: None,
        first_estimate: rule.as_ref().and_then(|rule| rule.memory_bytes),
        name: None,
        lock_folder: rule.as_ref().is_some_and(|rule| rule.lock_folder),
    };
    match action {
        Action::Direct => caller.run_real(&real, &raw),
        Action::Queue => queue_or_run(&caller, &request(&args), &raw),
        Action::BuildThenRun {
            build_args,
            run_args_after_build,
        } => {
            // dotnet build writes MSBuild progress to stdout; keep stdout clean for the app run.
            // The input is for the program that runs afterwards.
            if raw.iter().any(|arg| arg.to_str().is_none()) {
                eprintln!("[builds] {NOT_TEXT}; {}.", directly(&tool));
                caller.run_real(&real, &raw);
            }
            match send_to_queue(&caller, &request(&build_args), tool == "dotnet", false) {
                Some(0) => caller.run_real(&real, &run_args_after_build),
                Some(code) => exit(code),
                None => caller.run_real(&real, &raw),
            }
        }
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
        let outcome = read_response_loop(&mut cursor, &mut out, &mut err, false, || {}, |_| {});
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
            launcher: Path::new("/b/t3-build-shim"),
            umask: 0o22,
            open_files: 1024,
            asked_at: None,
            input: None,
            tool: "cargo",
            real: Path::new("/usr/bin/cargo"),
            cwd: Path::new("/tmp"),
            args: &args,
            env_map: &env_map,
            memory_limit: None,
            minimum_estimate: None,
            first_estimate: None,
            name: None,
            lock_folder: false,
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
        let agent = "app-t3code.slice/app-t3code-agents_0a.slice/app-t3code-agents_0a-run.slice/t3code-claude-0a.scope";
        let limits = [
            ("app-t3code.slice/app-t3code-agents_0a.slice", "36"),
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
        let outcome = read_response_loop(&mut cursor, &mut out, &mut err, false, || {}, |_| {});
        assert_eq!(outcome, ServiceOutcome::Exited(75));
        assert!(String::from_utf8_lossy(&err).contains("oversized frame"));
    }

    #[test]
    fn says_once_that_an_output_was_closed_and_still_reports_the_result() {
        struct Closed;
        impl Write for Closed {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                Err(io::ErrorKind::BrokenPipe.into())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let mut raw = Vec::new();
        for (kind, data) in [
            (FRAME_ACK, "1"),
            (FRAME_STDOUT, "y"),
            (FRAME_STDOUT, "y"),
            (FRAME_STDERR, "seen"),
            (FRAME_EXIT, "141"),
        ] {
            write_frame(&mut raw, kind, data.as_bytes()).unwrap();
        }
        let mut err = Vec::new();
        let mut closed = Vec::new();
        let outcome = read_response_loop(
            &mut Cursor::new(raw),
            &mut Closed,
            &mut err,
            false,
            || {},
            |stream| {
                closed.extend_from_slice(stream);
            },
        );
        assert_eq!(outcome, ServiceOutcome::Exited(141));
        assert_eq!(
            (closed.as_slice(), err.as_slice()),
            (&b"o"[..], &b"seen"[..])
        );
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
        let outcome = read_response_loop(&mut cursor, &mut out, &mut err, false, || {}, |_| {});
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
        let dropped = read_response_loop(&mut cursor, &mut out, &mut err, false, || {}, |_| {});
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
        let json = encode_run_request_json(&ServiceRequest {
            launcher: Path::new("/b/t3-build-shim"),
            umask: 0o22,
            open_files: 1024,
            asked_at: Some("17.5"),
            input: Some((Path::new("/run/in"), launch::InputKind::Given)),
            tool: "cargo",
            real: Path::new("/usr/bin/cargo"),
            cwd: Path::new("/tmp/p"),
            args: &s(&["build", "--message-format=short"]),
            env_map: &env_map,
            memory_limit: Some(1 << 30),
            minimum_estimate: Some(2 << 30),
            first_estimate: Some(1 << 30),
            name: Some("type \"check\""),
            lock_folder: true,
            redirect_stdout_to_stderr: false,
        });
        assert_eq!(
            json,
            "{\"tool\":\"cargo\",\"real\":\"/usr/bin/cargo\",\"cwd\":\"/tmp/p\",\"args\":[\"build\",\"--message-format=short\"],\"env\":{\"K\":\"a\\\"b\\\\c\\nd\"},\"memoryLimitBytes\":1073741824,\"minimumEstimateBytes\":2147483648,\"firstEstimateBytes\":1073741824,\"name\":\"type \\\"check\\\"\",\"launch\":{\"launcher\":\"/b/t3-build-shim\",\"umask\":18,\"openFiles\":1024,\"input\":{\"socket\":\"/run/in\",\"given\":true}},\"reconnects\":true,\"askedAt\":17.5,\"lockFolder\":true}"
        );
    }
}
