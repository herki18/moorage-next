//! The line. Every command has two files: `ID.lock`, locked for as long as its `turn` lives, and
//! `ID.json`, which says what it is and is only ever replaced as a whole. Whoever wants to start
//! reads them all while holding `gate`, and works out whose turn it is.

use crate::os;
use serde::{Deserialize, Serialize};
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use std::{env, fs, thread};

const VERSION: u32 = 1;
/// How long the place of a caller that was cut off while waiting is kept for it.
const KEEP_PLACE: u64 = 600;
/// Whoever holds the gate needs milliseconds. After this long it is stuck, and gets a new gate.
const STUCK: Duration = Duration::from_secs(5);
/// How often a waiting command looks for its turn. Everyone who waits reads the files of the whole
/// line each time, alone with them, so in a long line on a slow disk it is less often.
const POLL: Duration = Duration::from_secs(1);
const LONGEST_POLL: Duration = Duration::from_secs(10);
/// Seconds after which a command's use says more than its number.
const SETTLED: u64 = 30;
/// Runs of the same program in the same project that show what it usually needs.
const ENOUGH_RUNS: usize = 3;
const SMALL: u64 = 1 << 30;
/// In milliseconds. Memory alone doesn't make a command small: a hundred that need little of it keep
/// the processor from everyone else.
const SMALL_PROCESSOR: u64 = 30_000;
/// Some days of a busy computer. A third goes when it is full.
const HISTORY_BYTES: u64 = 12 << 20;
/// What a command reads of it before it starts, so that a long history makes none slower.
const RECENT_BYTES: u64 = 512 * 1024;

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default, rename_all = "camelCase")]
pub struct Entry {
    version: u32,
    pub id: String,
    pub pid: u32,
    pub kind: String,
    /// The main folder of the project: worktrees and submodules belong to it.
    pub project: String,
    pub folder: String,
    pub thread: Option<String>,
    pub command: String,
    /// The name of what it runs, behind `timeout` and the like.
    program: String,
    /// The same command from the same caller has the same number.
    same: u64,
    /// The line is sorted by this. It outlives an ID when a place was kept.
    place: String,
    asked: u64,
    started: Option<u64>,
    /// Since when it does nothing, once it has lent its place to others.
    pub idle: Option<u64>,
    /// The memory it asked for, in bytes. It may never use more.
    pub asks: Option<u64>,
    /// What it is expected to use: what it asked for, or less when it always used less so far.
    needs: Option<u64>,
    /// So little memory and processor time, the last times, that it doesn't count in the total and
    /// waits for no memory. The owner's limits for its kind and project still hold.
    is_small: bool,
    pub group: Option<String>,
    /// The command this one runs within, whose place it shares.
    inside: Option<String>,
    /// Tells the lock file from one in a copy of this folder.
    lock: u64,
    /// When its caller was found gone while it waited.
    cut_off: Option<u64>,
    /// A `Reason`, for others to show. Kept as it is: a newer `turn` may know more of them.
    why: Option<serde_json::Value>,
    #[serde(skip)]
    is_paused: bool,
}

/// The place in line of this program, for as long as `lock` is held.
pub struct Ticket {
    pub entry: Entry,
    lock_file: Option<File>,
    /// When its files had to be put back.
    put_back: Option<Instant>,
    /// Its last reason, once it has started.
    waited_for: Option<serde_json::Value>,
}

#[derive(Serialize, PartialEq, Clone, Debug)]
#[serde(tag = "code", rename_all = "kebab-case")]
pub enum Reason {
    KindFull {
        used: usize,
        allowed: usize,
        running: Vec<String>,
    },
    TotalFull {
        used: usize,
        allowed: usize,
        running: Vec<String>,
    },
    ProjectFull {
        used: usize,
        allowed: usize,
    },
    Held,
    NeedsMemory {
        needs: u64,
        free: u64,
    },
    /// The limit for all of them together leaves less than it needs.
    MemoryFull {
        needs: u64,
        used: u64,
        allowed: u64,
    },
    BehindOlder {
        free: u64,
    },
}

pub enum Answer {
    /// Nothing can be said yet.
    Again,
    Start,
    Wait(Reason),
    Stopped,
}

