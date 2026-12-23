//! The line: one locked file per command, read and changed only while holding `gate`.

use crate::os;
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::ffi::{OsStr, OsString};
use std::fmt::Write as _;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Seek, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const TOTAL: &str = "total";
const OFF: &str = "off";
/// A command whose `turn` hasn't looked for this long is paused, and others may pass it.
const ASLEEP: Duration = Duration::from_secs(15);
const LOOK_AFTER: Duration = Duration::from_secs(1);
/// Less work than this in one look is only housekeeping (ticks of 10 ms).
const HOUSEKEEPING_TICKS: u64 = 1;
const HISTORY_BYTES: u64 = 512 * 1024;

pub struct Line {
    commands: PathBuf,
    gate: PathBuf,
    history: PathBuf,
    limits: PathBuf,
}

/// A command in line, as its file describes it.
#[derive(Default)]
struct Entry {
    id: String,
    pid: u32,
    kind: String,
    folder: String,
    project: String,
    thread: String,
    command: String,
    asked: u64,
    started: Option<u64>,
    /// Since when it does nothing, once it has lent its place to others.
    idle: Option<u64>,
    /// What it may use, in a memory group of its own.
    memory: Option<u64>,
    is_asleep: bool,
}

/// This program's own place in line, for as long as its file stays locked.
pub struct Ticket {
    file: File,
    entry: Entry,
}

pub enum Answer {
    Start,
    /// Turned off for this project or computer: run it as if this program weren't here.
    Off,
    Wait(String),
    Stopped,
}

/// What the owner set for this computer. A project of `None` stands for all of them.
#[derive(Default)]
struct Settings {
    limits: BTreeMap<(Option<String>, String), usize>,
    off: BTreeSet<Option<String>>,
}

impl Settings {
    fn is_off(&self, project: &str) -> bool {
        self.off.contains(&None) || self.off.contains(&Some(project.to_owned()))
    }

    /// Why no other command like this one may start now, if so.
    fn full(&self, taken: &[&Entry], next: &Entry) -> Option<String> {
        for project in [None, Some(&next.project)] {
            for kind in [next.kind.as_str(), TOTAL] {
                let key = (project.cloned(), kind.to_owned());
                let Some(count) = self.limits.get(&key) else {
                    continue;
                };
                let who = in_use(taken, project, kind);
                if who.len() < *count {
                    continue;
                }
                let of = project.map_or(String::new(), |name| format!(" for {name}"));
                if *count == 0 {
                    return Some(format!(
                        "the limit for `{kind}`{of} is 0, so nothing new starts"
                    ));
                }
                let what = if kind == TOTAL {
                    "heavy commands"
                } else {
                    kind
                };
                // Without times: a page would get a new text every second.
                let who: Vec<_> = who.iter().map(|seen| seen.project.as_str()).collect();
                return Some(format!(
                    "{} of {count} {what}{of} running ({})",
                    who.len(),
                    who.join(", ")
                ));
            }
        }
        None
    }

    /// Goes through the line in order, and says for each waiting command why it can't start yet.
    fn plan(&self, all: &[Entry]) -> BTreeMap<String, Option<String>> {
        let mut plan = BTreeMap::new();
        let mut taken: Vec<&Entry> = all.iter().filter(|seen| seen.holds_place()).collect();
        let mut room = free_memory(all);
        // Free as well, but older ones wait for it.
        let mut kept = 0;
        for next in all.iter().filter(|seen| seen.started.is_none()) {
            if self.is_off(&next.project) {
                continue;
            }
            if next.is_asleep {
                plan.insert(next.id.clone(), Some("its caller is paused".to_owned()));
                continue;
            }
            let mut wait = self.full(&taken, next);
            if wait.is_none()
                && let Some(need) = next.memory
            {
                // On a smaller computer the whole number might never be free.
                let need = need.min(os::computer_memory("MemTotal").unwrap_or(need) / 2);
                if need > room {
                    let gb = |bytes: u64| bytes >> 30;
                    wait = Some(if need <= room + kept {
                        format!(
                            "{} GB is free, but kept for an older one in line",
                            gb(room + kept)
                        )
                    } else {
                        let free = gb(room + kept);
                        format!("needs {} GB of memory, and {free} GB is free", gb(need))
                    });
                    kept += need.min(room);
                }
                // Also when it waits: smaller ones behind it would keep taking what comes free.
                room = room.saturating_sub(need);
            }
            // An older one that can start goes first; one that can't doesn't hold up the rest.
            if wait.is_none() {
                taken.push(next);
            }
            plan.insert(next.id.clone(), wait);
        }
        plan
    }
}

