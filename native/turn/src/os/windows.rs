//! What Windows offers: a job per command. Only its `turn` holds the job, so Windows ends everything
//! in it when that `turn` ends, however this happens. Linux needs a guard for the same.

mod launch;

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{OsStr, OsString};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::mem::{MaybeUninit, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, exit};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering::SeqCst};
use std::time::{Duration, Instant};
use std::{env, io, iter, panic, ptr, thread};
use windows_sys::Wdk::Storage::FileSystem::{
    FILE_PIPE_CLOSING_STATE, FILE_PIPE_LOCAL_INFORMATION, FilePipeLocalInformation,
    NtQueryInformationFile,
};
use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation};
use windows_sys::Win32::Foundation::{
    ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND, ERROR_INSUFFICIENT_BUFFER, ERROR_LOCK_VIOLATION,
    ERROR_SHARING_VIOLATION, FILETIME, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle, SYNCHRONIZE,
};
use windows_sys::Win32::Storage::Packaging::Appx::GetPackageFullName;
use windows_sys::Win32::System::Console::{
    CTRL_BREAK_EVENT, CTRL_C_EVENT, GetConsoleProcessList, GetStdHandle, STD_ERROR_HANDLE,
    SetConsoleCtrlHandler,
};
use windows_sys::Win32::System::IO::{CreateIoCompletionPort, GetQueuedCompletionStatus};
use windows_sys::Win32::System::JobObjects::*;
use windows_sys::Win32::System::ProcessStatus::{
    K32EnumProcesses, K32GetPerformanceInfo, PERFORMANCE_INFORMATION,
};
use windows_sys::Win32::System::SystemServices::{
    JOB_OBJECT_MSG_JOB_MEMORY_LIMIT, JOB_OBJECT_MSG_NEW_PROCESS,
};
use windows_sys::Win32::System::Threading::{
    BELOW_NORMAL_PRIORITY_CLASS, CREATE_NO_WINDOW, CREATE_SUSPENDED, GetCurrentProcess,
    GetProcessTimes, INFINITE, OpenProcess, PROCESS_BASIC_INFORMATION,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
};

pub use launch::find;

/// Only names here: what they ask for is carried out with what Windows has instead.
pub const SIGHUP: i32 = 1;
const SIGINT: i32 = 2;
pub const SIGKILL: i32 = 9;
pub const SIGTERM: i32 = 15;

/// `Global`, because the server may run in another session than the agents.
const GROUP: &str = r"Global\turn-";
/// Of `JOBOBJECTINFOCLASS`, which `windows-sys` calls reserved: what a job holds now, and its peak.
const JOB_MEMORY_USAGE: JOBOBJECTINFOCLASS = 28;
const JOB_OBJECT_QUERY: u32 = 4;
const JOB_OBJECT_TERMINATE: u32 = 8;
/// Less than this in a second is only housekeeping.
const TRAFFIC: u64 = 64 << 10;

pub const NO_GROUP: &str = "Windows can't make a job for it here";
pub const OUT_OF_MEMORY: &str = "Windows refused a program in this command more memory.";

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtResumeProcess(process: HANDLE) -> i32;
}

fn wide(text: &str) -> Vec<u16> {
    OsStr::new(text).encode_wide().chain([0]).collect()
}

fn owned(handle: HANDLE) -> io::Result<OwnedHandle> {
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: every caller passes a handle that it was just given for itself.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn is_code(error: &io::Error, codes: &[u32]) -> bool {
    error
        .raw_os_error()
        .is_some_and(|code| codes.contains(&(code as u32)))
}

// ---- What reaches `turn` itself

/// As they were given. After a bare `--`, PowerShell makes two of `-m:4`, whatever program it calls.
pub fn arguments() -> Vec<OsString> {
    let mut args: Vec<OsString> = env::args_os().skip(1).collect();
    let is_torn = |arg: &OsString| {
        let arg = arg.to_string_lossy();
        arg.len() > 2 && arg.starts_with('-') && arg.ends_with(':')
    };
    let mut at = args
        .iter()
        .position(|arg| arg == "--")
        .unwrap_or(args.len());
    if args[at..].iter().any(is_torn) && ["powershell", "pwsh"].contains(&&*caller()) {
        while at + 1 < args.len() {
            if is_torn(&args[at]) {
                let rest = args.remove(at + 1);
                args[at].push(rest);
            }
            at += 1;
        }
    }
    args
}

static SENT: AtomicU32 = AtomicU32::new(0);
static TYPED: AtomicU32 = AtomicU32::new(0);

unsafe extern "system" fn catch(event: u32) -> i32 {
    if matches!(event, CTRL_C_EVENT | CTRL_BREAK_EVENT) {
        TYPED.fetch_or(1 << SIGINT, SeqCst);
    } else {
        // The window was closed, or the person logs off. Windows ends this program when this
        // function returns, and 5 s after it was called at the latest.
        SENT.fetch_or(1 << SIGHUP, SeqCst);
        thread::sleep(Duration::from_secs(10));
    }
    1
}

/// From here on Ctrl+C is the command's, which Windows tells of it as well.
pub fn catch_signals() {
    // SAFETY: the handler only touches atomics, on a thread of its own.
    unsafe { SetConsoleCtrlHandler(Some(catch), 1) };
}

/// What was sent since the last call, and what was typed.
pub fn caught() -> (Vec<i32>, Vec<i32>) {
    let list = |bits: u32| (1..32).filter(|signal| bits & (1 << signal) != 0).collect();
    (list(SENT.swap(0, SeqCst)), list(TYPED.swap(0, SeqCst)))
}

/// For the commands that only print: ends quietly when nobody reads on.
pub fn end_with_reader() {
    panic::set_hook(Box::new(|reason| {
        let reason = reason.to_string();
        if reason.contains("failed printing to") {
            exit(0);
        }
        eprintln!("{reason}");
    }));
}

pub fn notice_children() {}

/// Ends a program that is in no job with a name. The system itself tells it of a closed window.
pub fn send(pid: u32, signal: i32) {
    if signal == SIGHUP {
        return;
    }
    // SAFETY: the handle is this function's own.
    if let Ok(process) = owned(unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) }) {
        // SAFETY: a valid handle.
        unsafe { TerminateProcess(process.as_raw_handle(), (128 + signal) as u32) };
    }
}