/// Written by Moorage Next. Unknown fields are ignored and missing ones have a default.
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Settings {
    total: Option<usize>,
    kinds: BTreeMap<String, usize>,
    /// The most memory all commands may use together, in bytes.
    memory: Option<u64>,
    projects: Vec<Project>,
    /// The main folders of all projects the server knows, by their IDs.
    known: BTreeMap<String, String>,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Project {
    folders: Vec<String>,
    off: bool,
    total: Option<usize>,
    kinds: BTreeMap<String, usize>,
}

#[derive(Default)]
pub struct Used {
    pub out_of_memory: bool,
    pub peak: Option<u64>,
    pub processor: Option<u64>,
}

/// The parts of an ended command that `usual` looks at.
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Run {
    kind: String,
    project: String,
    program: String,
    how: String,
    out_of_memory: bool,
    peak: Option<u64>,
    processor: Option<u64>,
}

/// What a command usually needs.
struct Usual {
    memory: u64,
    processor: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Ended<'a> {
    version: u32,
    id: &'a str,
    kind: &'a str,
    project: &'a str,
    thread: Option<&'a str>,
    program: &'a str,
    ended: u64,
    waited: u64,
    took: u64,
    asks: Option<u64>,
    peak: Option<u64>,
    /// In milliseconds.
    processor: Option<u64>,
    out_of_memory: bool,
    code: i32,
    how: &'a str,
    /// What it waited for last. Absent in lines from before 24 December 2026.
    why: Option<&'a serde_json::Value>,
}

pub struct Line {
    state: PathBuf,
    config: PathBuf,
    pause: Cell<Duration>,
}

impl Ticket {
    /// For a command that can't stand in line.
    pub fn alone(kind: &str, asks: Option<u64>, command: &[OsString]) -> Self {
        Self {
            entry: Entry::new(kind, asks, command),
            lock_file: None,
            put_back: None,
            waited_for: None,
        }
    }
}

impl Entry {
    fn new(kind: &str, asks: Option<u64>, command: &[OsString]) -> Self {
        let (folder, project) = project();
        let thread = env::var("T3CODE_THREAD_ID")
            .ok()
            .filter(|id| !id.is_empty());
        let mut hasher = DefaultHasher::new();
        (kind, command, &folder, &thread, asks).hash(&mut hasher);
        let words: Vec<_> = command.iter().map(|word| shown(word)).collect();
        let id = format!("{:020}-{}", now_nanos(), std::process::id());
        Self {
            version: VERSION,
            pid: std::process::id(),
            kind: kind.to_owned(),
            project,
            folder,
            thread,
            command: words.join(" ").chars().take(300).collect(),
            program: crate::program::name(command),
            same: hasher.finish(),
            place: id.clone(),
            asked: now(),
            asks,
            needs: asks,
            id,
            ..Self::default()
        }
    }

    fn holds_place(&self) -> bool {
        self.started.is_some() && self.inside.is_none() && self.idle.is_none() && !self.is_paused
    }

    fn waits(&self) -> bool {
        self.started.is_none() && self.cut_off.is_none()
    }

    /// One of a `turn` from before an update doesn't say.
    fn program(&self) -> &str {
        match &*self.program {
            "" => self.command.split(' ').next().unwrap_or_default(),
            program => program,
        }
    }

    /// The line that is kept of it.
    fn ended<'a>(
        &'a self,
        code: i32,
        how: &'a str,
        used: &Used,
        why: Option<&'a serde_json::Value>,
    ) -> Ended<'a> {
        let ended = now();
        let started = self.started.unwrap_or(ended);
        Ended {
            version: VERSION,
            id: &self.id,
            kind: &self.kind,
            project: &self.project,
            thread: self.thread.as_deref(),
            program: self.program(),
            ended,
            waited: started.saturating_sub(self.asked),
            took: ended.saturating_sub(started),
            asks: self.asks,
            peak: used.peak,
            processor: used.processor,
            out_of_memory: used.out_of_memory,
            code,
            how,
            why,
        }
    }

    /// Whether that changes what its file should say.
    pub fn set_why(&mut self, why: &Reason) -> bool {
        let why = serde_json::to_value(why).ok();
        let is_new = self.why != why;
        self.why = why;
        is_new
    }

    pub fn name(&self) -> &str {
        Path::new(&self.project)
            .file_name()
            .and_then(OsStr::to_str)
            .unwrap_or(&self.project)
    }
}

impl Project {
    fn has(&self, folder: &str) -> bool {
        self.folders
            .iter()
            .any(|own| os::is_same_folder(own, folder))
    }
}

impl Settings {
    fn project(&self, folder: &str) -> Option<&Project> {
        self.projects.iter().find(|project| project.has(folder))
    }

    /// The main folder of the project an agent works for, when it starts something in a folder that
    /// is no project, as in a copy it made. A person's terminal names none.
    fn of_agent(&self, folder: &str) -> Option<&String> {
        let own = self.known.get(&env::var("T3CODE_PROJECT_ID").ok()?)?;
        let mut known = self.known.values();
        let is_known = known.any(|known| os::is_same_folder(known, folder));
        (!is_known && self.project(folder).is_none()).then_some(own)
    }

    fn total(&self) -> usize {
        self.total.unwrap_or_else(|| {
            // A command keeps about two threads busy. Memory has its own wait.
            let threads = thread::available_parallelism().map_or(4, usize::from);
            (threads / 2).max(1)
        })
    }