impl Entry {
    fn holds_place(&self) -> bool {
        self.started.is_some() && self.idle.is_none() && !self.is_asleep
    }
}

impl Line {
    pub fn open() -> io::Result<Self> {
        let (state, limits) = match env::var_os("TURN_HOME") {
            Some(home) => (PathBuf::from(&home), PathBuf::from(&home).join("limits")),
            None => {
                let home = PathBuf::from(
                    env::var_os("HOME").ok_or_else(|| io::Error::other("HOME is not set"))?,
                );
                (
                    home.join(".local/state/turn"),
                    home.join(".config/turn/limits"),
                )
            }
        };
        let commands = state.join("commands");
        // Commands may name secrets.
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&commands)?;
        let line = Self {
            commands,
            gate: state.join("gate"),
            history: state.join("history.tsv"),
            limits,
        };
        // A folder this program may not write to is found out here.
        line.open_gate()?;
        Ok(line)
    }

    fn open_gate(&self) -> io::Result<File> {
        private().write(true).create(true).open(&self.gate)
    }

    fn enter(&self) -> io::Result<File> {
        let gate = self.open_gate()?;
        gate.lock()?;
        Ok(gate)
    }

    /// For a command that has started: something stuck in the gate must not keep it from ending.
    fn enter_soon(&self) -> Option<File> {
        let gate = self.open_gate().ok()?;
        for _ in 0..100 {
            if gate.try_lock().is_ok() {
                return Some(gate);
            }
            thread::sleep(Duration::from_millis(50));
        }
        None
    }

    pub fn is_live(&self, id: &str) -> bool {
        !id.contains('/')
            && File::open(self.commands.join(id)).is_ok_and(|file| file.try_lock_shared().is_err())
    }

    pub fn join(
        &self,
        kind: &str,
        memory: Option<u64>,
        command: &[OsString],
    ) -> io::Result<Ticket> {
        let _gate = self.enter()?;
        let id = format!("{:020}-{}", now_nanos(), std::process::id());
        let path = self.commands.join(&id);
        let file = private()
            .read(true)
            .write(true)
            .create_new(true)
            .open(path)?;
        file.try_lock()?;
        let words: Vec<_> = command.iter().map(|word| shown(word)).collect();
        let (folder, project) = project();
        let entry = Entry {
            id,
            pid: std::process::id(),
            kind: kind.to_owned(),
            folder,
            project,
            thread: env::var("T3CODE_THREAD_ID").unwrap_or_default(),
            command: words.join(" ").chars().take(300).collect(),
            asked: now(),
            memory,
            ..Entry::default()
        };
        let ticket = Ticket { file, entry };
        ticket.write()?;
        Ok(ticket)
    }

    /// Everything in line, oldest first. Files nobody holds any more are cleared away.
    fn look(&self) -> io::Result<Vec<Entry>> {
        let mut all = Vec::new();
        for entry in fs::read_dir(&self.commands)? {
            let path = entry?.path();
            let Some(id) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if id.ends_with(".stop") {
                continue;
            }
            let Ok(mut file) = OpenOptions::new().read(true).write(true).open(&path) else {
                continue;
            };
            let mut text = String::new();
            file.read_to_string(&mut text)?;
            if file.try_lock().is_ok() {
                if text.contains("\nmemory\t") {
                    os::end_group(id);
                }
                self.forget(id);
                continue;
            }
            let fields: BTreeMap<_, _> = text
                .lines()
                .filter_map(|line| line.split_once('\t'))
                .collect();
            let word = |name: &str| fields.get(name).unwrap_or(&"").to_string();
            let time = |name: &str| fields.get(name).and_then(|value| value.parse().ok());
            let looked = file.metadata()?.modified()?;
            all.push(Entry {
                id: id.to_owned(),
                pid: time("pid").unwrap_or(0) as u32,
                kind: word("kind"),
                folder: word("folder"),
                project: word("project"),
                thread: word("thread"),
                command: word("command"),
                asked: time("asked").unwrap_or(0),
                started: time("started"),
                idle: time("idle"),
                memory: time("memory"),
                is_asleep: looked.elapsed().is_ok_and(|age| age > ASLEEP),
            });
        }
        all.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(all)
    }

    fn forget(&self, id: &str) {
        let _ = fs::remove_file(self.commands.join(id));
        let _ = fs::remove_file(self.stop_file(id));
    }

    fn stop_file(&self, id: &str) -> PathBuf {
        self.commands.join(format!("{id}.stop"))
    }

    pub fn try_start(&self, ticket: &mut Ticket) -> io::Result<Answer> {
        let _gate = self.enter()?;
        if self.stop_file(&ticket.entry.id).exists() {
            return Ok(Answer::Stopped);
        }
        let settings = self.read_settings();
        if settings.is_off(&ticket.entry.project) {
            self.forget(&ticket.entry.id);
            return Ok(Answer::Off);
        }
        ticket.file.set_modified(SystemTime::now())?;
        match settings.plan(&self.look()?).remove(&ticket.entry.id) {
            Some(Some(why)) => Ok(Answer::Wait(why)),
            Some(None) => {
                ticket.entry.started = Some(now());
                ticket.write()?;
                Ok(Answer::Start)
            }
            None => Err(io::Error::other("this command's file is gone")),
        }
    }

    pub fn without_group(&self, ticket: &mut Ticket) {
        let _gate = self.enter_soon();
        ticket.entry.memory = None;
        let _ = ticket.write();
    }

    /// Runs beside the command until it ends. Says so when someone asked for that end.
    pub fn look_after(
        &self,
        ticket: &mut Ticket,
        child: u32,
        ended: Receiver<()>,
    ) -> Option<&'static str> {
        let lend_after = env::var("TURN_IDLE_SECONDS")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(60);
        let mut before = 0;
        let mut quiet_since = now();
        let mut asked = None;
        while ended.recv_timeout(LOOK_AFTER) == Err(RecvTimeoutError::Timeout) {
            let _ = ticket.file.set_modified(SystemTime::now());
            if self.stop_file(&ticket.entry.id).exists() {
                asked = Some("stopped");
                os::end_rest();
            }
            for signal in os::caught() {
                asked = asked.or(Some("ended from outside"));
                os::send(child, signal);
            }
            let (work, is_busy) = os::work_so_far();
            if is_busy || work.abs_diff(before) > HOUSEKEEPING_TICKS {
                quiet_since = now();
            }
            before = work;
            let is_idle = now().saturating_sub(quiet_since) >= lend_after;
            if is_idle != ticket.entry.idle.is_some()
                && let Some(_gate) = self.enter_soon()
            {
                ticket.entry.idle = is_idle.then_some(quiet_since);
                let _ = ticket.write();
            }
        }
        asked
    }

    pub fn finish(&self, ticket: Ticket, code: i32, why: Option<&str>) {
        let Some(_gate) = self.enter_soon() else {
            return;
        };
        self.forget(&ticket.entry.id);
        let ended = now();
        let started = ticket.entry.started.unwrap_or(ended);
        let Entry {
            kind,
            folder,
            project,
            thread,
            command,
            asked,
            ..
        } = &ticket.entry;
        let (waited, took) = (
            started.saturating_sub(*asked),
            ended.saturating_sub(started),
        );
        let why = why.unwrap_or(if code == 0 { "ok" } else { "failed" });
        let command = command.replace(char::is_control, " ");
        let entry = format!(
            "{ended}\t{kind}\t{project}\t{waited}\t{took}\t{code}\t{why}\t{folder}\t{thread}\t{command}"
        );
        // Only a record: losing a line must not change the command's result.
        let _ = self.remember(&entry);
    }

    fn remember(&self, entry: &str) -> io::Result<()> {
        if fs::metadata(&self.history).is_ok_and(|file| file.len() > HISTORY_BYTES) {
            let old = fs::read_to_string(&self.history)?;
            let lines: Vec<_> = old.lines().collect();
            fs::write(&self.history, lines[lines.len() / 2..].join("\n") + "\n")?;
        }
        let mut file = private().append(true).create(true).open(&self.history)?;
        writeln!(file, "{entry}")
    }

    pub fn stop(&self, id: &str) -> io::Result<()> {
        let gate = self.enter()?;
        let all = self.look()?;
        let found: Vec<_> = all
            .iter()
            .filter(|seen| short(&seen.id) == id || seen.id == id)
            .collect();
        let [seen] = found[..] else {
            return Err(io::Error::other(format!(
                "nothing in line has the ID {id}; see `turn list`"
            )));
        };
        private()
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.stop_file(&seen.id))?;
        drop(gate);
        for _ in 0..100 {
            if !self.commands.join(&seen.id).exists() || !self.is_live(&seen.id) {
                println!("Stopped {}: {}", seen.project, seen.command);
                return Ok(());
            }
            thread::sleep(Duration::from_millis(100));
        }
        Err(io::Error::other(
            "asked it to stop, but it is still there after 10 s",
        ))
    }

    pub fn print(&self) -> io::Result<()> {
        let gate = self.enter()?;
        let settings = self.read_settings();
        let all = self.look()?;
        drop(gate);
        let taken: Vec<_> = all.iter().filter(|seen| seen.holds_place()).collect();
        for project in &settings.off {
            println!("off for {}", project.as_deref().unwrap_or("every project"));
        }
        for ((project, kind), count) in &settings.limits {
            let of = project
                .as_ref()
                .map_or(String::new(), |name| format!(" for {name}"));
            let used = in_use(&taken, project.as_ref(), kind).len();
            println!("{kind}{of}: {used} of {count} in use");
        }
        for seen in &all {
            let state = match (seen.started, seen.idle) {
                (Some(_), Some(idle)) => format!("did nothing for {}, lent its place", ago(idle)),
                (Some(_), None) if seen.is_asleep => "paused, lent its place".to_owned(),
                (Some(started), None) => format!("running {}", ago(started)),
                (None, _) => format!("waiting {}", ago(seen.asked)),
            };
            let memory = seen.started.map_or(String::new(), |_| {
                let bytes = os::memory_below(seen.pid);
                format!(", {:.1} GB", bytes as f64 / f64::from(1 << 30))
            });
            println!(
                "\n{}  {} · {} · {state}{memory}\n    {}\n    {} · thread {}",
                short(&seen.id),
                seen.project,
                seen.kind,
                seen.command,
                seen.folder,
                if seen.thread.is_empty() {
                    "none"
                } else {
                    &seen.thread
                },
            );
        }
        if all.is_empty() {
            println!("\nNothing runs or waits.");
        }
        let history = fs::read_to_string(&self.history).unwrap_or_default();
        println!("\nEnded last (when, kind, project, seconds waited, seconds run, code, how):");
        for line in history.lines().rev().take(5) {
            let words: Vec<_> = line.split('\t').collect();
            let when = words[0].parse().map_or_else(|_| "?".into(), ago);
            println!("  {when} ago  {}", words[1..words.len().min(7)].join("  "));
        }
        Ok(())
    }

    /// `KIND N [PROJECT]` or `off [PROJECT]` per line. Without a total, one this computer should bear.
    fn read_settings(&self) -> Settings {
        let text = fs::read_to_string(&self.limits).unwrap_or_default();
        let mut settings = Settings::default();
        settings
            .limits
            .insert((None, TOTAL.to_owned()), default_total());
        for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
            let (word, rest) = line.split_once(' ').unwrap_or((line, ""));
            let project = |name: &str| Some(name.trim().to_owned()).filter(|name| !name.is_empty());
            let (count, name) = rest.split_once(' ').unwrap_or((rest, ""));
            if word == OFF {
                settings.off.insert(project(rest));
            } else if let Ok(count) = count.parse() {
                settings
                    .limits
                    .insert((project(name), word.to_owned()), count);
            } else {
                crate::say(&format!("can't read `{line}` in {}", self.limits.display()));
            }
        }
        settings
    }

    fn change_settings(&self, change: impl FnOnce(&mut Settings)) -> io::Result<()> {
        let gate = self.enter()?;
        let mut settings = self.read_settings();
        change(&mut settings);
        let mut text = String::new();
        let mut add = |start: String, project: &Option<String>| {
            let line = format!("{start} {}", project.as_deref().unwrap_or(""));
            let _ = writeln!(text, "{}", line.trim_end());
        };
        for project in &settings.off {
            add(OFF.to_owned(), project);
        }
        for ((project, kind), count) in &settings.limits {
            add(format!("{kind} {count}"), project);
        }
        if let Some(folder) = self.limits.parent() {
            fs::create_dir_all(folder)?;
        }
        let new = self.limits.with_extension("new");
        fs::write(&new, text)?;
        fs::rename(new, &self.limits)?;
        drop(gate);
        self.print_settings()
    }

    pub fn print_settings(&self) -> io::Result<()> {
        let settings = self.read_settings();
        for project in &settings.off {
            println!("off for {}", project.as_deref().unwrap_or("every project"));
        }
        for ((project, kind), count) in &settings.limits {
            let of = project
                .as_ref()
                .map_or(String::new(), |name| format!(" for {name}"));
            println!("{kind}{of}: {count}");
        }
        println!("({})", self.limits.display());
        Ok(())
    }

    pub fn set_off(&self, project: Option<String>, off: bool) -> io::Result<()> {
        self.change_settings(|settings| {
            if off {
                settings.off.insert(project);
            } else {
                settings.off.remove(&project);
            }
        })
    }

    pub fn set_limit(&self, project: Option<String>, kind: &str, count: &str) -> io::Result<()> {
        let count = match count.parse::<u32>() {
            Ok(count) => Some(count as usize),
            Err(_) if count == "none" => None,
            Err(_) => return Err(io::Error::other("a limit is a whole number, or `none`")),
        };
        self.change_settings(|settings| {
            let key = (project, kind.to_owned());
            // Without a number of its own, the total of the computer goes back to the usual one.
            let count = count.or_else(|| (key == (None, TOTAL.to_owned())).then(default_total));
            match count {
                Some(count) => _ = settings.limits.insert(key, count),
                None => _ = settings.limits.remove(&key),
            }
        })
    }

    /// Everything a page needs, as one JSON object.
    pub fn print_json(&self) -> io::Result<()> {
        let gate = self.enter()?;
        let settings = self.read_settings();
        let all = self.look()?;
        drop(gate);
        let mut plan = settings.plan(&all);
        let list = |items: Vec<String>| format!("[{}]", items.join(","));
        let limits = settings.limits.iter().map(|((project, kind), count)| {
            json(&[
                ("kind", text(kind)),
                ("project", maybe(project.as_deref(), text)),
                ("count", count.to_string()),
            ])
        });
        let commands = all.iter().map(|seen| {
            let used = seen
                .started
                .map(|_| os::group_memory(&seen.id).unwrap_or_else(|| os::memory_below(seen.pid)));
            json(&[
                ("id", text(&seen.id)),
                ("kind", text(&seen.kind)),
                ("project", text(&seen.project)),
                ("folder", text(&seen.folder)),
                (
                    "thread",
                    maybe(Some(&seen.thread).filter(|id| !id.is_empty()), |id| {
                        text(id)
                    }),
                ),
                ("command", text(&seen.command)),
                ("asked", seen.asked.to_string()),
                ("started", maybe(seen.started, |time| time.to_string())),
                ("idle", maybe(seen.idle, |time| time.to_string())),
                ("paused", seen.is_asleep.to_string()),
                ("asks", maybe(seen.memory, |bytes| bytes.to_string())),
                ("used", maybe(used, |bytes| bytes.to_string())),
                (
                    "why",
                    maybe(plan.remove(&seen.id).flatten(), |why| text(&why)),
                ),
            ])
        });
        let commands: Vec<_> = commands.collect();
        let history = fs::read_to_string(&self.history).unwrap_or_default();
        let ended = history.lines().rev().take(50).filter_map(|line| {
            let [
                ended,
                kind,
                project,
                waited,
                took,
                code,
                why,
                folder,
                thread,
                command,
            ] = line.split('\t').collect::<Vec<_>>()[..]
            else {
                return None;
            };
            Some(json(&[
                ("ended", ended.to_owned()),
                ("kind", text(kind)),
                ("project", text(project)),
                ("waited", waited.to_owned()),
                ("took", took.to_owned()),
                ("code", code.to_owned()),
                ("why", text(why)),
                ("folder", text(folder)),
                (
                    "thread",
                    maybe(Some(thread).filter(|id| !id.is_empty()), text),
                ),
                ("command", text(command)),
            ]))
        });
        let memory = |name| os::computer_memory(name).unwrap_or(0).to_string();
        let off = settings.off.iter().flatten().map(|project| text(project));
        println!(
            "{}",
            json(&[
                ("off", settings.off.contains(&None).to_string()),
                ("offProjects", list(off.collect())),
                ("limits", list(limits.collect())),
                (
                    "memory",
                    json(&[
                        ("total", memory("MemTotal")),
                        ("available", memory("MemAvailable"))
                    ]),
                ),
                ("commands", list(commands)),
                ("ended", list(ended.collect())),
            ])
        );
        Ok(())
    }
}