/// The number of the program that started this one. Another program may have it by now.
fn parent_of(process: HANDLE) -> u32 {
    // SAFETY: all zero is a valid value of it, and it lives through the call.
    unsafe {
        let mut about: PROCESS_BASIC_INFORMATION = zeroed();
        let size = size_of_val(&about) as u32;
        let about_at = (&raw mut about).cast();
        NtQueryInformationProcess(
            process,
            ProcessBasicInformation,
            about_at,
            size,
            ptr::null_mut(),
        );
        about.InheritedFromUniqueProcessId as u32
    }
}

/// The program that started this one, if it still runs.
pub fn parent() -> Option<OwnedHandle> {
    // SAFETY: needs no closing.
    let pid = parent_of(unsafe { GetCurrentProcess() });
    let rights = PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE;
    // SAFETY: the handle is this function's own.
    let parent = owned(unsafe { OpenProcess(rights, 0, pid) }).ok()?;
    // SAFETY: needs no closing.
    let own = born(unsafe { GetCurrentProcess() });
    (born(parent.as_raw_handle()) <= own).then_some(parent)
}

/// The name of that program in small letters, which mostly is a shell.
fn caller() -> String {
    let name = parent().and_then(|parent| name_of(parent.as_raw_handle()));
    name.unwrap_or_default().to_ascii_lowercase()
}

fn born(process: HANDLE) -> u64 {
    // SAFETY: all zero is a valid time, and all four live through the call.
    unsafe {
        let mut times: [FILETIME; 4] = zeroed();
        let [created, exited, kernel, user] = &mut times;
        GetProcessTimes(process, created, exited, kernel, user);
        u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime)
    }
}

fn has_ended_within(process: HANDLE, time: Duration) -> bool {
    let time = time.as_millis().try_into().unwrap_or(INFINITE);
    // SAFETY: the callers hold the handle.
    unsafe { WaitForSingleObject(process, time) == WAIT_OBJECT_0 }
}

/// Whether the program that started this one is gone, and nobody reads what this one says. What goes
/// to a file always has a reader.
pub fn is_abandoned(parent: &Option<OwnedHandle>) -> bool {
    let is_gone = parent
        .as_ref()
        .is_some_and(|parent| has_ended_within(parent.as_raw_handle(), Duration::ZERO));
    is_gone && {
        // SAFETY: all zero is a valid value of both, and they live through the call.
        unsafe {
            let (mut status, mut pipe): (_, FILE_PIPE_LOCAL_INFORMATION) = (zeroed(), zeroed());
            let size = size_of_val(&pipe) as u32;
            NtQueryInformationFile(
                GetStdHandle(STD_ERROR_HANDLE),
                &mut status,
                (&raw mut pipe).cast(),
                size,
                FilePipeLocalInformation,
            );
            pipe.NamedPipeState == FILE_PIPE_CLOSING_STATE
        }
    }
}

// ---- Jobs

pub struct Job {
    job: OwnedHandle,
    /// Where Windows says what happens in it.
    port: OwnedHandle,
    name: Option<String>,
    memory: Option<u64>,
}

/// The job for a command that is about to start, if one could be made.
pub type Front = Option<Job>;

