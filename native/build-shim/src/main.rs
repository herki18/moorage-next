//! Stand-in binary for build tools (`cargo`, `dotnet`) on Linux.
//! Sends heavy commands through the build service queue and runs everything else directly.

use std::collections::BTreeMap;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, exit};

const INSIDE_ENV: &str = "MOORAGE_BUILD_INSIDE";
const SOCKET_ENV: &str = "MOORAGE_BUILD_SOCKET";
const CARGO_TARGET_DIR_ENVS: &[&str] = &["CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR"];

const FRAME_RUN_REQUEST: u8 = b'R';
const FRAME_STDOUT: u8 = b'o';
const FRAME_STDERR: u8 = b'e';
const FRAME_EXIT: u8 = b'x';
const FRAME_BYPASS: u8 = b'b';
const FRAME_ERROR: u8 = b'E';

const MAX_REQUEST_FRAME_BYTES: usize = 1024 * 1024;
const MAX_RESPONSE_FRAME_BYTES: usize = 4 * 1024 * 1024;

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

fn find_real_tool_in_dirs(tool: &str, own: &Path, dirs: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    let own_canonical = fs::canonicalize(own).ok();
    let own_identity = fs::metadata(own).ok().map(|m| (m.dev(), m.ino()));

    for dir in dirs {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(tool);
        let Some(meta) = is_executable_file(&candidate) else {
            continue;
        };
        if let Some((dev, ino)) = own_identity
            && meta.dev() == dev
            && meta.ino() == ino
        {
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

fn real_tool(tool: &str, own: &Path) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|p| env::split_paths(&p).collect())
        .unwrap_or_default();

    // Login shells can drop user toolchain folders from PATH.
    if tool == "cargo" {
        if let Some(cargo_home) = env::var_os("CARGO_HOME").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(cargo_home).join("bin"));
        }
        if let Some(home) = env::var_os("HOME").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(home).join(".cargo").join("bin"));
        }
    } else if tool == "dotnet" {
        if let Some(dotnet_root) = env::var_os("DOTNET_ROOT").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(dotnet_root));
        }
        if let Some(home) = env::var_os("HOME").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(home).join(".dotnet"));
        }
    }

    find_real_tool_in_dirs(tool, own, dirs)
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

fn is_heavy_subcommand(tool: &str, subcmd: &str) -> bool {
    match tool {
        "cargo" => matches!(
            subcmd,
            "build"
                | "b"
                | "check"
                | "c"
                | "test"
                | "t"
                | "clippy"
                | "doc"
                | "d"
                | "bench"
                | "rustc"
                | "install"
                | "nextest"
                | "miri"
        ),
        "dotnet" => matches!(subcmd, "build" | "test" | "publish" | "pack" | "msbuild"),
        _ => false,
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
    if inside {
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
    if is_heavy_subcommand(tool, subcmd) {
        return Action::Queue;
    }
    Action::Direct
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
    let mut workspace_root: Option<PathBuf> = None;

    for dir in canonical_cwd.ancestors() {
        let manifest = dir.join("Cargo.toml");
        if manifest.is_file() {
            if nearest_manifest.is_none() {
                nearest_manifest = Some(dir.to_path_buf());
            }
            if let Ok(content) = fs::read_to_string(&manifest)
                && content.lines().any(|line| line.trim().starts_with("[workspace]"))
            {
                workspace_root = Some(dir.to_path_buf());
            }
        }
    }

    workspace_root
        .or(nearest_manifest)
        .unwrap_or_else(|| canonical_cwd.to_path_buf())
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
    out.push_str("}}");
    out
}

fn default_socket_address() -> String {
    if let Ok(explicit) = env::var(SOCKET_ENV)
        && !explicit.trim().is_empty()
    {
        return explicit;
    }
    if let Ok(runtime_dir) = env::var("XDG_RUNTIME_DIR")
        && !runtime_dir.trim().is_empty()
    {
        return PathBuf::from(runtime_dir)
            .join("moorage-builds")
            .join("service.sock")
            .to_string_lossy()
            .into_owned();
    }
    if let Ok(state_home) = env::var("XDG_STATE_HOME")
        && !state_home.trim().is_empty()
    {
        return PathBuf::from(state_home)
            .join("moorage-builds")
            .join("service.sock")
            .to_string_lossy()
            .into_owned();
    }
    let home = env::var("HOME").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home)
        .join(".local")
        .join("state")
        .join("moorage-builds")
        .join("service.sock")
        .to_string_lossy()
        .into_owned()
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
) -> ServiceOutcome {
    let mut head = [0u8; 5];
    loop {
        if conn.read_exact(&mut head).is_err() {
            let _ = writeln!(stderr, "[builds] the build service went away; run the command again.");
            return ServiceOutcome::Exited(75);
        }
        let kind = head[0];
        let len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]) as usize;
        if len > MAX_RESPONSE_FRAME_BYTES {
            let _ = writeln!(
                stderr,
                "[builds] build service sent an oversized frame ({len} bytes); run the command again."
            );
            return ServiceOutcome::Exited(75);
        }
        let mut data = vec![0u8; len];
        if len > 0 && conn.read_exact(&mut data).is_err() {
            let _ = writeln!(stderr, "[builds] the build service went away; run the command again.");
            return ServiceOutcome::Exited(75);
        }
        match kind {
            FRAME_STDOUT => {
                let target: &mut dyn Write = if redirect_stdout_to_stderr { stderr } else { stdout };
                let _ = target.write_all(&data).and_then(|()| target.flush());
            }
            FRAME_STDERR => {
                let _ = stderr.write_all(&data).and_then(|()| stderr.flush());
            }
            FRAME_EXIT => {
                let code = String::from_utf8_lossy(&data).trim().parse::<i32>().unwrap_or(1);
                return ServiceOutcome::Exited(code);
            }
            FRAME_BYPASS => {
                let reason = String::from_utf8_lossy(&data).trim().to_string();
                return ServiceOutcome::Bypass(reason);
            }
            FRAME_ERROR => {
                let msg = String::from_utf8_lossy(&data);
                let _ = writeln!(stderr, "[builds] build service rejected request: {}", msg.trim());
                return ServiceOutcome::Exited(75);
            }
            _ => {
                let _ = writeln!(
                    stderr,
                    "[builds] build service sent an unknown frame type ({kind}); run the command again."
                );
                return ServiceOutcome::Exited(75);
            }
        }
    }
}