impl Ticket {
    pub fn id(&self) -> &str {
        &self.entry.id
    }

    fn write(&self) -> io::Result<()> {
        let entry = &self.entry;
        let mut text = String::new();
        for (name, value) in [
            ("kind", &entry.kind),
            ("folder", &entry.folder),
            ("project", &entry.project),
            ("thread", &entry.thread),
            ("command", &entry.command),
        ] {
            let _ = writeln!(text, "{name}\t{}", value.replace(char::is_control, " "));
        }
        let _ = writeln!(text, "pid\t{}\nasked\t{}", entry.pid, entry.asked);
        for (name, number) in [
            ("started", entry.started),
            ("idle", entry.idle),
            ("memory", entry.memory),
        ] {
            if let Some(number) = number {
                let _ = writeln!(text, "{name}\t{number}");
            }
        }
        let mut file = &self.file;
        file.rewind()?;
        file.set_len(0)?;
        file.write_all(text.as_bytes())
    }
}

fn in_use<'a>(taken: &[&'a Entry], project: Option<&String>, kind: &str) -> Vec<&'a Entry> {
    let counts = |seen: &&&Entry| {
        (kind == TOTAL || seen.kind == kind) && project.is_none_or(|name| seen.project == *name)
    };
    taken.iter().filter(counts).copied().collect()
}