impl Job {
    fn new(name: Option<String>, memory: Option<u64>) -> io::Result<Self> {
        let text = name.as_deref().map(wide);
        let text = text.as_ref().map_or(ptr::null(), |text| text.as_ptr());
        // SAFETY: the name lives through the call. Without attributes nobody inherits the handle.
        let job = owned(unsafe { CreateJobObjectW(ptr::null(), text) })?;
        // SAFETY: makes a new port.
        let port =
            owned(unsafe { CreateIoCompletionPort(INVALID_HANDLE_VALUE, ptr::null_mut(), 0, 1) })?;
        let job = Self {
            job,
            port,
            name,
            memory,
        };
        job.limit(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, memory)?;
        let link = JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
            CompletionKey: ptr::null_mut(),
            CompletionPort: job.port.as_raw_handle(),
        };
        job.set(JobObjectAssociateCompletionPortInformation, &link)?;
        Ok(job)
    }

    /// Nothing may leave the job, as no flag here allows a breakaway.
    fn limit(&self, flags: JOB_OBJECT_LIMIT, memory: Option<u64>) -> io::Result<()> {
        // SAFETY: all zero is a valid value of it.
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        limits.BasicLimitInformation.LimitFlags = flags | JOB_OBJECT_LIMIT_PRIORITY_CLASS;
        limits.BasicLimitInformation.PriorityClass = BELOW_NORMAL_PRIORITY_CLASS;
        if let Some(bytes) = memory {
            limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            limits.JobMemoryLimit = bytes as usize;
        }
        self.set(JobObjectExtendedLimitInformation, &limits)
    }

    fn set<T>(&self, class: JOBOBJECTINFOCLASS, value: &T) -> io::Result<()> {
        // SAFETY: every caller passes the type that belongs to the class.
        let is_set = unsafe {
            SetInformationJobObject(
                self.job.as_raw_handle(),
                class,
                ptr::from_ref(value).cast(),
                size_of::<T>() as u32,
            )
        };
        if is_set == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn handle(&self) -> HANDLE {
        self.job.as_raw_handle()
    }

    /// Whether that one is in it from now on.
    fn takes(&self, process: &Process) -> bool {
        // SAFETY: both handles are held here.
        unsafe { AssignProcessToJobObject(self.handle(), process.handle.as_raw_handle()) != 0 }
    }

    fn has(&self, process: &Process) -> bool {
        let mut is_in = 0;
        // SAFETY: both handles are held here, and the answer lives through the call.
        unsafe { IsProcessInJob(process.handle.as_raw_handle(), self.handle(), &mut is_in) };
        is_in != 0
    }

    /// What happened since the last call, each with the number of a program.
    fn messages(&self) -> Vec<(u32, u32)> {
        let mut messages = Vec::new();
        loop {
            let (mut message, mut key, mut pid) = (0, 0, ptr::null_mut());
            // SAFETY: all three live through the call, which doesn't wait.
            let is_more = unsafe {
                GetQueuedCompletionStatus(
                    self.port.as_raw_handle(),
                    &mut message,
                    &mut key,
                    &mut pid,
                    0,
                )
            };
            if is_more == 0 {
                return messages;
            }
            messages.push((message, pid.addr() as u32));
        }
    }
}

/// The name is for the others: whoever finds the command in line can look at its job, and end it.
pub fn new_group(id: &str, memory: Option<u64>) -> Option<(String, Front)> {
    let name = format!("{GROUP}{id}");
    let job = Job::new(Some(name.clone()), memory).ok()?;
    Some((name, Some(job)))
}

/// A command that runs.
pub struct Running {
    child: Child,
    /// Its own, and one for each program that somebody else had in a job already. None when the job
    /// around `turn` allows none in it.
    jobs: Vec<Job>,
    is_cygwin: bool,
    was_refused_memory: bool,
    /// Programs from the Microsoft Store in the job, and what they started. Held, so that no other
    /// program gets the number of one while it counts.
    from_store: BTreeMap<u32, Process>,
    seen: BTreeSet<u32>,
}

/// Starts a command in its job, or in one without limits when it has none. None when it can't be in
/// the job made for it; nothing of it has run then.
pub fn start(command: &mut Command, front: Front) -> io::Result<Option<Running>> {
    // Without a console of its own, a program would open a window.
    // SAFETY: one valid entry.
    let has_console = unsafe { GetConsoleProcessList(&mut 0, 1) } > 0;
    let window = if has_console { 0 } else { CREATE_NO_WINDOW };
    command.creation_flags(CREATE_SUSPENDED | window);
    let must_be_in = front.is_some();
    let job = front.or_else(|| Job::new(None, None).ok());
    let mut child = command.spawn()?;
    let process = child.as_raw_handle();
    // SAFETY: both handles are held here.
    let job = job
        .filter(|job| unsafe { AssignProcessToJobObject(job.job.as_raw_handle(), process) != 0 });
    let is_refused = must_be_in && job.is_none();
    // SAFETY: as above. In its job by now, so that nothing it starts is outside.
    if is_refused || unsafe { NtResumeProcess(process) } < 0 {
        child.kill()?;
        child.wait()?;
        return match is_refused {
            true => Ok(None),
            false => Err(io::Error::other("Windows didn't let it run")),
        };
    }
    Ok(Some(Running {
        child,
        jobs: job.into_iter().collect(),
        is_cygwin: launch::is_cygwin(Path::new(command.get_program())),
        was_refused_memory: false,
        from_store: BTreeMap::new(),
        seen: BTreeSet::new(),
    }))
}

