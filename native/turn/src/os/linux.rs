//! What Linux offers: signals, a memory group per command, and what a group used.

use std::ffi::{OsString, c_int, c_ulong, c_void};
use std::fs::{DirBuilder, File, OpenOptions};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicI32, AtomicU32, Ordering::SeqCst};
use std::time::{Duration, Instant};
use std::{env, fs, io, ptr, thread};

pub const SIGHUP: c_int = 1;
const SIGINT: c_int = 2;
const SIGQUIT: c_int = 3;
pub const SIGKILL: c_int = 9;
const SIGUSR2: c_int = 12;
const SIGPIPE: c_int = 13;
pub const SIGTERM: c_int = 15;
const SIGCHLD: c_int = 17;
const PR_SET_PDEATHSIG: c_int = 1;
const PR_SET_CHILD_SUBREAPER: c_int = 36;
const F_SETFD: c_int = 2;
const WNOHANG: c_int = 1;
const POLLIN: i16 = 1;
const POLLERR: i16 = 8;
const POLLHUP: i16 = 16;
const SIG_IGN: usize = 1;
const SA_SIGINFO: c_int = 4;
const SA_RESTART: c_int = 0x1000_0000;

/// Beside the agents' groups, with their low share of the processor but outside their memory limit.
const SLICE: &str = "app-t3code-turn.slice";
const CGROUPS: &str = "/sys/fs/cgroup";

pub const NO_GROUP: &str = "systemd can't make a group for it here";
pub const OUT_OF_MEMORY: &str = "a program in this command was ended because memory ran out.";

/// The program in front of a command that makes its group, with its arguments.
pub type Front = Vec<OsString>;

/// `struct sigaction` and the start of `siginfo_t`, as 64-bit Linux lays them out.
#[repr(C)]
struct SigAction {
    handler: usize,
    mask: [u64; 16],
    flags: c_int,
    restorer: usize,
}

#[repr(C)]
struct SigInfo {
    signal: c_int,
    errno: c_int,
    code: c_int,
}

#[repr(C)]
struct PollFd {
    fd: RawFd,
    events: i16,
    found: i16,
}

unsafe extern "C" {
    fn kill(pid: c_int, signal: c_int) -> c_int;
    fn sigaction(signal: c_int, new: *const SigAction, old: *mut SigAction) -> c_int;
    fn prctl(option: c_int, value: c_ulong, ...) -> c_int;
    fn waitpid(pid: c_int, status: *mut c_int, options: c_int) -> c_int;
    fn setpgid(pid: c_int, group: c_int) -> c_int;
    fn getpgrp() -> c_int;
    fn getppid() -> c_int;
    fn getuid() -> u32;
    fn fcntl(fd: c_int, command: c_int, ...) -> c_int;
    fn poll(fds: *mut PollFd, count: c_ulong, milliseconds: c_int) -> c_int;
    fn write(fd: c_int, bytes: *const c_void, count: usize) -> isize;
}

fn handle(signal: c_int, handler: usize, flags: c_int) {
    let new = SigAction {
        handler,
        mask: [0; 16],
        flags,
        restorer: 0,
    };
    // SAFETY: the struct lives through the call; the handlers only touch atomics and `write`.
    unsafe { sigaction(signal, &new, ptr::null_mut()) };
}

/// One bit per signal, so that a second one doesn't hide the first. Those a terminal sent, which
/// reach the command by themselves once it runs, are kept apart.
static SENT: AtomicU32 = AtomicU32::new(0);
static TYPED: AtomicU32 = AtomicU32::new(0);

extern "C" fn catch(signal: c_int, info: *const SigInfo, _: *const c_void) {
    // SAFETY: the system hands a valid siginfo to a handler set with SA_SIGINFO.
    let is_sent = unsafe { (*info).code } <= 0;
    (if is_sent { &SENT } else { &TYPED }).fetch_or(1 << signal, SeqCst);
}

/// From here on signals sent to this program are collected for `caught`.
pub fn catch_signals() {
    for signal in [SIGHUP, SIGINT, SIGQUIT, SIGTERM] {
        let mut old = SigAction {
            handler: 0,
            mask: [0; 16],
            flags: 0,
            restorer: 0,
        };
        // SAFETY: only reads the present handler into the struct.
        let known = unsafe { sigaction(signal, ptr::null(), &mut old) } == 0;
        // One that was ignored, as under nohup, stays so for the command as well.
        if known && old.handler != SIG_IGN {
            handle(signal, catch as *const () as usize, SA_SIGINFO | SA_RESTART);
        }
    }
}