fn json(fields: &[(&str, String)]) -> String {
    let fields: Vec<_> = fields
        .iter()
        .map(|(name, value)| format!("\"{name}\":{value}"))
        .collect();
    format!("{{{}}}", fields.join(","))
}

fn text(value: &str) -> String {
    let value = value.replace(char::is_control, " ").replace('\\', "\\\\");
    format!("\"{}\"", value.replace('"', "\\\""))
}

fn maybe<T>(value: Option<T>, show: impl FnOnce(T) -> String) -> String {
    value.map_or_else(|| "null".to_owned(), show)
}

/// Free now, less what running commands may still ask for and what the rest of the computer keeps.
fn free_memory(all: &[Entry]) -> u64 {
    let Some(free) = os::computer_memory("MemAvailable") else {
        return u64::MAX;
    };
    let promised: u64 = all
        .iter()
        // An idle one may never go on, and then nobody would get its share.
        .filter(|seen| seen.holds_place())
        .filter_map(|seen| {
            Some(
                seen.memory?
                    .saturating_sub(os::group_memory(&seen.id).unwrap_or(0)),
            )
        })
        .sum();
    free.saturating_sub(promised + os::computer_memory("MemTotal").unwrap_or(0) / 15)
}

fn default_total() -> usize {
    let cores = thread::available_parallelism().map_or(4, usize::from);
    let gigabytes = os::computer_memory("MemTotal").unwrap_or(16 << 30) >> 30;
    (cores / 4).min(gigabytes as usize / 14).max(1)
}