impl Running {
    pub fn id(&self) -> u32 {
        self.child.id()
    }

    /// The command's own result, if it ends within `time`.
    pub fn result(&mut self, time: Duration) -> io::Result<Option<i32>> {
        let has_ended = has_ended_within(self.child.as_raw_handle(), time);
        self.take_in();
        if !has_ended {
            return Ok(None);
        }
        let code = self.child.wait()?.code().unwrap_or(1);
        // A program of Git's shells that a signal ended has the signal's number in the second byte.
        // Those shells only read the first one here, and would take it for success.
        let signal = code >> 8 & 0x7f;
        let is_signal = self.is_cygwin && code == signal << 8 && signal > 0;
        Ok(Some(if is_signal { 128 + signal } else { code }))
    }

    /// Peak memory in bytes, processor time in milliseconds, and whether memory was refused.
    pub fn totals(&self) -> Option<(u64, u64, bool)> {
        let (peak, processor, _) = totals(self.jobs.iter().map(Job::handle))?;
        Some((peak, processor, self.was_refused_memory))
    }

    /// Windows starts outside the job what a program from the Microsoft Store starts, such as its
    /// Python, but lets it in afterwards.
    fn take_in(&mut self) {
        for job in &self.jobs {
            for (message, pid) in job.messages() {
                self.was_refused_memory |= message == JOB_OBJECT_MSG_JOB_MEMORY_LIMIT;
                // It may have ended since, and its number be another program's.
                if message == JOB_OBJECT_MSG_NEW_PROCESS
                    && let Some(process) = Process::open(pid)
                    && job.has(&process)
                    && process.is_from_store()
                {
                    self.from_store.insert(pid, process);
                }
            }
        }
        if self.from_store.is_empty() {
            return;
        }
        // These start nothing more, so all that is left of them is in the list made next.
        let ended = self.from_store.values().filter(|one| one.has_ended());
        let ended: Vec<_> = ended.map(|one| one.pid).collect();
        let all: BTreeSet<_> = all_pids().into_iter().collect();
        let mut new: Vec<_> = all
            .difference(&self.seen)
            .filter_map(|pid| Process::open(*pid))
            .collect();
        self.seen = all;
        // One may have started the next before it was found itself.
        while let Some(at) = new.iter().position(|one| {
            let parent = self.from_store.get(&one.parent);
            parent.is_some_and(|parent| parent.born <= one.born)
        }) {
            let one = new.swap_remove(at);
            self.hold(&one);
            self.from_store.insert(one.pid, one);
        }
        for pid in ended {
            self.from_store.remove(&pid);
        }
    }

    /// The server looks for such programs too, for their agent, and may have been first. Windows
    /// then only lets them into a job that is new and empty.
    fn hold(&mut self, process: &Process) {
        let Some(own) = self.jobs.first() else { return };
        let mut jobs = self.jobs.iter();
        if jobs.any(|job| job.has(process) || job.takes(process)) || process.has_ended() {
            return;
        }
        let name = own.name.as_ref().map(|name| beside(name, self.jobs.len()));
        if let Ok(job) = Job::new(name, own.memory)
            && job.takes(process)
        {
            self.jobs.push(job);
        }
    }

    /// Ends what the command left running, and names it. Most are just about to end by themselves,
    /// and Windows has no way to ask the others.
    pub fn end_leftovers(self, patience: Duration) -> Vec<String> {
        let jobs: Vec<_> = self.jobs.iter().map(Job::handle).collect();
        let start = Instant::now();
        while !jobs.iter().all(|job| is_empty(*job)) && start.elapsed() < patience {
            thread::sleep(Duration::from_millis(5));
        }
        let left = jobs.iter().flat_map(|job| pids(*job));
        let names = left.filter_map(name_of_pid);
        // Windows starts that one beside a program without a console.
        let names: Vec<_> = names.filter(|name| name != "conhost").collect();
        for job in jobs {
            end(job, SIGKILL);
        }
        names
    }
}

struct Process {
    pid: u32,
    parent: u32,
    born: u64,
    handle: OwnedHandle,
}