/// What was sent since the last call, and what was typed.
pub fn caught() -> (Vec<c_int>, Vec<c_int>) {
    let list = |bits: u32| (1..32).filter(|signal| bits & (1 << signal) != 0).collect();
    (list(SENT.swap(0, SeqCst)), list(TYPED.swap(0, SeqCst)))
}

/// For the commands that only print: ends quietly when nobody reads on.
pub fn end_with_reader() {
    handle(SIGPIPE, 0, 0);
}

pub fn arguments() -> Vec<OsString> {
    env::args_os().skip(1).collect()
}

pub fn parent() -> c_int {
    // SAFETY: can't fail.
    unsafe { getppid() }
}

/// Whether the program that started this one is gone, and nobody reads what this one says.
pub fn is_abandoned(first_parent: &c_int) -> bool {
    let mut stderr = PollFd {
        fd: 2,
        events: 0,
        found: 0,
    };
    // SAFETY: one valid entry.
    parent() != *first_parent
        && unsafe { poll(&mut stderr, 1, 0) } > 0
        && stderr.found & (POLLERR | POLLHUP) != 0
}

/// A caller may have this ignored, and then no result of a command could be read.
pub fn notice_children() {
    handle(SIGCHLD, 0, 0);
}

pub fn send(pid: u32, signal: c_int) {
    // SAFETY: only sends a signal.
    unsafe { kill(pid as c_int, signal) };
}

/// Becomes the command. Only returns when it can't be run.
pub fn replace_by(words: &[OsString]) -> io::Error {
    Command::new(&words[0]).args(&words[1..]).exec()
}

pub fn process_group() -> c_int {
    // SAFETY: can't fail.
    unsafe { getpgrp() }
}

/// Lets `fd` survive into the program that `command` starts, which is told to end this way when the
/// thread that started it does.
pub fn hand_over(command: &mut Command, fd: RawFd) {
    // SAFETY: both calls may be made between fork and exec.
    unsafe {
        command.pre_exec(move || {
            fcntl(fd, F_SETFD, 0);
            prctl(PR_SET_PDEATHSIG, SIGUSR2 as c_ulong);
            Ok(())
        });
    }
}

/// Whether something can be read, or the other end is gone, within `time`.
pub fn is_readable(fd: &impl AsRawFd, time: Duration) -> bool {
    let mut one = PollFd {
        fd: fd.as_raw_fd(),
        events: POLLIN,
        found: 0,
    };
    // SAFETY: one valid entry.
    unsafe { poll(&mut one, 1, time.as_millis() as c_int) > 0 }
}

pub fn exit_code(status: ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
}

// ---- The guard: stands between `turn` and the command, inside the command's group.

/// Only ever the `cgroup.kill` of the group made for this command. -1 without one.
static KILL_FILE: AtomicI32 = AtomicI32::new(-1);
static COMMAND: AtomicI32 = AtomicI32::new(0);

/// `turn` is gone, however that happened: end everything at once. With a group of its own that
/// includes this program; without one, the command ends and `end_leftovers` sees to the rest.
extern "C" fn end_all(_: c_int) {
    let (file, command) = (KILL_FILE.load(SeqCst), COMMAND.load(SeqCst));
    // SAFETY: write and kill may be called from a signal handler.
    unsafe {
        if file >= 0 {
            write(file, c"1".as_ptr().cast(), 1);
        }
        if command > 0 {
            kill(command, SIGKILL);
        }
    }
}

/// Whether `path` is a group this program makes for one command. Everything that ends a whole group
/// asks this first: any other group is somebody else's, such as the agent's that called `turn`.
fn is_own_kind(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or("");
    let id = name
        .strip_prefix("turn-")
        .and_then(|name| name.strip_suffix(".scope"));
    id.and_then(|id| id.split_once('-'))
        .is_some_and(|(time, pid)| {
            let is_number =
                |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
            time.len() == 20 && is_number(time) && is_number(pid)
        })
}

/// `expected`, if this program really runs in it.
pub fn confirm_group(expected: &str) -> Option<String> {
    own_group().filter(|own| own == expected && is_own_kind(own))
}