/// Where the repository starts, and what a person calls the project. A worktree is named after the
/// repository it was made from.
fn project() -> (String, String) {
    let here = env::current_dir().unwrap_or_default();
    let folder = here
        .ancestors()
        .find(|folder| folder.join(".git").exists())
        .unwrap_or(&here);
    let link = fs::read_to_string(folder.join(".git")).unwrap_or_default();
    let main = link
        .trim()
        .strip_prefix("gitdir: ")
        .and_then(|path| path.split_once("/.git/"));
    let named = main.map_or(folder, |(main, _)| Path::new(main));
    let name = named.file_name().unwrap_or(named.as_os_str());
    (
        folder.to_string_lossy().into_owned(),
        name.to_string_lossy().into_owned(),
    )
}

/// Without the folders in front of a program or script, which hide what it is.
fn shown(word: &OsStr) -> String {
    let path = Path::new(word);
    let name = path.file_name().filter(|_| path.is_absolute());
    name.unwrap_or(word).to_string_lossy().into_owned()
}

fn private() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.mode(0o600);
    options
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

fn now() -> u64 {
    (now_nanos() / 1_000_000_000) as u64
}

fn ago(time: u64) -> String {
    match now().saturating_sub(time) {
        seconds @ 0..60 => format!("{seconds}s"),
        seconds @ 60..3600 => format!("{}m {}s", seconds / 60, seconds % 60),
        seconds => format!("{}h {}m", seconds / 3600, seconds % 3600 / 60),
    }
}