impl Process {
    /// None for one that is gone, or is the system's or another person's.
    fn open(pid: u32) -> Option<Self> {
        let rights =
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA | PROCESS_TERMINATE | SYNCHRONIZE;
        // SAFETY: the handle is the result's own.
        let handle = owned(unsafe { OpenProcess(rights, 0, pid) }).ok()?;
        Some(Self {
            pid,
            parent: parent_of(handle.as_raw_handle()),
            born: born(handle.as_raw_handle()),
            handle,
        })
    }

    fn has_ended(&self) -> bool {
        has_ended_within(self.handle.as_raw_handle(), Duration::ZERO)
    }

    fn is_from_store(&self) -> bool {
        // SAFETY: asked with no room for it, it only says whether there is a name.
        let answer =
            unsafe { GetPackageFullName(self.handle.as_raw_handle(), &mut 0, ptr::null_mut()) };
        answer == ERROR_INSUFFICIENT_BUFFER
    }
}

fn all_pids() -> Vec<u32> {
    let mut pids = vec![0; 4096];
    loop {
        let (size, mut filled) = (size_of_val(&*pids) as u32, 0);
        // SAFETY: the list has that size.
        unsafe { K32EnumProcesses(pids.as_mut_ptr(), size, &mut filled) };
        if filled < size {
            pids.truncate(filled as usize / size_of::<u32>());
            return pids;
        }
        pids.resize(pids.len() * 2, 0);
    }
}

/// Has the command take the place of this program, as `exec` does on Linux. What it leaves running
/// belongs to the command around it. Only returns when it can't be run.
pub fn replace_by(words: &[OsString]) -> io::Error {
    let started = find(words).and_then(|mut command| {
        catch_signals();
        start(&mut command, None)
    });
    let mut running = match started {
        Ok(Some(running)) => running,
        Ok(None) => return io::Error::other(NO_GROUP),
        Err(error) => return error,
    };
    match running.result(Duration::MAX) {
        Ok(code) => {
            for job in &running.jobs {
                let _ = job.limit(0, None);
            }
            exit(code.unwrap_or(1))
        }
        Err(error) => error,
    }
}

/// Whether `name` is that of a job this program makes for one command. Everything that ends a whole
/// job asks this first: any other is somebody else's, such as the agent's that called `turn`.
fn is_own_kind(name: &str) -> bool {
    let id = name.strip_prefix(GROUP);
    id.and_then(|id| id.split_once('-'))
        .is_some_and(|(time, pid)| {
            let is_number =
                |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
            time.len() == 20 && is_number(time) && is_number(pid)
        })
}

/// The name of another job of the same command.
fn beside(name: &str, at: usize) -> String {
    format!("{name}.{at}")
}

/// All jobs of a command, its own first. Only for as long as it takes to ask or end them: an open
/// job doesn't end with its `turn`.
fn open(name: &str, rights: u32) -> io::Result<Vec<OwnedHandle>> {
    if !is_own_kind(name) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let open = |name: &str| {
        // SAFETY: the name lives through the call.
        owned(unsafe { OpenJobObjectW(rights, 0, wide(name).as_ptr()) })
    };
    let own = open(name)?;
    let others = (1..).map_while(|at| open(&beside(name, at)).ok());
    Ok(iter::once(own).chain(others).collect())
}

fn handles(jobs: &[OwnedHandle]) -> impl Iterator<Item = HANDLE> {
    jobs.iter().map(OwnedHandle::as_raw_handle)
}

/// `T` is the type that belongs to the class.
unsafe fn query<T>(job: HANDLE, class: JOBOBJECTINFOCLASS) -> Option<T> {
    let mut value = MaybeUninit::<T>::zeroed();
    let (at, size) = (value.as_mut_ptr().cast(), size_of::<T>() as u32);
    // SAFETY: `value` has that size, and is filled when the call succeeds.
    unsafe {
        (QueryInformationJobObject(job, class, at, size, ptr::null_mut()) != 0)
            .then(|| value.assume_init())
    }
}

fn accounts(job: HANDLE) -> Option<JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION> {
    // SAFETY: the type belongs to the class.
    unsafe { query(job, JobObjectBasicAndIoAccountingInformation) }
}

fn is_empty(job: HANDLE) -> bool {
    accounts(job).is_none_or(|accounts| accounts.BasicInfo.ActiveProcesses == 0)
}

/// Of several jobs the peaks together, as if they had been at the same time.
fn totals(jobs: impl Iterator<Item = HANDLE>) -> Option<(u64, u64, u64)> {
    let all = jobs.map(|job| {
        let basic = accounts(job)?.BasicInfo;
        // SAFETY: the type belongs to the class.
        let limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION =
            unsafe { query(job, JobObjectExtendedLimitInformation) }?;
        let time = (basic.TotalUserTime + basic.TotalKernelTime) as u64 / 10_000;
        Some((limits.PeakJobMemoryUsed as u64, time, 0))
    });
    all.reduce(|sum, one| {
        let (sum, one) = (sum?, one?);
        Some((sum.0 + one.0, sum.1 + one.1, 0))
    })?
}

