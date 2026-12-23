//! What Linux offers: signals, a memory group per command, and what a group used.

use std::ffi::{OsString, c_int, c_ulong, c_void};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, ExitStatus};
use std::sync::atomic::{AtomicI32, AtomicU32, Ordering::SeqCst};
use std::time::{Duration, Instant};
use std::{env, fs, io, ptr, thread};

pub const SIGHUP: c_int = 1;
const SIGINT: c_int = 2;
const SIGQUIT: c_int = 3;
pub const SIGKILL: c_int = 9;
const SIGUSR2: c_int = 12;
pub const SIGTERM: c_int = 15;
const SIGCHLD: c_int = 17;
const PR_SET_PDEATHSIG: c_int = 1;
const PR_SET_CHILD_SUBREAPER: c_int = 36;
const F_SETFD: c_int = 2;
const POLLIN: i16 = 1;
const SIG_IGN: usize = 1;
const SA_SIGINFO: c_int = 4;
const SA_RESTART: c_int = 0x1000_0000;

/// Beside the agents' groups, with their low share of the processor but outside their memory limit.
const SLICE: &str = "app-t3code-turn.slice";
const CGROUPS: &str = "/sys/fs/cgroup";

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

/// One bit per signal, so that a second one doesn't hide the first.
static CAUGHT: AtomicU32 = AtomicU32::new(0);

extern "C" fn catch(signal: c_int, info: *const SigInfo, _: *const c_void) {
    // SAFETY: the system hands a valid siginfo to a handler set with SA_SIGINFO.
    // What a terminal sends (code above 0) reaches the command too, so it isn't passed on.
    if unsafe { (*info).code } <= 0 {
        CAUGHT.fetch_or(1 << signal, SeqCst);
    }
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

pub fn caught() -> Vec<c_int> {
    let bits = CAUGHT.swap(0, SeqCst);
    (1..32).filter(|signal| bits & (1 << signal) != 0).collect()
}

/// A caller may have this ignored, and then no result of a command could be read.
pub fn notice_children() {
    handle(SIGCHLD, 0, 0);
}

pub fn send(pid: u32, signal: c_int) {
    // SAFETY: only sends a signal.
    unsafe { kill(pid as c_int, signal) };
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

static KILL_FILE: AtomicI32 = AtomicI32::new(-1);
static COMMAND: AtomicI32 = AtomicI32::new(0);

/// `turn` is gone, however that happened: end everything here at once, this program included.
extern "C" fn end_all(_: c_int) {
    // SAFETY: write and kill may be called from a signal handler.
    unsafe {
        write(KILL_FILE.load(SeqCst), c"1".as_ptr().cast(), 1);
        kill(COMMAND.load(SeqCst), SIGKILL);
    }
}

/// Starts the command in the process group `turn` was in, so that a terminal treats it as usual.
/// The guard leaves that group: whoever kills the group must not take the guard along.
pub fn guard(command: &mut Command, fd: RawFd, group: c_int, turn: u32) -> io::Result<Child> {
    if let Some(file) = own_group().and_then(|path| {
        fs::OpenOptions::new()
            .write(true)
            .open(format!("{CGROUPS}{path}/cgroup.kill"))
            .ok()
    }) {
        KILL_FILE.store(file.as_raw_fd(), SeqCst);
        std::mem::forget(file);
    }
    handle(SIGUSR2, end_all as *const () as usize, 0);
    // SAFETY: these only change this process, and may be called between fork and exec.
    unsafe {
        fcntl(fd, F_SETFD, 1);
        setpgid(0, 0);
        prctl(PR_SET_CHILD_SUBREAPER, 1);
        command.pre_exec(move || {
            setpgid(0, group);
            prctl(PR_SET_PDEATHSIG, SIGKILL as c_ulong);
            Ok(())
        });
        if getppid() != turn as c_int {
            end_all(0);
        }
    }
    let child = command.spawn()?;
    COMMAND.store(child.id() as i32, SeqCst);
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

pub fn own_group() -> Option<String> {
    let mine = fs::read_to_string("/proc/self/cgroup").ok()?;
    Some(mine.trim().strip_prefix("0::")?.to_owned())
}

/// The group a command will get, and the program in front of it that makes it. One that names its
/// memory leaves the agents' groups: what they use must not end it. The others stay beside their
/// agent, under the limit all agents share. None where systemd isn't there, as in a container.
pub fn new_group(id: &str, memory: Option<u64>) -> Option<(String, Vec<OsString>)> {
    env::var_os("XDG_RUNTIME_DIR")?;
    // SAFETY: can't fail.
    let user = unsafe { getuid() };
    let manager = format!("/user.slice/user-{user}.slice/user@{user}.service");
    let unit = format!("turn-{id}.scope");
    let beside = own_group()
        .filter(|mine| memory.is_none() && mine.starts_with(&format!("{manager}/")))
        .and_then(|mine| Some(mine.rsplit_once('/')?.0.to_owned()))
        .filter(|parent| parent.ends_with(".slice"));
    let slice = beside
        .as_deref()
        .map_or(SLICE, |parent| parent.rsplit('/').next().unwrap_or(SLICE));
    let mut front: Vec<OsString> = [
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

/// What a group holds that can't be dropped, in bytes.
pub fn group_memory(path: &str) -> Option<u64> {
    number(&read(path, "memory.stat")?, "anon")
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
pub fn end_group(path: &str, patience: Duration) -> bool {
    let start = Instant::now();
    if !patience.is_zero() && !is_group_empty(path) {
        signal_group(path, SIGTERM);
    }
    while !is_group_empty(path) {
        if start.elapsed() >= patience {
            signal_group(path, SIGKILL);
        }
        if start.elapsed() >= patience + Duration::from_secs(3) {
            return false;
        }
        thread::sleep(Duration::from_millis(10));
    }
    true
}

fn state(pid: &str) -> Option<char> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // The name in brackets may hold anything, also spaces and brackets.
    stat.rsplit_once(") ")?.1.chars().next()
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
