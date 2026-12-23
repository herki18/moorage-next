//! What Linux knows about a command: its processes, their work and memory, and how to end them.

use std::collections::HashMap;
use std::ffi::{OsString, c_int, c_ulong, c_void};
use std::fs;
use std::io;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::ptr;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
use std::thread;
use std::time::{Duration, Instant};

/// Shorter than callers usually wait before they force this program to end.
const ASK_FIRST: Duration = Duration::from_secs(2);
const GIVE_UP: Duration = Duration::from_secs(10);

const SIGHUP: c_int = 1;
const SIGINT: c_int = 2;
const SIGQUIT: c_int = 3;
const SIGKILL: c_int = 9;
const SIGTERM: c_int = 15;
const SIGCHLD: c_int = 17;
/// The memory groups of all commands with a limit of their own are in here.
const SLICE: &str = "turn.slice";
const PR_SET_PDEATHSIG: c_int = 1;
const PR_SET_CHILD_SUBREAPER: c_int = 36;

const SIG_IGN: usize = 1;
const SA_SIGINFO: c_int = 4;
const SA_RESTART: c_int = 0x1000_0000;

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

unsafe extern "C" {
    fn kill(pid: c_int, signal: c_int) -> c_int;
    fn sigaction(signal: c_int, new: *const SigAction, old: *mut SigAction) -> c_int;
    fn prctl(option: c_int, value: c_ulong, ...) -> c_int;
    fn waitpid(pid: c_int, status: *mut c_int, options: c_int) -> c_int;
    fn getuid() -> u32;
}

/// One bit per signal, so that a second one doesn't hide the first.
static CAUGHT: AtomicU32 = AtomicU32::new(0);
/// Programs that were below this one before it started anything: a shell may turn into this program.
static NOT_OURS: OnceLock<Vec<i32>> = OnceLock::new();

extern "C" fn catch(signal: c_int, info: *const SigInfo, _: *const c_void) {
    // SAFETY: the system hands a valid siginfo to a handler set with SA_SIGINFO.
    // What a terminal sends (code above 0) reaches the command too, so it isn't passed on.
    if unsafe { (*info).code } <= 0 {
        CAUGHT.fetch_or(1 << signal, SeqCst);
    }
}

/// The signals other programs sent to this one since the last call.
pub fn caught() -> Vec<c_int> {
    let bits = CAUGHT.swap(0, SeqCst);
    (1..32).filter(|signal| bits & (1 << signal) != 0).collect()
}

/// A caller may have this ignored, and then no result of a command could be read.
pub fn notice_children() {
    let new = SigAction {
        handler: 0,
        mask: [0; 16],
        flags: 0,
        restorer: 0,
    };
    // SAFETY: sets the default again, with a struct that lives through the call.
    unsafe { sigaction(SIGCHLD, &new, ptr::null_mut()) };
}

/// Call from the main thread: the command is asked to end when the thread that started it does.
pub fn spawn(command: &mut Command) -> io::Result<Child> {
    let new = SigAction {
        handler: catch as *const () as usize,
        mask: [0; 16],
        flags: SA_SIGINFO | SA_RESTART,
        restorer: 0,
    };
    let me = std::process::id();
    let before = fs::read_to_string(format!("/proc/self/task/{me}/children")).unwrap_or_default();
    let _ = NOT_OURS.set(
        before
            .split_whitespace()
            .filter_map(|pid| pid.parse().ok())
            .collect(),
    );
    for signal in [SIGHUP, SIGINT, SIGQUIT, SIGTERM] {
        let mut old = SigAction {
            handler: 0,
            mask: [0; 16],
            flags: 0,
            restorer: 0,
        };
        // SAFETY: both structs live through the calls, and `catch` only stores a number.
        unsafe {
            // One that was ignored, as under nohup, stays so for the command as well.
            if sigaction(signal, ptr::null(), &mut old) == 0 && old.handler != SIG_IGN {
                sigaction(signal, &new, ptr::null_mut());
            }
        }
    }
    // SAFETY: prctl only changes this process, and may be called between fork and exec.
    unsafe {
        // Everything the command leaves behind stays below this program, where `end_rest` finds it.
        prctl(PR_SET_CHILD_SUBREAPER, 1);
        command.pre_exec(|| {
            prctl(PR_SET_PDEATHSIG, SIGTERM as c_ulong);
            Ok(())
        });
    }
    command.spawn()
}

/// Waits for the command, and meanwhile takes note of the end of others that were left to this
/// program: a script may wait for one of those to be gone.
pub fn wait(child: &Child) -> ExitStatus {
    loop {
        let mut status = 0;
        // SAFETY: waitpid only writes the status.
        let pid = unsafe { waitpid(-1, &mut status, 0) };
        if pid == child.id() as c_int {
            return ExitStatus::from_raw(status);
        }
        if pid < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
            return ExitStatus::from_raw(1 << 8);
        }
    }
}

pub fn send(child: u32, signal: c_int) {
    // SAFETY: only sends a signal, to a child that is still being waited for.
    unsafe { kill(child as c_int, signal) };
}

pub fn exit_code(status: ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
}

/// The command in front of the real one that gives it a memory group of its own, outside the one the
/// agents share: what they use must not end it, nor the other way round. Empty where systemd can't be
/// asked, as in a sandbox.
pub fn own_memory(id: &str, bytes: u64) -> Vec<OsString> {
    let limit = format!("MemoryMax={bytes}");
    let unit = format!("--unit={}", group_name(id));
    let slice = format!("--slice={SLICE}");
    let prefix = [
        "systemd-run",
        "--user",
        "--scope",
        "--quiet",
        &slice,
        &unit,
        "--expand-environment=no",
        "-p",
        &limit,
        "-p",
        "MemorySwapMax=0",
        "--",
    ];
    let works = Command::new(prefix[0])
        .args(prefix.iter().skip(1).filter(|part| **part != unit))
        .arg("true")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if !works {
        crate::say("running without a memory limit, because systemd can't be reached here.");
        return Vec::new();
    }
    prefix.iter().map(OsString::from).collect()
}