/// Starts the command in the process group `turn` was in, so that a terminal treats it as usual.
/// The guard leaves that group: whoever kills the group must not take the guard along.
/// `own` comes from `confirm_group`.
pub fn guard(
    command: &mut Command,
    fd: RawFd,
    group: c_int,
    turn: u32,
    own: Option<&str>,
) -> io::Result<Child> {
    if let Some(path) = own {
        let file = format!("{CGROUPS}{path}/cgroup.kill");
        if let Ok(file) = fs::OpenOptions::new().write(true).open(file) {
            KILL_FILE.store(file.as_raw_fd(), SeqCst);
            std::mem::forget(file);
        }
    }
    handle(SIGUSR2, end_all as *const () as usize, 0);
    // Whoever asks every program here to end means the command. It must get the time to do so.
    let mut before = [(SIGHUP, 0), (SIGINT, 0), (SIGQUIT, 0), (SIGTERM, 0)];
    for (signal, handler) in &mut before {
        let mut old = SigAction {
            handler: 0,
            mask: [0; 16],
            flags: 0,
            restorer: 0,
        };
        // SAFETY: only reads the present handler into the struct.
        unsafe { sigaction(*signal, ptr::null(), &mut old) };
        *handler = old.handler;
        handle(*signal, SIG_IGN, 0);
    }
    // SAFETY: these only change this process, and may be called between fork and exec.
    unsafe {
        fcntl(fd, F_SETFD, 1);
        setpgid(0, 0);
        prctl(PR_SET_CHILD_SUBREAPER, 1);
        command.pre_exec(move || {
            setpgid(0, group);
            prctl(PR_SET_PDEATHSIG, SIGKILL as c_ulong);
            for (signal, handler) in before {
                handle(signal, handler, 0);
            }
            Ok(())
        });
    }
    if parent() != turn as c_int {
        return Err(io::Error::other("its `turn` is gone"));
    }
    let child = command.spawn()?;
    COMMAND.store(child.id() as i32, SeqCst);
    // It may have gone before there was anything to end.
    if parent() != turn as c_int {
        end_all(0);
    }
    Ok(child)
}

/// Waits for the command, and meanwhile takes note of the end of others that were left to this
/// program: a script may wait for one of those to be gone.
pub fn wait(child: &Child) -> ExitStatus {
    loop {
        let mut status = 0;
        // SAFETY: only writes the status.
        let pid = unsafe { waitpid(-1, &mut status, 0) };
        if pid == child.id() as c_int {
            COMMAND.store(0, SeqCst);
            return ExitStatus::from_raw(status);
        }
        if pid < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
            return ExitStatus::from_raw(1 << 8);
        }
    }
}

/// Ends what the command left running. The guard does this itself: `turn` may be killed together
/// with the command, and then nobody else would. Without a group of its own it only knows what the
/// command left to it as a parent.
pub fn end_leftovers(patience: Duration, own: Option<&str>) -> Vec<String> {
    let me = std::process::id().to_string();
    let left = || -> Vec<u32> {
        let all = match own {
            Some(path) => read(path, "cgroup.procs"),
            None => fs::read_to_string(format!("/proc/{me}/task/{me}/children")).ok(),
        };
        let all = all.unwrap_or_default();
        let others = all.split_whitespace().filter(|pid| *pid != me);
        others.filter_map(|pid| pid.parse().ok()).collect()
    };
    let start = Instant::now();
    let mut asked = Vec::new();
    let mut names = Vec::new();
    loop {
        // Takes note of the end of those that are this program's children by now.
        // SAFETY: a null status is allowed.
        while unsafe { waitpid(-1, ptr::null_mut(), WNOHANG) } > 0 {}
        let left = left();
        if left.is_empty() || start.elapsed() > patience + Duration::from_secs(3) {
            return names;
        }
        // Most are just about to end by themselves.
        if start.elapsed() < Duration::from_millis(200) {
            thread::sleep(Duration::from_millis(5));
            continue;
        }
        let is_late = start.elapsed() > patience;
        for pid in left {
            if is_late {
                send(pid, SIGKILL);
            } else if !asked.contains(&pid) {
                let name = fs::read_to_string(format!("/proc/{pid}/comm")).unwrap_or_default();
                names.push(name.trim().to_owned());
                send(pid, SIGTERM);
                asked.push(pid);
            }
        }
        thread::sleep(Duration::from_millis(5));
    }
}