fn pids(job: HANDLE) -> Vec<u32> {
    let mut list = vec![0usize; 1024];
    loop {
        let size = size_of_val(&*list) as u32;
        // SAFETY: the list has that size: two 32-bit counts, then the numbers.
        unsafe {
            QueryInformationJobObject(
                job,
                JobObjectBasicProcessIdList,
                list.as_mut_ptr().cast(),
                size,
                ptr::null_mut(),
            )
        };
        let (all, listed) = (list[0] & 0xffff_ffff, list[0] >> 32);
        if all < list.len() {
            return list[1..=listed].iter().map(|pid| *pid as u32).collect();
        }
        list.resize(all * 2, 0);
    }
}

/// Ends everything in a job, with the exit code that stands for it on Linux. False when something
/// can't be ended.
fn end(job: HANDLE, signal: i32) -> bool {
    let start = Instant::now();
    while !is_empty(job) {
        // SAFETY: the callers hold the handle.
        unsafe { TerminateJobObject(job, (128 + signal) as u32) };
        if start.elapsed() >= Duration::from_secs(3) {
            return false;
        }
        thread::sleep(Duration::from_millis(5));
    }
    true
}

/// Peak memory in bytes and processor time in milliseconds. Only the command's own `turn` knows
/// whether memory was refused.
pub fn group_totals(name: &str) -> Option<(u64, u64, u64)> {
    totals(handles(&open(name, JOB_OBJECT_QUERY).ok()?))
}

/// What a job has reserved, in bytes. That is what its limit counts.
pub fn group_memory(name: &str) -> Option<u64> {
    handles(&open(name, JOB_OBJECT_QUERY).ok()?)
        // SAFETY: two 64-bit numbers belong to the class, what it holds now and its peak.
        .map(|job| unsafe { query::<[u64; 2]>(job, JOB_MEMORY_USAGE) }.map(|[now, _]| now))
        .sum()
}

/// Processor time used so far, in milliseconds, and whether the command moved data since the last
/// call: it waits for a disk or another computer then. Only asked for a program's own command.
pub fn group_work(name: &str) -> Option<(u64, bool)> {
    static MOVED: AtomicU64 = AtomicU64::new(0);
    let jobs = open(name, JOB_OBJECT_QUERY).ok()?;
    let moved = handles(&jobs).filter_map(accounts).map(|accounts| {
        let traffic = accounts.IoInfo;
        traffic.ReadTransferCount + traffic.WriteTransferCount + traffic.OtherTransferCount
    });
    let moved = moved.sum::<u64>();
    let before = MOVED.swap(moved, SeqCst);
    let (_, time, _) = totals(handles(&jobs))?;
    Some((time, moved.saturating_sub(before) > TRAFFIC))
}

/// Windows can't ask a program to end: whatever the signal, everything ends at once.
pub fn signal_group(name: &str, signal: i32) {
    for job in open(name, JOB_OBJECT_TERMINATE).iter().flatten() {
        // SAFETY: a valid handle.
        unsafe { TerminateJobObject(job.as_raw_handle(), (128 + signal) as u32) };
    }
}

/// Ends what is left in a job. False when something can't be ended.
// `all` would stop at the first of them that can't.
#[allow(clippy::unnecessary_fold)]
pub fn end_group(name: &str) -> bool {
    match open(name, JOB_OBJECT_TERMINATE | JOB_OBJECT_QUERY) {
        Ok(jobs) => handles(&jobs).fold(true, |ended, job| end(job, SIGKILL) && ended),
        // Mostly Windows has ended it already.
        Err(error) => !is_own_kind(name) || is_code(&error, &[ERROR_FILE_NOT_FOUND]),
    }
}

pub fn forget_group(_: &str) {}

fn name_of_pid(pid: u32) -> Option<String> {
    let rights = PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE;
    // SAFETY: the handle is this function's own.
    let process = owned(unsafe { OpenProcess(rights, 0, pid) }).ok()?;
    name_of(process.as_raw_handle())
}

fn name_of(process: HANDLE) -> Option<String> {
    let mut text = [0; 1024];
    let mut length = text.len() as u32;
    // SAFETY: a number can outlive its program; this one still runs.
    let is_named = unsafe {
        WaitForSingleObject(process, 0) == WAIT_TIMEOUT
            && QueryFullProcessImageNameW(process, 0, text.as_mut_ptr(), &mut length) != 0
    };
    let path = String::from_utf16_lossy(&text[..length as usize]);
    let name = Path::new(&path).file_stem()?.to_string_lossy();
    is_named.then(|| name.into_owned())
}