fn through_service(
    address: &str,
    tool: &str,
    real: &Path,
    cwd: &Path,
    args: &[String],
    env_map: &BTreeMap<String, String>,
    redirect_stdout_to_stderr: bool,
) -> ServiceOutcome {
    let Ok(mut conn) = UnixStream::connect(address) else {
        return ServiceOutcome::NoService;
    };
    let payload = encode_run_request_json(tool, real, cwd, args, env_map);
    if payload.len() > MAX_REQUEST_FRAME_BYTES {
        eprintln!("[builds] request exceeds size limit; building directly.");
        return ServiceOutcome::Bypass("request too large".to_string());
    }
    if write_frame(&mut conn, FRAME_RUN_REQUEST, payload.as_bytes()).is_err() {
        return ServiceOutcome::NoService;
    }
    let mut stdout = io::stdout();
    let mut stderr = io::stderr();
    read_response_loop(&mut conn, &mut stdout, &mut stderr, redirect_stdout_to_stderr)
}

fn collect_env() -> BTreeMap<String, String> {
    env::vars_os()
        .map(|(k, v)| (k.to_string_lossy().into_owned(), v.to_string_lossy().into_owned()))
        .collect()
}

fn run_real(real: &Path, args: &[String], env_override: Option<&BTreeMap<String, String>>) -> ! {
    let mut command = Command::new(real);
    command.args(args);
    if let Some(env_map) = env_override {
        command.env_clear();
        command.envs(env_map);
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

    let Some(real) = real_tool(&tool, &own) else {
        eprintln!("[builds] {tool} is not installed, or not on PATH.");
        exit(127)
    };

    let inside = env::var_os(INSIDE_ENV).is_some_and(|v| !v.is_empty());
    let action = classify_command(&tool, &args, inside);
    if action == Action::Direct {
        run_real(&real, &args, None);
    }

    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut env_map = collect_env();
    sanitize_cargo_env(&tool, &cwd, &mut env_map);
    let address = default_socket_address();

    match action {
        Action::Direct => run_real(&real, &args, None),
        Action::Queue => match through_service(&address, &tool, &real, &cwd, &args, &env_map, false)
        {
            ServiceOutcome::Exited(code) => exit(code),
            ServiceOutcome::NoService => {
                eprintln!("[builds] no build service is running; building directly.");
                run_real(&real, &args, Some(&env_map));
            }
            ServiceOutcome::Bypass(reason) => {
                if !reason.is_empty() {
                    eprintln!("[builds] {reason}; building directly.");
                }
                run_real(&real, &args, Some(&env_map));
            }
        },
        Action::BuildThenRun {
            build_args,
            run_args_after_build,
        } => match through_service(
            &address,
            &tool,
            &real,
            &cwd,
            &build_args,
            &env_map,
            // dotnet build writes MSBuild progress to stdout; keep stdout clean for the app run.
            tool == "dotnet",
        ) {
            ServiceOutcome::Exited(0) => {
                run_real(&real, &run_args_after_build, Some(&env_map));
            }
            ServiceOutcome::Exited(code) => exit(code),
            ServiceOutcome::NoService => {
                eprintln!("[builds] no build service is running; building directly.");
                run_real(&real, &args, Some(&env_map));
            }
            ServiceOutcome::Bypass(reason) => {
                if !reason.is_empty() {
                    eprintln!("[builds] {reason}; building directly.");
                }
                run_real(&real, &args, Some(&env_map));
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::os::unix::fs::symlink;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_string()).collect()
    }

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!("t3-build-shim-{label}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn skips_symlink_to_self_and_non_executable_files() {
        let root = make_temp_dir("real-tool");
        let shim_dir = root.join("shim");
        let link_dir = root.join("links");
        let non_exec_dir = root.join("nonexec");
        let real_dir = root.join("real");
        for dir in [&shim_dir, &link_dir, &non_exec_dir, &real_dir] {
            fs::create_dir_all(dir).unwrap();
        }

        let own = shim_dir.join("t3-build-shim");
        fs::write(&own, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&own, fs::Permissions::from_mode(0o755)).unwrap();

        let link = link_dir.join("cargo");
        symlink(&own, &link).unwrap();

        let non_exec = non_exec_dir.join("cargo");
        fs::write(&non_exec, "not executable").unwrap();
        fs::set_permissions(&non_exec, fs::Permissions::from_mode(0o644)).unwrap();

        let real = real_dir.join("cargo");
        fs::write(&real, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o755)).unwrap();

        let found = find_real_tool_in_dirs(
            "cargo",
            &own,
            vec![PathBuf::new(), link_dir, non_exec_dir, real_dir.clone()],
        );
        assert_eq!(found, Some(real));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn classifies_help_small_nested_and_heavy_commands() {
        assert_eq!(classify_command("cargo", &s(&["--version"]), false), Action::Direct);
        assert_eq!(classify_command("cargo", &s(&["tree"]), false), Action::Direct);
        assert_eq!(classify_command("cargo", &s(&["fmt"]), false), Action::Direct);
        assert_eq!(classify_command("cargo", &s(&["metadata"]), false), Action::Direct);
        assert_eq!(classify_command("cargo", &s(&["build", "--help"]), false), Action::Direct);
        assert_eq!(classify_command("cargo", &s(&["test", "-h"]), false), Action::Direct);
        assert_eq!(classify_command("cargo", &s(&["build"]), true), Action::Direct);
        assert_eq!(classify_command("cargo", &s(&["build", "--release"]), false), Action::Queue);
        assert_eq!(
            classify_command("cargo", &s(&["+nightly", "-C", "sub", "check"]), false),
            Action::Queue
        );

        assert_eq!(classify_command("dotnet", &s(&["--version"]), false), Action::Direct);
        assert_eq!(classify_command("dotnet", &s(&["build", "--help"]), false), Action::Direct);
        assert_eq!(classify_command("dotnet", &s(&["build", "-h"]), false), Action::Direct);
        assert_eq!(classify_command("dotnet", &s(&["build", "-?"]), false), Action::Direct);
        assert_eq!(classify_command("dotnet", &s(&["build"]), false), Action::Queue);
        assert_eq!(classify_command("dotnet", &s(&["test"]), false), Action::Queue);
        assert_eq!(classify_command("dotnet", &s(&["build"]), true), Action::Direct);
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
    fn sanitizes_cargo_target_dir_outside_project_but_keeps_inside_project() {
        let root = make_temp_dir("target-dir");
        let project = root.join("proj");
        let member = project.join("crates").join("app");
        let shared = root.join("everyone");
        fs::create_dir_all(&member).unwrap();
        fs::create_dir_all(&shared).unwrap();
        fs::write(project.join("Cargo.toml"), "[workspace]\nmembers = [\"crates/app\"]\n").unwrap();
        fs::write(member.join("Cargo.toml"), "[package]\nname = \"app\"\n").unwrap();

        let canon_member = fs::canonicalize(&member).unwrap();
        assert!(!should_keep_cargo_target_dir(&shared.to_string_lossy(), &canon_member));
        assert!(should_keep_cargo_target_dir("target-alt", &canon_member));
        assert!(should_keep_cargo_target_dir(
            &project.join("target-custom").to_string_lossy(),
            &canon_member
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_oversized_response_frame_without_allocating() {
        let mut raw = Vec::new();
        raw.push(FRAME_STDOUT);
        raw.extend_from_slice(&((MAX_RESPONSE_FRAME_BYTES as u32) + 1).to_le_bytes());

        let mut cursor = Cursor::new(raw);
        let mut out = Vec::new();
        let mut err = Vec::new();
        let outcome = read_response_loop(&mut cursor, &mut out, &mut err, false);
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
        let outcome = read_response_loop(&mut cursor, &mut out, &mut err, false);
        assert_eq!(outcome, ServiceOutcome::Bypass("build queue is off".to_string()));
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
        );
        assert_eq!(
            json,
            "{\"tool\":\"cargo\",\"real\":\"/usr/bin/cargo\",\"cwd\":\"/tmp/p\",\"args\":[\"build\",\"--message-format=short\"],\"env\":{\"K\":\"a\\\"b\\\\c\\nd\"}}"
        );
    }
}