    /// Why no other command like this one may start now, if so.
    fn full(&self, taken: &[&Entry], next: &Entry) -> Option<Reason> {
        let running = |found: &[&&Entry]| found.iter().map(|one| one.name().to_owned()).collect();
        let same: Vec<_> = taken.iter().filter(|one| one.kind == next.kind).collect();
        // Small ones neither fill the total nor wait for it, unless it is 0 and holds everyone back.
        let all: Vec<_> = taken.iter().filter(|one| !one.is_small).collect();
        let total = Some(self.total()).filter(|total| *total == 0 || !next.is_small);
        for (found, allowed, is_kind) in [
            (&same, self.kinds.get(&next.kind).copied(), true),
            (&all, total, false),
        ] {
            let Some(allowed) = allowed.filter(|allowed| found.len() >= *allowed) else {
                continue;
            };
            let (used, running) = (found.len(), running(found));
            return Some(match (allowed, is_kind) {
                (0, _) => Reason::Held,
                (_, true) => Reason::KindFull {
                    used,
                    allowed,
                    running,
                },
                (_, false) => Reason::TotalFull {
                    used,
                    allowed,
                    running,
                },
            });
        }
        let own = self.project(&next.project)?;
        let mine = |one: &&&Entry| own.has(&one.project);
        for (found, allowed) in [
            (&same, own.kinds.get(&next.kind).copied()),
            (&all, own.total),
        ] {
            let used = found.iter().filter(|one| mine(one)).count();
            match allowed.filter(|allowed| used >= *allowed) {
                Some(0) => return Some(Reason::Held),
                Some(allowed) => return Some(Reason::ProjectFull { used, allowed }),
                None => {}
            }
        }
        None
    }

    /// Goes through the line in order, and says for each waiting command why it can't start yet.
    fn plan(&self, all: &[Entry]) -> BTreeMap<String, Option<Reason>> {
        let mut plan = BTreeMap::new();
        let mut taken: Vec<&Entry> = all.iter().filter(|one| one.holds_place()).collect();
        let (mut room, used) = memory(all);
        // What the limit for all of them leaves.
        let mut left = self.memory.map(|limit| limit.saturating_sub(used));
        // Free as well, but older ones wait for it.
        let mut kept = 0;
        // Those inside others first: the ones around them hold a place and memory until they are done.
        let (inner, outer): (Vec<_>, Vec<_>) = all
            .iter()
            .filter(|one| one.waits() && !one.is_paused)
            .partition(|one| one.inside.is_some());
        for next in inner.into_iter().chain(outer) {
            let mut wait = if next.inside.is_some() {
                None
            } else {
                self.full(&taken, next)
            };
            if wait.is_none()
                && let Some(needs) = next.needs.filter(|_| !next.is_small)
            {
                // On a smaller computer the whole number might never be free.
                let needs = needs.min(os::computer_memory("MemTotal").unwrap_or(needs) / 2);
                // Nor under a lower limit. The one around an inner command holds its share until
                // both are done, so that one doesn't wait for the limit.
                let limit = self.memory.filter(|_| next.inside.is_none());
                let needs = limit.map_or(needs, |limit| needs.min(limit));
                let free = room + kept;
                if let (Some(allowed), Some(left)) = (limit, left)
                    && needs > left
                {
                    wait = Some(Reason::MemoryFull {
                        needs,
                        used: allowed - left,
                        allowed,
                    });
                }
                if wait.is_none() && needs > room {
                    wait = Some(if needs <= free {
                        Reason::BehindOlder { free }
                    } else {
                        Reason::NeedsMemory { needs, free }
                    });
                    kept += needs.min(room);
                }
                // Also when it waits: smaller ones behind it would keep taking what comes free.
                room = room.saturating_sub(needs);
                left = left.map(|left| left.saturating_sub(needs));
            }
            // An older one that can start goes first; one that can't doesn't hold up the rest.
            if wait.is_none() && next.inside.is_none() {
                taken.push(next);
            }
            plan.insert(next.id.clone(), wait);
        }
        plan
    }
}

/// Free now, less what running commands may still ask for and what the rest of the computer keeps.
/// Then what those commands use, with what they may still ask for. Small ones never wait for the
/// limit on that, so they don't count for it while they stay small: a stream of them would hold a large one back
/// for good.
fn memory(all: &[Entry]) -> (u64, u64) {
    // One that does nothing may never go on, and then nobody would get its share.
    // Nor do those around one that waits.
    let mut around = BTreeSet::new();
    for one in all.iter().filter(|one| one.waits()) {
        let mut outer = one.inside.as_ref();
        while let Some(id) = outer.filter(|id| around.insert(*id)) {
            outer = all
                .iter()
                .find(|one| one.id == *id)
                .and_then(|one| one.inside.as_ref());
        }
    }
    let active = |one: &&Entry| {
        one.started.is_some() && one.idle.is_none() && !one.is_paused && !around.contains(&one.id)
    };
    let (used, promised) = all
        .iter()
        .filter(active)
        .map(|one| {
            let used = one.group.as_deref().and_then(os::group_memory).unwrap_or(0);
            let promised = still_to_come(one, used);
            let is_small = one.is_small && used < SMALL;
            (if is_small { 0 } else { used + promised }, promised)
        })
        .fold((0, 0), |sum, one| (sum.0 + one.0, sum.1 + one.1));
    let free = os::computer_memory("MemAvailable").map_or(u64::MAX, |free| {
        free.saturating_sub(promised + os::computer_memory("MemTotal").unwrap_or(0) / 15)
    });
    (free, used)
}