/// Whether a process with this number is a `turn`.
pub fn is_turn(pid: u32) -> bool {
    name_of_pid(pid).is_some_and(|name| name.eq_ignore_ascii_case("turn"))
}

/// Windows has no Ctrl-Z.
pub fn is_paused(_: u32) -> bool {
    false
}

/// `MemTotal` or `MemAvailable`, in bytes. Windows also refuses memory that it couldn't back with its
/// page file, so the smaller of the two is what is free.
pub fn computer_memory(name: &str) -> Option<u64> {
    // SAFETY: all zero is a valid value of it, and it lives through the call.
    let all = unsafe {
        let mut all: PERFORMANCE_INFORMATION = zeroed();
        all.cb = size_of_val(&all) as u32;
        let size = all.cb;
        (K32GetPerformanceInfo(&mut all, size) != 0).then_some(all)
    }?;
    let pages = match name {
        "MemTotal" => all.PhysicalTotal,
        _ => all
            .PhysicalAvailable
            .min(all.CommitLimit.saturating_sub(all.CommitTotal)),
    };
    Some((pages * all.PageSize) as u64)
}

// ---- Files

/// Not `HOME`, which shells change.
pub fn home() -> io::Result<PathBuf> {
    env::var_os("USERPROFILE")
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| io::Error::other("USERPROFILE is not set"))
}

/// A profile's files are only for its owner already.
pub fn private() -> OpenOptions {
    OpenOptions::new()
}

pub fn make_private_folder(path: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).create(path)
}

/// What tells a file from any other, also from a later one with its name.
pub fn file_id(file: &File) -> io::Result<(u64, u64)> {
    // SAFETY: all zero is a valid value of it, and it lives through the call.
    let about = unsafe {
        let mut about: BY_HANDLE_FILE_INFORMATION = zeroed();
        if GetFileInformationByHandle(file.as_raw_handle(), &mut about) == 0 {
            return Err(io::Error::last_os_error());
        }
        about
    };
    let index = u64::from(about.nFileIndexHigh) << 32 | u64::from(about.nFileIndexLow);
    Ok((index, about.dwVolumeSerialNumber.into()))
}

pub fn file_id_at(path: &Path) -> io::Result<(u64, u64)> {
    file_id(&File::open(path)?)
}

/// A virus scanner, or a reader that doesn't share, can hold a file for a moment.
fn patiently<T>(act: impl Fn() -> io::Result<T>) -> io::Result<T> {
    const HELD: [u32; 3] = [
        ERROR_SHARING_VIOLATION,
        ERROR_LOCK_VIOLATION,
        ERROR_ACCESS_DENIED,
    ];
    let start = Instant::now();
    loop {
        match act() {
            Err(error)
                if is_code(&error, &HELD) && start.elapsed() < Duration::from_millis(200) =>
            {
                thread::sleep(Duration::from_millis(5));
            }
            result => return result,
        }
    }
}

pub fn read_file(path: &Path) -> io::Result<Vec<u8>> {
    patiently(|| fs::read(path))
}

pub fn rename(from: &Path, to: &Path) -> io::Result<()> {
    patiently(|| fs::rename(from, to))
}

pub fn remove(path: &Path) -> io::Result<()> {
    patiently(|| fs::remove_file(path))
}

/// As the disk spells it, whatever the shell or Git made of it.
pub fn spelled(path: &Path) -> String {
    let path = fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    let text = path.to_string_lossy().replace('/', r"\");
    if let Some(share) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{share}");
    }
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
}

pub fn is_same_folder(one: &str, other: &str) -> bool {
    one == other || one.to_lowercase() == other.to_lowercase()
}