struct Process {
    parent: i32,
    state: char,
    ticks: u64,
    pages: u64,
}

fn processes() -> HashMap<i32, Process> {
    let mut all = HashMap::new();
    for entry in fs::read_dir("/proc").into_iter().flatten().flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse().ok())
        else {
            continue;
        };
        let Ok(stat) = fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        // The name in brackets may hold anything, also spaces and brackets.
        let Some((_, rest)) = stat.rsplit_once(')') else {
            continue;
        };
        let fields: Vec<&str> = rest.split_whitespace().collect();
        let number = |at: usize| {
            fields
                .get(at)
                .and_then(|field| field.parse().ok())
                .unwrap_or(0)
        };
        all.insert(
            pid,
            Process {
                parent: number(1) as i32,
                state: fields
                    .first()
                    .and_then(|field| field.chars().next())
                    .unwrap_or('?'),
                ticks: (11..=14).map(number).sum(),
                pages: number(21),
            },
        );
    }
    all
}

fn below(root: i32, all: &HashMap<i32, Process>) -> Vec<i32> {
    let mut children: HashMap<i32, Vec<i32>> = HashMap::new();
    for (pid, process) in all {
        children.entry(process.parent).or_default().push(*pid);
    }
    let mut found = Vec::new();
    let mut left = vec![root];
    while let Some(pid) = left.pop() {
        for child in children.get(&pid).into_iter().flatten() {
            if NOT_OURS.get().is_some_and(|others| others.contains(child)) {
                continue;
            }
            found.push(*child);
            left.push(*child);
        }
    }
    found
}

/// What everything started by `root` uses now, in bytes.
pub fn memory_below(root: u32) -> u64 {
    let all = processes();
    let pages: u64 = below(root as i32, &all)
        .iter()
        .map(|pid| all[pid].pages)
        .sum();
    pages * 4096
}

/// Processor ticks used so far by everything this program started, and whether any of it is working
/// or waiting for the disk right now.
pub fn work_so_far() -> (u64, bool) {
    let all = processes();
    let mine = below(std::process::id() as i32, &all);
    (
        mine.iter().map(|pid| all[pid].ticks).sum(),
        mine.iter().any(|pid| matches!(all[pid].state, 'R' | 'D')),
    )
}

/// Ends everything still below this program: asks first, and forces what is left after a while.
pub fn end_rest() {
    let start = Instant::now();
    let mut asked = false;
    loop {
        let all = processes();
        let mut left = below(std::process::id() as i32, &all);
        left.retain(|pid| all[pid].state != 'Z');
        if left.is_empty() || start.elapsed() > GIVE_UP {
            return;
        }
        let is_late = start.elapsed() > ASK_FIRST;
        for pid in left {
            if !asked || is_late {
                // SAFETY: only signals processes below this one, just listed.
                unsafe { kill(pid, if is_late { SIGKILL } else { SIGTERM }) };
            }
        }
        asked = true;
        thread::sleep(Duration::from_millis(100));
    }
}

/// Whether the memory group this program made had to end something. systemd keeps a failed group,
/// and what failed, until it is told to forget it.
pub fn ran_out_of_memory(id: &str) -> bool {
    let unit = group_name(id);
    let ask = |args: &[&str]| {
        let output = Command::new("systemctl")
            .arg("--user")
            .args(args)
            .arg(&unit)
            .output();
        output.map_or_else(
            |_| String::new(),
            |output| String::from_utf8_lossy(&output.stdout).into_owned(),
        )
    };
    for _ in 0..10 {
        let state = ask(&["show", "-p", "Result", "-p", "ActiveState"]);
        if state.contains("Result=oom-kill") {
            ask(&["reset-failed"]);
            return true;
        }
        if state.contains("ActiveState=inactive") {
            return false;
        }
        // The command has ended, but systemd may not have looked yet.
        thread::sleep(Duration::from_millis(50));
    }
    ask(&["reset-failed"]);
    false
}

fn group_name(id: &str) -> String {
    format!("turn-{id}.scope")
}

fn group_folder(id: &str) -> String {
    // SAFETY: getuid can't fail.
    let user = unsafe { getuid() };
    format!(
        "/sys/fs/cgroup/user.slice/user-{user}.slice/user@{user}.service/{SLICE}/{}",
        group_name(id)
    )
}

/// Ends what is left of a command whose `turn` was killed.
pub fn end_group(id: &str) {
    let _ = fs::write(group_folder(id) + "/cgroup.kill", "1");
}

/// What a memory group holds that can't be dropped, in bytes.
pub fn group_memory(id: &str) -> Option<u64> {
    let stat = fs::read_to_string(group_folder(id) + "/memory.stat").ok()?;
    stat.lines()
        .find_map(|line| line.strip_prefix("anon "))?
        .parse()
        .ok()
}

/// `MemTotal` or `MemAvailable`, in bytes.
pub fn computer_memory(name: &str) -> Option<u64> {
    let text = fs::read_to_string("/proc/meminfo").ok()?;
    let line = text.lines().find_map(|line| line.strip_prefix(name))?;
    let kilobytes: u64 = line
        .trim_start_matches(':')
        .split_whitespace()
        .next()?
        .parse()
        .ok()?;
    Some(kilobytes << 10)
}