/// How much more a running command may soon use. What it asked for says little: agents guess, and
/// guess high. After half a minute it is taken to double at most.
fn still_to_come(one: &Entry, used: u64) -> u64 {
    let Some(needs) = one.needs else { return 0 };
    let rest = needs.saturating_sub(used);
    match one.started {
        Some(started) if now().saturating_sub(started) > SETTLED => rest.min(used),
        _ => rest,
    }
}

impl Line {
    pub fn open() -> io::Result<Self> {
        let own = env::var_os("TURN_HOME").filter(|own| !own.is_empty());
        let line = match own.map(PathBuf::from) {
            Some(own) => Self {
                state: own.clone(),
                config: own,
                pause: POLL.into(),
            },
            None => {
                let home = os::home()?;
                Self {
                    state: home.join(".local").join("state").join("turn"),
                    config: home.join(".config").join("turn"),
                    pause: POLL.into(),
                }
            }
        };
        line.make_folder()?;
        // A folder this program may not write to is found out here.
        os::private()
            .write(true)
            .create(true)
            .open(line.state.join("gate"))?;
        Ok(line)
    }

    fn file(&self, id: &str, end: &str) -> PathBuf {
        self.state.join("commands").join(format!("{id}.{end}"))
    }

    /// Alone with the files until the result is dropped.
    fn enter(&self) -> io::Result<File> {
        let path = self.state.join("gate");
        let start = Instant::now();
        let mut since = (0, start);
        loop {
            let gate = os::private()
                .write(true)
                .create(true)
                .open(&path)
                .or_else(|_| {
                    // Somebody may have cleared the folder away.
                    self.make_folder()?;
                    os::private().write(true).create(true).open(&path)
                })?;
            if gate.try_lock().is_ok() {
                if is_same_file(&gate, &path) {
                    return Ok(gate);
                }
                continue;
            }
            let (own, _) = os::file_id(&gate)?;
            if since.0 != own {
                since = (own, Instant::now());
            }
            if start.elapsed() > STUCK * 2 {
                return Err(io::Error::other(format!(
                    "something holds {}",
                    path.display()
                )));
            }
            if since.1.elapsed() > STUCK {
                // A frozen program holds it. The files are each replaced as a whole, so the worst
                // it can do on waking is to start one command too many. Only one may replace it, or
                // the second would remove the first one's new gate.
                let turnstile = os::private()
                    .write(true)
                    .create(true)
                    .open(path.with_extension("new"))?;
                if turnstile.try_lock().is_ok()
                    && gate.try_lock().is_err()
                    && is_same_file(&gate, &path)
                {
                    let _ = os::remove(&path);
                }
            }
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn make_folder(&self) -> io::Result<()> {
        os::make_private_folder(&self.state.join("commands"))
    }

    /// Whether the `turn` of a command still lives. None for a copy of its files, whose command is
    /// none of this folder's business.
    fn lives(&self, entry: &Entry) -> Option<bool> {
        match File::open(self.file(&entry.id, "lock")) {
            Ok(file) if os::file_id(&file).is_ok_and(|(now, _)| now != entry.lock) => None,
            Ok(file) => Some(file.try_lock().is_err()),
            // Its files may just be cleared away; it will put them back.
            Err(_) => os::is_turn(entry.pid).then_some(true),
        }
    }

    fn is_held(&self, id: &str) -> bool {
        File::open(self.file(id, "lock")).is_ok_and(|lock| lock.try_lock().is_err())
    }

    /// None for a command that is gone. One whose file can't be read is still there, and has its
    /// place.
    fn read(&self, id: &str) -> io::Result<Option<Entry>> {
        match os::read_file(&self.file(id, "json")) {
            Ok(text) => Ok(serde_json::from_slice(&text).ok()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// The ID, when a command with it runs here.
    pub fn live(&self, id: String) -> Option<String> {
        let is_id = id.bytes().all(|byte| byte.is_ascii_digit() || byte == b'-');
        let entry = is_id.then(|| self.read(&id).ok())???;
        (self.lives(&entry) == Some(true)).then_some(id)
    }

    pub fn notes(&self) -> String {
        fs::read_to_string(self.config.join("notes.md")).unwrap_or_default()
    }

    fn settings(&self) -> Settings {
        let Ok(text) = fs::read(self.config.join("settings.json")) else {
            return Settings::default();
        };
        serde_json::from_slice(&text).unwrap_or_else(|error| {
            crate::say_once(&format!(
                "using the usual limits, settings.json can't be read: {error}"
            ));
            Settings::default()
        })
    }

    /// A file of its own, read without the gate: it has to work when everything else is stuck.
    pub fn is_off(&self) -> bool {
        self.config.join("off").exists()
    }

    pub fn set_off(&self, off: bool) -> io::Result<()> {
        let file = self.config.join("off");
        if off {
            fs::create_dir_all(&self.config)?;
            return File::create(file).map(drop);
        }
        match fs::remove_file(file) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }

    /// `goes_now`: takes a place, but doesn't wait for one.
    pub fn join(
        &self,
        kind: &str,
        asks: Option<u64>,
        command: &[OsString],
        inside: Option<String>,
        goes_now: bool,
    ) -> io::Result<Ticket> {
        let mut entry = Entry::new(kind, asks, command);
        entry.inside = inside;
        if let Some(project) = self.settings().of_agent(&entry.project) {
            entry.project = project.clone();
        }
        if let Some(usual) = self.usual(&entry) {
            // Half as much again, for a run that is a little larger than those before.
            let more = |usual: u64| usual + usual / 2;
            let needs = more(usual.memory);
            entry.needs = entry.asks.map(|asks| asks.min(needs.max(SMALL)));
            entry.is_small = needs < SMALL && more(usual.processor) < SMALL_PROCESSOR;
        }
        let _gate = self.enter()?;
        // Only for a place that was kept. Without it this one waits all the same, behind the others.
        let all = self.look().unwrap_or_default();
        if let Some(old) = all
            .iter()
            .find(|old| old.cut_off.is_some() && old.same == entry.same)
        {
            entry.place = old.place.clone();
            entry.asked = old.asked;
            self.forget(&old.id);
        }
        let is_off = goes_now
            || self
                .settings()
                .project(&entry.project)
                .is_some_and(|own| own.off);
        entry.started = is_off.then(now);
        let mut ticket = Ticket {
            entry,
            lock_file: None,
            put_back: None,
            waited_for: None,
        };
        self.put(&mut ticket)?;
        Ok(ticket)
    }

    fn put(&self, ticket: &mut Ticket) -> io::Result<()> {
        self.make_folder()?;
        let path = self.file(&ticket.entry.id, "lock");
        let _ = fs::remove_file(&path);
        let lock = os::private().write(true).create_new(true).open(path)?;
        lock.try_lock()?;
        (ticket.entry.lock, _) = os::file_id(&lock)?;
        ticket.lock_file = Some(lock);
        self.write(&ticket.entry)
    }

    /// Puts the files of a command back if somebody cleared them away.
    pub fn keep(&self, ticket: &mut Ticket) -> io::Result<()> {
        let id = &ticket.entry.id;
        if self.file(id, "json").exists() && self.file(id, "lock").exists() {
            return Ok(());
        }
        let _gate = self.enter()?;
        ticket.put_back = Some(Instant::now());
        self.put(ticket)
    }

    pub fn write(&self, entry: &Entry) -> io::Result<()> {
        let new = self.file(&entry.id, "new");
        fs::write(&new, serde_json::to_vec(entry)?)?;
        os::rename(&new, &self.file(&entry.id, "json"))
    }

    /// Everything in line, in order. What nobody holds any more is cleared away.
    fn look(&self) -> io::Result<Vec<Entry>> {
        let mut all = Vec::new();
        for file in fs::read_dir(self.state.join("commands"))? {
            let path = file?.path();
            if path.extension() != Some(OsStr::new("json")) {
                continue;
            }
            let id = path.file_stem().and_then(OsStr::to_str).unwrap_or("");
            let mut entry = match self.read(id) {
                Ok(Some(entry)) => entry,
                Ok(None) => continue,
                // It has its place as long as its `turn` lives. Nobody's file must not stop the line.
                Err(error) if self.is_held(id) => return Err(error),
                Err(_) => continue,
            };
            // One of a `turn` from before an update doesn't know this yet.
            entry.needs = entry.needs.or(entry.asks);
            let Some(is_live) = self.lives(&entry) else {
                self.forget(&entry.id);
                continue;
            };
            if is_live {
                entry.is_paused = os::is_paused(entry.pid);
                all.push(entry);
            } else if entry.started.is_some() {
                // Its place is free once nothing of it runs any more.
                let group = entry.group.as_deref();
                if group.is_none_or(os::end_group) {
                    if let Some(group) = group {
                        os::forget_group(group);
                    }
                    // Its `turn` was killed and couldn't say how it ended.
                    let ended = entry.ended(137, "killed", &Used::default(), entry.why.as_ref());
                    let _ = self.remember(&ended);
                    self.forget(&entry.id);
                } else {
                    all.push(entry);
                }
            } else {
                if entry.cut_off.is_none() {
                    self.cut_off(&mut entry)?;
                }
                let since = entry.cut_off.unwrap_or_default();
                if now().saturating_sub(since) > KEEP_PLACE || entry.inside.is_some() {
                    self.forget(&entry.id);
                    continue;
                }
                all.push(entry);
            }
        }
        all.sort_by(|a, b| a.place.cmp(&b.place));
        Ok(all)
    }

    /// Its caller gave up, or was killed, and couldn't say so. Only once, and with the gate.
    fn cut_off(&self, entry: &mut Entry) -> io::Result<()> {
        entry.cut_off = Some(now());
        self.write(entry)?;
        let _ = self.remember(&entry.ended(143, "gave-up", &Used::default(), entry.why.as_ref()));
        Ok(())
    }

    /// For the record of a command nobody else in line would look for. Whoever calls this has
    /// signals to pass on, so it never waits for the gate.
    pub fn note_cut_off(&self) {
        let path = self.state.join("gate");
        let gate = os::private().write(true).open(&path);
        if let Ok(gate) = gate
            && gate.try_lock().is_ok()
            && is_same_file(&gate, &path)
        {
            self.find_cut_off();
        }
    }

    fn find_cut_off(&self) {
        let files = fs::read_dir(self.state.join("commands"));
        for path in files
            .into_iter()
            .flatten()
            .flatten()
            .map(|file| file.path())
        {
            if path.extension() == Some(OsStr::new("json"))
                && let Some(id) = path.file_stem().and_then(OsStr::to_str)
                && let Ok(Some(mut entry)) = self.read(id)
                && entry.waits()
                && self.lives(&entry) == Some(false)
            {
                let _ = self.cut_off(&mut entry);
            }
        }
    }

    fn forget(&self, id: &str) {
        for end in ["json", "lock", "stop", "new"] {
            let _ = os::remove(&self.file(id, end));
        }
    }

    pub fn is_stopped(&self, ticket: &Ticket) -> bool {
        self.file(&ticket.entry.id, "stop").exists()
    }

    pub fn try_start(&self, ticket: &mut Ticket) -> io::Result<Answer> {
        if ticket.entry.started.is_some() {
            return Ok(Answer::Start);
        }
        self.keep(ticket)?;
        // Running commands put their files back within a second, and only then are seen again.
        if ticket
            .put_back
            .is_some_and(|at| at.elapsed() < Duration::from_secs(2))
        {
            return Ok(Answer::Again);
        }
        let _gate = self.enter()?;
        if self.is_stopped(ticket) {
            return Ok(Answer::Stopped);
        }
        let start = Instant::now();
        let all = self.look()?;
        let waiting = all.iter().filter(|one| one.waits()).count() as u32;
        // All of them together keep the gate for a quarter of the time at most.
        let pause = start.elapsed() * waiting * 4;
        self.pause.set(pause.clamp(POLL, LONGEST_POLL));
        match self.settings().plan(&all).remove(&ticket.entry.id) {
            Some(Some(why)) => Ok(Answer::Wait(why)),
            Some(None) => {
                ticket.entry.started = Some(now());
                ticket.waited_for = ticket.entry.why.take();
                self.write(&ticket.entry)?;
                Ok(Answer::Start)
            }
            None => Err(io::Error::other("this command's file is gone")),
        }
    }

    /// Until the next look for a turn, or until somebody takes it out of the line.
    pub fn pause(&self, ticket: &Ticket) {
        let start = Instant::now();
        while !self.is_stopped(ticket)
            && let Some(rest) = self.pause.get().checked_sub(start.elapsed())
        {
            thread::sleep(rest.min(POLL));
        }
    }

    pub fn finish(&self, ticket: Ticket, code: i32, how: &str, used: &Used) {
        let why = ticket.entry.why.as_ref().or(ticket.waited_for.as_ref());
        let entry = ticket.entry.ended(code, how, used, why);
        let Ok(_gate) = self.enter() else { return };
        // Only a record: losing a line must not change the command's result.
        let _ = self.remember(&entry);
        self.forget(&ticket.entry.id);
        self.find_cut_off();
    }

    /// The most the last runs like this one used. None before there were enough of them, or when
    /// memory ran out in one.
    fn usual(&self, next: &Entry) -> Option<Usual> {
        let mut file = File::open(self.history()).ok()?;
        let size = file.metadata().ok()?.len();
        file.seek(SeekFrom::Start(size.saturating_sub(RECENT_BYTES)))
            .ok()?;
        let mut text = Vec::new();
        file.read_to_end(&mut text).ok()?;
        // The first one may be cut in half, and is no JSON then.
        let runs = text
            .rsplit(|byte| *byte == b'\n')
            .filter_map(|line| serde_json::from_slice::<Run>(line).ok());
        let like = runs.filter(|run| {
            run.kind == next.kind && run.project == next.project && run.program == next.program()
        });
        // Those that were stopped or never began say nothing.
        let ended = like.filter(|run| run.out_of_memory || matches!(&*run.how, "ok" | "failed"));
        let last: Vec<_> = ended.take(10).collect();
        if last.len() < ENOUGH_RUNS || last.iter().any(|run| run.out_of_memory) {
            return None;
        }
        Some(Usual {
            memory: last.iter().map(|run| run.peak).max()??,
            // One that wasn't measured may have used any amount.
            processor: last
                .iter()
                .map(|run| run.processor.unwrap_or(SMALL_PROCESSOR))
                .max()?,
        })
    }

    fn history(&self) -> PathBuf {
        self.state.join("history.jsonl")
    }

    fn remember(&self, entry: &Ended) -> io::Result<()> {
        let path = self.history();
        if fs::metadata(&path).is_ok_and(|file| file.len() > HISTORY_BYTES) {
            let old = fs::read(&path)?;
            let third = old.len() / 3;
            let end = old[third..].iter().position(|byte| *byte == b'\n');
            let new = path.with_extension("new");
            let _ = fs::remove_file(&new);
            let mut file = os::private().write(true).create_new(true).open(&new)?;
            file.write_all(&old[third + end.map_or(0, |at| at + 1)..])?;
            // As a whole, so that nobody reads half of it, and a full disk loses nothing.
            os::rename(&new, &path)?;
        }
        let mut file = os::private()
            .read(true)
            .append(true)
            .create(true)
            .open(path)?;
        // A line that a full disk or a crash cut off must not take this one with it.
        let mut last = *b"\n";
        if file.seek(SeekFrom::End(-1)).is_ok() {
            file.read_exact(&mut last)?;
        }
        let start = if last == *b"\n" { "" } else { "\n" };
        file.write_all(format!("{start}{}\n", serde_json::to_string(entry)?).as_bytes())
    }

    pub fn stop(&self, id: &str) -> io::Result<()> {
        let gate = self.enter()?;
        let all = self.look()?;
        drop(gate);
        let is_meant = |one: &&Entry| one.id == id || short(&one.id) == id;
        let found: Vec<_> = all.iter().filter(is_meant).collect();
        let [one] = found[..] else {
            return Err(io::Error::other(format!(
                "nothing in line has the ID {id}; see `turn list`"
            )));
        };
        os::private()
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.file(&one.id, "stop"))?;
        for _ in 0..100 {
            if matches!(self.read(&one.id), Ok(None)) {
                println!("Stopped {}: {}", one.name(), one.command);
                return Ok(());
            }
            thread::sleep(Duration::from_millis(100));
        }
        Err(io::Error::other(
            "asked it to stop, but it is still there after 10 s",
        ))
    }

    /// Everything a page needs, as one JSON object.
    pub fn print_json(&self) -> io::Result<()> {
        let (_, all, mut plan) = self.see()?;
        let commands: Vec<_> = all
            .iter()
            .map(|one| {
                let mut shown = serde_json::to_value(one)?;
                shown["paused"] = one.is_paused.into();
                shown["used"] = one.group.as_deref().and_then(os::group_memory).into();
                shown["why"] = serde_json::to_value(plan.remove(&one.id).flatten())?;
                Ok(shown)
            })
            .collect::<io::Result<_>>()?;
        println!(
            "{}",
            serde_json::json!({
                "version": VERSION,
                "off": self.is_off(),
                "memory": {
                    "total": os::computer_memory("MemTotal"),
                    "available": os::computer_memory("MemAvailable"),
                },
                "commands": serde_json::Value::Array(commands),
            })
        );
        Ok(())
    }

    #[allow(clippy::type_complexity)]
    fn see(&self) -> io::Result<(Settings, Vec<Entry>, BTreeMap<String, Option<Reason>>)> {
        let gate = self.enter()?;
        let settings = self.settings();
        let all = self.look()?;
        drop(gate);
        let plan = settings.plan(&all);
        Ok((settings, all, plan))
    }

    pub fn print(&self) -> io::Result<()> {
        let (settings, all, mut plan) = self.see()?;
        if self.is_off() {
            println!("Off: new commands don't wait. `turn on` changes that.");
        }
        let taken: Vec<_> = all.iter().filter(|one| one.holds_place()).collect();
        let large = taken.iter().filter(|one| !one.is_small).count();
        println!("total: {large} of {} in use", settings.total());
        if let Some(limit) = settings.memory {
            let used = gigabytes(memory(&all).1);
            println!("memory: {used} of {} in use or promised", gigabytes(limit));
        }
        let kinds: BTreeSet<_> = settings
            .kinds
            .keys()
            .chain(taken.iter().map(|one| &one.kind))
            .collect();
        for kind in kinds {
            let used = taken.iter().filter(|one| one.kind == *kind).count();
            match settings.kinds.get(kind) {
                Some(allowed) => println!("{kind}: {used} of {allowed} in use"),
                None => println!("{kind}: {used} in use"),
            }
        }
        for one in &all {
            let state = match (one.started, one.idle, one.cut_off) {
                (.., Some(since)) => format!("cut off {} ago, its place is kept", ago(since)),
                (Some(_), Some(idle), _) => {
                    format!("did nothing for {}, lent its place", ago(idle))
                }
                (Some(_), ..) if one.is_paused => "paused, lent its place".to_owned(),
                (Some(started), ..) => format!("running {}", ago(started)),
                (None, ..) => format!("waiting {}", ago(one.asked)),
            };
            let used = one.group.as_deref().and_then(os::group_memory);
            let used = used.map_or(String::new(), |bytes| format!(", {}", gigabytes(bytes)));
            println!(
                "\n{}  {} · {} · {state}{used}",
                short(&one.id),
                one.name(),
                one.kind
            );
            println!("    {}\n    {}", one.command, one.folder);
            if let Some(why) = plan.remove(&one.id).flatten() {
                println!("    {why}");
            }
        }
        if all.is_empty() {
            println!("\nNothing runs or waits.");
        }
        Ok(())
    }
}

impl std::fmt::Display for Reason {
    fn fmt(&self, out: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Self::KindFull {
                used,
                allowed,
                running,
            } => {
                write!(
                    out,
                    "{used} of {allowed} of this kind running: {}",
                    running.join(", ")
                )
            }
            Self::TotalFull {
                used,
                allowed,
                running,
            } => {
                write!(
                    out,
                    "{used} of {allowed} heavy commands running: {}",
                    running.join(", ")
                )
            }
            Self::ProjectFull { used, allowed } => {
                write!(out, "{used} of {allowed} allowed for this project running")
            }
            Self::Held => write!(out, "the limit is set to 0, so nothing new starts"),
            Self::NeedsMemory { needs, free } => {
                write!(
                    out,
                    "needs {} of memory, {} is free",
                    gigabytes(*needs),
                    gigabytes(*free)
                )
            }
            Self::MemoryFull {
                needs,
                used,
                allowed,
            } => {
                write!(
                    out,
                    "needs {} of memory, {} of the {} for heavy commands are in use or kept",
                    gigabytes(*needs),
                    gigabytes(*used),
                    gigabytes(*allowed)
                )
            }
            Self::BehindOlder { free } => {
                write!(
                    out,
                    "{} is free, but kept for an older one in line",
                    gigabytes(*free)
                )
            }
        }
    }
}

/// The folder this is run in, up to where its repository starts, and the main folder of the project.
/// Git knows best: about worktrees, submodules in them, and repositories without a folder.
fn project() -> (String, String) {
    let here = env::current_dir().unwrap_or_default();
    let mut folder = None;
    let mut main = here.clone();
    // A submodule may be in another one.
    for _ in 0..5 {
        let Some([outer, top, common]) = ask_git(&main) else {
            break;
        };
        folder.get_or_insert(top);
        if !outer.as_os_str().is_empty() {
            main = outer;
            continue;
        }
        let common = main.join(common);
        let common = fs::canonicalize(&common).unwrap_or(common);
        main = match common.parent() {
            Some(parent) if common.file_name() == Some(OsStr::new(".git")) => parent.to_owned(),
            _ => common,
        };
        break;
    }
    let folder = folder.unwrap_or(here);
    (os::spelled(&folder), os::spelled(&main))
}

fn ask_git(folder: &Path) -> Option<[PathBuf; 3]> {
    let mut git = Command::new("git");
    git.arg("-C")
        .arg(folder)
        .args(["rev-parse", "--path-format=absolute"]);
    git.args([
        "--show-superproject-working-tree",
        "--show-toplevel",
        "--git-common-dir",
    ]);
    // Git hooks set these for their own repository.
    for name in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
    ] {
        git.env_remove(name);
    }
    let output = git.output().ok().filter(|output| output.status.success())?;
    let text = String::from_utf8(output.stdout).ok()?;
    // Nothing is printed for the first when there is none.
    let mut lines: Vec<_> = text.lines().map(PathBuf::from).collect();
    if lines.len() == 2 {
        lines.insert(0, PathBuf::new());
    }
    lines.try_into().ok()
}

fn is_same_file(open: &File, path: &Path) -> bool {
    match (os::file_id(open), os::file_id_at(path)) {
        (Ok(open), Ok(path)) => open == path,
        _ => false,
    }
}

/// Without the folders in front of a program or script, which hide what it is.
pub fn shown(word: &OsStr) -> String {
    let path = Path::new(word);
    let name = path.file_name().filter(|_| path.is_absolute());
    name.unwrap_or(word).to_string_lossy().into_owned()
}

/// The process number at the end of an ID is enough to tell commands apart by hand.
fn short(id: &str) -> &str {
    id.rsplit('-').next().unwrap_or(id)
}

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

pub fn now() -> u64 {
    (now_nanos() / 1_000_000_000) as u64
}

pub fn gigabytes(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / f64::from(1 << 30))
}

fn ago(time: u64) -> String {
    match now().saturating_sub(time) {
        seconds @ 0..60 => format!("{seconds}s"),
        seconds @ 60..3600 => format!("{}m {}s", seconds / 60, seconds % 60),
        seconds => format!("{}h {}m", seconds / 3600, seconds % 3600 / 60),
    }
}