// ---- Groups

fn read(path: &str, file: &str) -> Option<String> {
    fs::read_to_string(format!("{CGROUPS}{path}/{file}")).ok()
}

fn number(text: &str, name: &str) -> Option<u64> {
    let line = text
        .lines()
        .find_map(|line| line.strip_prefix(name)?.strip_prefix(' '))?;
    line.trim().parse().ok()
}

fn own_group() -> Option<String> {
    let mine = fs::read_to_string("/proc/self/cgroup").ok()?;
    Some(mine.trim().strip_prefix("0::")?.to_owned())
}

/// Where this user's systemd listens. Cron jobs and some logins don't have the variable.
pub fn runtime_folder() -> PathBuf {
    // SAFETY: can't fail.
    let usual = || format!("/run/user/{}", unsafe { getuid() }).into();
    env::var_os("XDG_RUNTIME_DIR")
        .filter(|own| !own.is_empty())
        .map_or_else(usual, PathBuf::from)
}

/// The group a command will get, and the program in front of it that makes it. One that names its
/// memory leaves the agents' groups: what they use must not end it. The others stay beside their
/// agent, under the limit all agents share. None where systemd isn't there, as in a container.
pub fn new_group(id: &str, memory: Option<u64>) -> Option<(String, Front)> {
    // SAFETY: can't fail.
    let user = unsafe { getuid() };
    fs::exists(runtime_folder().join("systemd"))
        .ok()
        .filter(|is_there| *is_there)?;
    let manager = format!("/user.slice/user-{user}.slice/user@{user}.service");
    let unit = format!("turn-{id}.scope");
    let beside = own_group()
        .filter(|mine| memory.is_none() && mine.starts_with(&format!("{manager}/")))
        .and_then(|mine| Some(mine.rsplit_once('/')?.0.to_owned()))
        .filter(|parent| parent.ends_with(".slice"));
    let slice = beside
        .as_deref()
        .map_or(SLICE, |parent| parent.rsplit('/').next().unwrap_or(SLICE));
    let mut front: Front = [
        "systemd-run",
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        "--no-ask-password",
    ]
    .into_iter()
    .map(OsString::from)
    .collect();
    front.push(format!("--slice={slice}").into());
    front.push(format!("--unit={unit}").into());
    front.push("--expand-environment=no".into());
    // The kernel ends the largest program; the rest of the command can still say what happened.
    let mut limits = vec!["OOMPolicy=continue".to_owned()];
    if let Some(bytes) = memory {
        limits.extend([format!("MemoryMax={bytes}"), "MemorySwapMax=0".to_owned()]);
    }
    front.extend(
        limits
            .iter()
            .map(|limit| format!("--property={limit}").into()),
    );
    front.push("--".into());
    let parent = beside.unwrap_or_else(|| format!("{manager}/app.slice/app-t3code.slice/{SLICE}"));
    Some((format!("{parent}/{unit}"), front))
}

/// Peak memory in bytes, processor time in milliseconds, and how many programs ran out of memory.
pub fn group_totals(path: &str) -> Option<(u64, u64, u64)> {
    let peak = read(path, "memory.peak")?.trim().parse().ok()?;
    let time = number(&read(path, "cpu.stat")?, "usage_usec")? / 1000;
    Some((
        peak,
        time,
        number(&read(path, "memory.events")?, "oom_kill")?,
    ))
}

/// What a group holds that can't be dropped, in bytes. Files in /tmp or /dev/shm are memory, too.
pub fn group_memory(path: &str) -> Option<u64> {
    let stat = read(path, "memory.stat")?;
    Some(number(&stat, "anon")? + number(&stat, "shmem").unwrap_or(0))
}

/// Processor time used so far, in milliseconds, and whether something waits for the disk just now.
pub fn group_work(path: &str) -> Option<(u64, bool)> {
    let time = number(&read(path, "cpu.stat")?, "usage_usec")? / 1000;
    let waits = read(path, "cgroup.procs")?
        .lines()
        .any(|pid| state(pid) == Some('D'));
    Some((time, waits))
}

pub fn is_group_empty(path: &str) -> bool {
    read(path, "cgroup.events").is_none_or(|events| number(&events, "populated") == Some(0))
}