/// What is `.\bin\tool.cmd` to one shell is `./bin/tool` to another.
pub fn plain_name(name: String) -> String {
    let name = name.replace('\\', "/");
    let at = name.len().saturating_sub(4);
    match name.get(at..) {
        Some(end) if at > 0 && launch::is_ending(end) => name[..at].to_owned(),
        _ => name,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;
    use windows_sys::Win32::System::IO::PostQueuedCompletionStatus;

    #[test]
    fn only_a_job_made_for_one_command_may_be_ended() {
        assert!(is_own_kind(r"Global\turn-01798038094846113169-1755026"));
        for other in [
            r"Global\turn-01798038094846113169-1755026\inner",
            r"Local\turn-01798038094846113169-1755026",
            r"Global\turn-01798038094846113169-",
            r"Global\turn-",
            r"Global\turn-bench",
            r"Global\t3code-claude-a65dba0b",
            "turn-01798038094846113169-1755026",
            "",
        ] {
            assert!(!is_own_kind(other), "{other}");
            assert!(open(other, JOB_OBJECT_QUERY).is_err());
            assert!(end_group(other));
        }
        // None with this name was made, so there is nothing to end.
        assert!(end_group(r"Global\turn-00000000000000000001-1"));
    }

    #[test]
    fn a_command_that_cannot_be_in_its_job_has_not_run() {
        let mark = env::temp_dir().join(format!("turn-refused-{}", std::process::id()));
        let words = ["cmd", "/c", "echo x>%TURN_MARK% & exit 3"].map(OsString::from);
        let command = || {
            let mut command = find(&words).unwrap();
            command.env("TURN_MARK", &mark);
            command
        };
        let name = format!("{GROUP}{:020}-{}", 2, std::process::id());
        let mut job = Job::new(Some(name.clone()), None).unwrap();
        // One that may only be looked at takes no program in.
        job.job = open(&name, JOB_OBJECT_QUERY).unwrap().remove(0);
        assert!(start(&mut command(), Some(job)).unwrap().is_none());
        assert!(!mark.exists());
        let mut running = start(&mut command(), None).unwrap().unwrap();
        assert_eq!(running.result(Duration::MAX).unwrap(), Some(3));
        fs::remove_file(&mark).unwrap();
    }

    /// A command that runs for some seconds, in a job with a name.
    fn some_command(number: u32) -> (String, Running) {
        let id = format!("{number:020}-{}", std::process::id());
        let (name, front) = new_group(&id, None).unwrap();
        let words = ["ping", "-n", "9", "127.0.0.1"].map(OsString::from);
        let running = start(find(&words).unwrap().stdout(Stdio::null()), front);
        (name, running.unwrap().unwrap())
    }

    /// The server looks for what programs from the Store start as well, and may find it first.
    #[test]
    fn what_somebody_else_took_first_still_belongs_to_the_command() {
        let (name, mut running) = some_command(3);
        // Has the part of a program from the Store: what it starts isn't in the job.
        let mut starter = Command::new("cmd");
        starter.args(["/c", "ping -n 99 127.0.0.1"]);
        let mut starter = starter.stdout(Stdio::null()).spawn().unwrap();
        let begun = Instant::now();
        let started = loop {
            let all = all_pids().into_iter().filter_map(Process::open);
            let mut own = all.filter(|one| one.parent == starter.id());
            if let Some(one) = own
                .find(|one| name_of(one.handle.as_raw_handle()).is_some_and(|name| name == "PING"))
            {
                break one;
            }
            assert!(begun.elapsed() < Duration::from_secs(20));
        };
        let others = Job::new(None, None).unwrap();
        assert!(others.takes(&started));
        let before = group_memory(&name).unwrap();
        let first = Process::open(starter.id()).unwrap();
        running.from_store.insert(first.pid, first);
        running.take_in();
        assert!(group_memory(&name).unwrap() > before);
        assert!(!started.has_ended());
        let named = running.end_leftovers(Duration::ZERO);
        assert_eq!(named, ["PING", "PING"]);
        assert!(has_ended_within(
            started.handle.as_raw_handle(),
            Duration::from_secs(5)
        ));
        starter.wait().unwrap();
    }

    #[test]
    fn a_number_counts_only_while_it_belongs_to_a_program_of_the_command() {
        let (_, mut running) = some_command(4);
        let mut ended = Command::new("cmd").args(["/c", "exit"]).spawn().unwrap();
        let one = Process::open(ended.id()).unwrap();
        running.from_store.insert(one.pid, one);
        ended.wait().unwrap();
        running.take_in();
        assert!(running.from_store.is_empty());
        // A program from the Store that is none of the command's.
        let python = PathBuf::from(env::var_os("LOCALAPPDATA").unwrap())
            .join(r"Microsoft\WindowsApps\python.exe");
        let python = Command::new(python)
            .args(["-c", "import sys; sys.stdin.read()"])
            .stdin(Stdio::piped())
            .spawn();
        let Ok(mut python) = python else { return };
        if Process::open(python.id()).is_some_and(|one| one.is_from_store()) {
            let port = running.jobs[0].port.as_raw_handle();
            let pid = ptr::without_provenance(python.id() as usize);
            // SAFETY: the port is open, and takes the number for what it is.
            unsafe { PostQueuedCompletionStatus(port, JOB_OBJECT_MSG_NEW_PROCESS, 0, pid) };
            running.take_in();
            assert!(running.from_store.is_empty());
        }
        drop(python.stdin.take());
        python.wait().unwrap();
    }

    #[test]
    fn a_folder_has_one_spelling() {
        let folder = env::temp_dir().join(format!("Turn Spelled {}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let right = spelled(&folder);
        assert!(!right.contains('/') && !right.starts_with(r"\\?\") && !right.ends_with('\\'));
        let other = right.replace('\\', "/").to_uppercase() + "/";
        assert_eq!(spelled(Path::new(&other)), right);
        assert!(is_same_folder(&right, &right.to_uppercase()));
        fs::remove_dir(&folder).unwrap();
    }
}