pub fn signal_group(path: &str, signal: c_int) {
    if !is_own_kind(path) {
        return;
    }
    if signal == SIGKILL {
        let _ = fs::write(format!("{CGROUPS}{path}/cgroup.kill"), "1");
        return;
    }
    for pid in read(path, "cgroup.procs").unwrap_or_default().lines() {
        if let Ok(pid) = pid.parse() {
            send(pid, signal);
        }
    }
}

/// Ends what is left in a group. False when something can't be ended.
pub fn end_group(path: &str) -> bool {
    if !is_own_kind(path) {
        return true;
    }
    let start = Instant::now();
    while !is_group_empty(path) {
        signal_group(path, SIGKILL);
        if start.elapsed() >= Duration::from_secs(3) {
            return false;
        }
        thread::sleep(Duration::from_millis(5));
    }
    true
}

/// systemd can miss that a group is empty again when its programs were killed while it was made. It
/// may not even have made it yet, so this asks without looking.
pub fn forget_group(path: &str) {
    let unit = path.rsplit('/').next().unwrap_or("");
    if is_own_kind(path) {
        // Not waited for: others want to look at the line meanwhile.
        let _ = Command::new("systemctl")
            .args(["--user", "--no-block", "stop", unit])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

fn state(pid: &str) -> Option<char> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // The name in brackets may hold anything, also spaces and brackets.
    stat.rsplit_once(") ")?.1.chars().next()
}

/// Whether a process with this number is a `turn`.
pub fn is_turn(pid: u32) -> bool {
    fs::read_to_string(format!("/proc/{pid}/comm")).is_ok_and(|name| name.trim() == "turn")
}

/// Stopped, as Ctrl-Z does.
pub fn is_paused(pid: u32) -> bool {
    matches!(state(&pid.to_string()), Some('T' | 't'))
}

/// `MemTotal` or `MemAvailable`, in bytes.
pub fn computer_memory(name: &str) -> Option<u64> {
    let text = fs::read_to_string("/proc/meminfo").ok()?;
    let line = text
        .lines()
        .find_map(|line| line.strip_prefix(name)?.strip_prefix(':'))?;
    let kilobytes: u64 = line.split_whitespace().next()?.parse().ok()?;
    Some(kilobytes << 10)
}

// ---- Files

pub fn home() -> io::Result<PathBuf> {
    env::var_os("HOME")
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| io::Error::other("HOME is not set"))
}

/// Commands may name secrets.
pub fn private() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.mode(0o600);
    options
}

pub fn make_private_folder(path: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(path)
}

/// What tells a file from any other.
pub fn file_id(file: &File) -> io::Result<(u64, u64)> {
    file.metadata().map(|file| (file.ino(), file.dev()))
}

pub fn file_id_at(path: &Path) -> io::Result<(u64, u64)> {
    fs::metadata(path).map(|file| (file.ino(), file.dev()))
}

pub fn read_file(path: &Path) -> io::Result<Vec<u8>> {
    fs::read(path)
}

pub fn rename(from: &Path, to: &Path) -> io::Result<()> {
    fs::rename(from, to)
}

pub fn remove(path: &Path) -> io::Result<()> {
    fs::remove_file(path)
}

pub fn spelled(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

pub fn plain_name(name: String) -> String {
    name
}

pub fn is_same_folder(one: &str, other: &str) -> bool {
    one == other
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_group_made_for_one_command_may_be_ended() {
        let agents = "/user.slice/app.slice/app-t3code-agents.slice";
        assert!(is_own_kind(&format!(
            "{agents}/turn-01798038094846113169-1755026.scope"
        )));
        for other in [
            format!("{agents}/t3code-claude-a65dba0b.scope"),
            format!("{agents}/turn-01798038094846113169-1755026.scope/inner"),
            format!("{agents}/turn-.scope"),
            format!("{agents}/turn-bench.scope"),
            format!("{agents}/app-t3code-turn.slice"),
            agents.to_owned(),
            "/".to_owned(),
            String::new(),
        ] {
            assert!(!is_own_kind(&other), "{other}");
            assert!(confirm_group(&other).is_none());
        }
        // This test runs in somebody else's group.
        let mine = own_group().unwrap_or_default();
        assert!(confirm_group(&mine).is_none());
    }
}
