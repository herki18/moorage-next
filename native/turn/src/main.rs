//! `turn KIND -- COMMAND`: runs a heavy command once this computer has room for it.
//! No service: `line` explains how commands find out whose turn it is, `os` how one is held to its
//! memory and ended as a whole.

mod line;
mod os;
mod program;

use line::{Answer, Line, Reason, Ticket, Used};
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::io::{self, Write};
use std::process::{Command, exit};
use std::sync::Once;
use std::time::{Duration, Instant};
use std::{env, thread};
#[cfg(unix)]
use std::{
    io::{BufRead, BufReader},
    os::fd::{AsRawFd, FromRawFd, RawFd},
};

const HELD: &str = "TURN_HELD";
#[cfg(unix)]
const GUARD: &str = "__guard";
/// Everyone who waits reads the files of the whole line each time, so a long line must not look often.
const POLL: Duration = Duration::from_secs(1);
/// Agents' programs show nothing for a long wait otherwise, and one of them gives up after 30 min.
const REMIND: Duration = Duration::from_secs(600);
/// How often new numbers in a reason are written down: everyone who shows the line reads them.
const NEW_NUMBERS: Duration = Duration::from_secs(5);
/// On Linux, Claude ends everything 0.4 s after it has asked. On Windows only the system asks, when
/// its window is closed, and ends everything after 5 s.
const ASKED_FROM_OUTSIDE: Duration = Duration::from_millis(if cfg!(windows) { 4000 } else { 200 });
/// For what a command leaves running when it ends by itself.
const LEFTOVERS: Duration = Duration::from_secs(1);
const ASKED_BY_OWNER: Duration = Duration::from_secs(2);

/// Programs the first three would leave running are shared with other projects. The last one keeps
/// the stand-ins of the older build queue from sending the command there as well.
const FOR_COMMANDS: [(&str, &str); 4] = [
    ("MSBUILDDISABLENODEREUSE", "1"),
    ("UseSharedCompilation", "false"),
    ("DOTNET_CLI_USE_MSBUILD_SERVER", "0"),
    ("MOORAGE_BUILD_INSIDE", "1"),
];

const HELP: &str = "\
turn KIND [--memory GB] -- COMMAND...
                     run COMMAND when this computer has room for another KIND. With --memory it
                     also waits until that much is free, and may use no more
turn list [--json]   what runs and what waits, and why
turn stop ID         end one command, or take it out of the line
turn off             new commands stop waiting; `turn on` again. TURN_OFF=1 does it for one command

KIND is any word: the project's script picks it. Best put `turn` into the project's own scripts.
Waiting counts towards a time limit: run a long one in the background with the longest limit you
have, and don't start it a second time. A waiting command that is cut off keeps its place for ten
minutes for the same command from the same folder.";

#[cfg(unix)]
const HELP_END: &str = "\
When a command ends, everything it started ends too. One that is asked to end with SIGTERM gets
0.2 s for it. One that does nothing for a minute lends its
place to others until it goes on. `systemd-run` inside a command escapes its memory limit.";
#[cfg(windows)]
const HELP_END: &str = "\
When a command ends, everything it started ends too, a second later at the latest. One that does
nothing for a minute lends its place to others until it goes on. What Windows itself starts for a
command, such as WSL or Python from the Microsoft Store, escapes its memory limit and this end.
The limit counts what programs reserve, also when they don't use it. .NET sees it and keeps its own
data below three quarters of it.";

/// For the person or agent who waits. Nobody may be reading any more, which must not end the command.
pub fn say(message: &str) {
    let _ = writeln!(io::stderr(), "turn: {message}");
}

pub fn say_once(message: &str) {
    static SAID: Once = Once::new();
    SAID.call_once(|| say(message));
}

fn fail(message: &str) -> ! {
    say(message);
    exit(2);
}

fn main() {
    os::notice_children();
    let args: Vec<OsString> = env::args_os().skip(1).collect();
    #[cfg(unix)]
    if args.first().is_some_and(|arg| arg == GUARD) {
        exit(guard(&args[1..]));
    }
    let words: Vec<&str> = args.iter().map_while(|arg| arg.to_str()).collect();
    let split = args.iter().position(|arg| arg == "--");
    if let Some(at) = split.filter(|at| (1..=3).contains(at) && args.len() > at + 1) {
        if words.len() < at || !is_kind(words[0]) {
            fail("a KIND is made of letters, digits and dashes, like `typecheck`");
        }
        let memory = match words[1..at] {
            [] => None,
            ["--memory", gb] => match gb.parse::<u64>() {
                Ok(gb @ 1..=65536) => Some(gb << 30),
                _ => fail("--memory takes a whole number of GB"),
            },
            _ => fail("before the `--` comes a KIND, and maybe --memory GB"),
        };
        exit(run(words[0], memory, &args[at + 1..]));
    }
    os::end_with_reader();
    let line = Line::open().unwrap_or_else(|error| fail(&format!("can't open the line: {error}")));
    let result = match words[..] {
        ["list"] => line.print(),
        ["list", "--json"] => line.print_json(),
        ["stop", id] => line.stop(id),
        ["off"] => line.set_off(true),
        ["on"] => line.set_off(false),
        ["help" | "--help" | "-h"] => {
            println!("{HELP}\n{HELP_END}\n\n{}", line.notes());
            Ok(())
        }
        _ => {
            eprintln!("{HELP}\n{HELP_END}");
            exit(2);
        }
    };
    if let Err(error) = result {
        fail(&error.to_string());
    }
}

fn is_kind(word: &str) -> bool {
    !word.is_empty()
        && !word.starts_with('-')
        && word
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn run(kind: &str, memory: Option<u64>, command: &[OsString]) -> i32 {
    let join = || -> io::Result<(Line, Ticket)> {
        let line = Line::open()?;
        let inside = env::var(HELD).ok().and_then(|id| line.live(id));
        if inside.is_some() && memory.is_none() {
            // It has the place and the group of the command around it.
            exit(cannot_start(command, &os::replace_by(command)));
        }
        let is_off = line.is_off() || env::var_os("TURN_OFF").is_some_and(|value| value == "1");
        // A person at a terminal doesn't wait. What they start counts for the others.
        let is_person =
            env::var_os("T3CODE_THREAD_ID").is_none() && io::IsTerminal::is_terminal(&io::stderr());
        let ticket = line.join(kind, memory, command, inside, is_off || is_person)?;
        Ok((line, ticket))
    };
    match join() {
        Ok((line, ticket)) => wait_and_run(&line, ticket, command),
        Err(error) => {
            say(&format!(
                "not waiting for a turn, because the line can't be used here: {error}"
            ));
            run_in_place(None, Ticket::alone(kind, memory, command), command)
        }
    }
}

fn cannot_start(command: &[OsString], error: &io::Error) -> i32 {
    say(&format!("can't run {}: {error}", command[0].display()));
    if error.kind() == io::ErrorKind::NotFound {
        127
    } else {
        126
    }
}

fn wait_and_run(line: &Line, mut ticket: Ticket, command: &[OsString]) -> i32 {
    let parent = os::parent();
    let mut told: Option<(Instant, Option<Reason>)> = None;
    let mut written: Option<(Instant, Reason)> = None;
    loop {
        let why = match line.try_start(&mut ticket) {
            Ok(Answer::Start) => return run_in_place(Some(line), ticket, command),
            Ok(Answer::Stopped) => {
                say("taken out of the line by `turn stop`; the command did not run.");
                line.finish(ticket, 143, "removed", &Used::default());
                return 143;
            }
            Ok(Answer::Wait(why)) => Some(why),
            Ok(Answer::Again) => {
                thread::sleep(POLL);
                continue;
            }
            // Everyone who waits would start at once otherwise.
            Err(error) => {
                say_once(&format!(
                    "still waiting, but the line can't be read: {error}"
                ));
                None
            }
        };
        if let Some(why) = &why
            && written.as_ref().is_none_or(|(at, old)| {
                !is_same_code(Some(old), Some(why)) || at.elapsed() > NEW_NUMBERS
            })
        {
            if ticket.entry.set_why(why) {
                // Only for show: the command waits all the same.
                let _ = line.write(&ticket.entry);
            }
            written = Some((Instant::now(), why.clone()));
        }
        let reason = why.as_ref().map_or(String::new(), |why| format!(": {why}"));
        match &told {
            None => {
                say(&format!(
                    "waiting for its turn{reason}. It starts by itself, so leave it running and \
                     don't start it again. Waiting counts towards a time limit."
                ));
                told = Some((Instant::now(), why));
            }
            // The numbers in a reason change all the time.
            Some((at, old))
                if !is_same_code(old.as_ref(), why.as_ref()) || at.elapsed() > REMIND =>
            {
                say(&format!("still waiting{reason}."));
                told = Some((Instant::now(), why));
            }
            _ => {}
        }
        thread::sleep(POLL);
        // Whoever wanted the result was killed. The place is kept, should they ask again.
        if os::is_abandoned(&parent) {
            return 143;
        }
    }
}

fn is_same_code(one: Option<&Reason>, other: Option<&Reason>) -> bool {
    one.map(std::mem::discriminant) == other.map(std::mem::discriminant)
}

/// How a command went. On Linux the guard tells `turn`, one line each.
#[derive(Serialize, Deserialize)]
#[cfg_attr(windows, allow(dead_code))]
enum Report {
    Started {
        pid: u32,
    },
    Failed {
        code: i32,
    },
    Ended {
        code: i32,
        peak: Option<u64>,
        processor: Option<u64>,
        out_of_memory: bool,
    },
}

fn say_ended(left: &[String]) {
    if !left.is_empty() {
        say(&format!(
            "ended what this command left running, as it does with everything it started: {}",
            left.join(", ")
        ));
    }
}

/// Runs around the command, in the group made for it if there is one.
#[cfg(unix)]
fn guard(args: &[OsString]) -> i32 {
    let number = |at: usize| {
        args.get(at)
            .and_then(|arg| arg.to_str()?.parse::<i32>().ok())
            .unwrap_or(-1)
    };
    let (fd, group, turn): (RawFd, i32, i32) = (number(0), number(1), number(2));
    // SAFETY: `turn` handed this descriptor over for this program alone.
    let mut pipe = unsafe { std::fs::File::from_raw_fd(fd) };
    let mut tell = |report: &Report| {
        let text = serde_json::to_string(report).unwrap_or_default();
        let _ = writeln!(pipe, "{text}");
    };
    let expected = args.get(3).and_then(|arg| arg.to_str()).unwrap_or("");
    let own = os::confirm_group(expected);
    let own = own.as_deref();
    let command = &args[4..];
    let mut process = Command::new(&command[0]);
    process.args(&command[1..]);
    let child = match os::guard(&mut process, fd, group, turn as u32, own) {
        Ok(child) => child,
        Err(error) => {
            let code = cannot_start(command, &error);
            tell(&Report::Failed { code });
            return code;
        }
    };
    tell(&Report::Started { pid: child.id() });
    let code = os::exit_code(os::wait(&child));
    let totals = own.and_then(os::group_totals);
    tell(&Report::Ended {
        code,
        peak: totals.map(|(peak, ..)| peak),
        processor: totals.map(|(_, processor, _)| processor),
        out_of_memory: totals.is_some_and(|(.., kills)| kills > 0),
    });
    say_ended(&os::end_leftovers(LEFTOVERS, own));
    code
}

/// `line` is None for a command that couldn't stand in line. It keeps its memory limit.
fn run_in_place(line: Option<&Line>, mut ticket: Ticket, command: &[OsString]) -> i32 {
    os::catch_signals();
    let (group, front) = os::new_group(&ticket.entry.id, ticket.entry.asks).unzip();
    let mut watch = Watch {
        line,
        ticket: &mut ticket,
        how: None,
        end_at: None,
        pending: Vec::new(),
        work: 0,
        quiet_since: line::now(),
        looked: Instant::now(),
        looks: 0,
        used: Used::default(),
    };
    // Known before it exists: should this program be killed now, the next one still finds it.
    watch.set_group(group.clone());
    let mut outcome = match front {
        Some(front) => watch.run(front, command),
        None => Outcome::Refused,
    };
    // Only when the system itself said no. A command that was killed while starting must not run.
    if matches!(outcome, Outcome::Refused) {
        if watch.ticket.entry.asks.is_some() {
            say(&format!(
                "running without its memory limit: {}.",
                os::NO_GROUP
            ));
        }
        watch.set_group(None);
        outcome = watch.run(os::Front::default(), command);
    }
    let (how, seen) = (watch.how, watch.used);
    if let Some(group) = &group {
        os::end_group(group);
        if matches!(outcome, Outcome::Killed) {
            os::forget_group(group);
        }
    }
    let (code, how, used) = match outcome {
        Outcome::Reported(Report::Ended {
            code,
            peak,
            processor,
            out_of_memory,
        }) => {
            if out_of_memory {
                let asks = ticket.entry.asks;
                let asked = asks.map(|bytes| format!(" It may use {}.", line::gigabytes(bytes)));
                say(&format!(
                    "{}{}",
                    os::OUT_OF_MEMORY,
                    asked.unwrap_or_default()
                ));
            }
            let own = match (code, out_of_memory) {
                (0, _) => "ok",
                (_, true) => "out-of-memory",
                _ => "failed",
            };
            (
                code,
                how.unwrap_or(own),
                Used {
                    out_of_memory,
                    peak,
                    processor,
                },
            )
        }
        Outcome::Reported(Report::Failed { code }) => (code, "not-started", Used::default()),
        _ => (
            if how.is_some() { 143 } else { 137 },
            how.unwrap_or("killed"),
            seen,
        ),
    };
    if let Some(line) = line {
        line.finish(ticket, code, how, &used);
    }
    code
}

#[cfg_attr(windows, allow(dead_code))]
enum Outcome {
    Reported(Report),
    /// Killed together with its guard, or before it could start.
    Killed,
    /// The system made no group, and nothing was started.
    Refused,
}

/// Stays with a command from its start to its end.
struct Watch<'a> {
    line: Option<&'a Line>,
    ticket: &'a mut Ticket,
    /// Set when it was ended from outside.
    how: Option<&'static str>,
    end_at: Option<Instant>,
    /// Signals for a command that doesn't run yet.
    pending: Vec<i32>,
    work: u64,
    quiet_since: u64,
    looked: Instant,
    looks: u32,
    /// Read along the way, for a command that ends together with its guard.
    used: Used,
}

impl Watch<'_> {
    fn set_group(&mut self, group: Option<String>) {
        self.ticket.entry.group = group;
        self.write();
    }

    fn write(&self) {
        // Others see an old state for a while then. The command goes on.
        let _ = self.line.map(|line| line.write(&self.ticket.entry));
    }

    fn run(&mut self, front: os::Front, command: &[OsString]) -> Outcome {
        self.start(front, command).unwrap_or_else(|error| {
            say(&format!("can't start the command: {error}"));
            Outcome::Reported(Report::Failed { code: 126 })
        })
    }

    /// For the command and everything in it.
    fn set_environment(&self, process: &mut Command) {
        process.env(HELD, &self.ticket.entry.id);
        for (name, value) in FOR_COMMANDS {
            if env::var_os(name).is_none() {
                process.env(name, value);
            }
        }
    }

    #[cfg(windows)]
    fn start(&mut self, front: os::Front, command: &[OsString]) -> io::Result<Outcome> {
        let failed = |error| {
            let code = cannot_start(command, &error);
            Ok(Outcome::Reported(Report::Failed { code }))
        };
        let mut process = match os::find(command) {
            Ok(process) => process,
            Err(error) => return failed(error),
        };
        self.set_environment(&mut process);
        // What was typed until now reaches no command by itself.
        self.look(None);
        let mut running = match os::start(&mut process, front) {
            Ok(Some(running)) => running,
            Ok(None) => return Ok(Outcome::Refused),
            Err(error) => return failed(error),
        };
        let code = loop {
            if let Some(code) = running.result(Duration::from_millis(50))? {
                break code;
            }
            self.look(Some(running.id()));
        };
        self.look(None);
        let totals = running.totals();
        say_ended(&running.end_leftovers(LEFTOVERS));
        Ok(Outcome::Reported(Report::Ended {
            code,
            peak: totals.map(|(peak, ..)| peak),
            processor: totals.map(|(_, processor, _)| processor),
            out_of_memory: totals.is_some_and(|(.., was_refused)| was_refused),
        }))
    }

    #[cfg(unix)]
    fn start(&mut self, front: os::Front, command: &[OsString]) -> io::Result<Outcome> {
        let (reader, writer) = io::pipe()?;
        let has_front = !front.is_empty();
        let mut words = front;
        // Not its path: an update may have put another `turn` there while this one waited.
        words.push(format!("/proc/{}/exe", std::process::id()).into());
        words.push(GUARD.into());
        for number in [
            writer.as_raw_fd(),
            os::process_group(),
            std::process::id() as i32,
        ] {
            words.push(number.to_string().into());
        }
        words.push(self.ticket.entry.group.clone().unwrap_or_default().into());
        words.extend(command.iter().cloned());
        let mut process = Command::new(&words[0]);
        process.args(&words[1..]);
        self.set_environment(&mut process);
        if has_front {
            process.env("XDG_RUNTIME_DIR", os::runtime_folder());
        }
        os::hand_over(&mut process, writer.as_raw_fd());
        let mut child = match process.spawn() {
            Ok(child) => child,
            Err(_) if has_front => return Ok(Outcome::Refused),
            Err(error) => return Err(error),
        };
        drop(writer);
        let mut reader = BufReader::new(reader);
        let mut pid = None;
        let mut was_started = false;
        let mut outcome = None;
        let mut text = String::new();
        loop {
            if os::is_readable(reader.get_ref(), Duration::from_millis(50)) {
                text.clear();
                if reader.read_line(&mut text)? == 0 {
                    break;
                }
                // Two short lines may have come at once.
                loop {
                    match serde_json::from_str(&text) {
                        Ok(Report::Started { pid: own }) => {
                            pid = Some(own);
                            was_started = true;
                        }
                        Ok(end) => {
                            outcome = Some(end);
                            pid = None;
                        }
                        Err(_) => {}
                    }
                    if !reader.buffer().contains(&b'\n') {
                        break;
                    }
                    text.clear();
                    reader.read_line(&mut text)?;
                }
            }
            self.look(pid);
        }
        let status = child.wait()?;
        // What arrived in the last moment counts too. The command is gone, and its number with it.
        self.look(None);
        Ok(match outcome {
            Some(report) => Outcome::Reported(report),
            None if has_front && !was_started && self.how.is_none() && status.code().is_some() => {
                Outcome::Refused
            }
            None => Outcome::Killed,
        })
    }

    fn look(&mut self, pid: Option<u32>) {
        let group = self.ticket.entry.group.clone();
        let (sent, typed) = os::caught();
        self.pending.extend(&sent);
        // One typed before the command ran didn't reach it.
        self.pending.extend(typed.iter().filter(|_| pid.is_none()));
        if let Some(pid) = pid {
            for signal in self.pending.drain(..) {
                os::send(pid, signal);
            }
        }
        if sent
            .iter()
            .any(|signal| matches!(*signal, os::SIGTERM | os::SIGHUP))
            && self.how.is_none()
        {
            self.how = Some("ended-from-outside");
            self.end_at = Some(Instant::now() + ASKED_FROM_OUTSIDE);
        }
        if self.how.is_none() && self.line.is_some_and(|line| line.is_stopped(self.ticket)) {
            say("ended by `turn stop`.");
            self.how = Some("stopped");
            self.end_at = Some(Instant::now() + ASKED_BY_OWNER);
            match (&group, pid) {
                (Some(group), _) => os::signal_group(group, os::SIGTERM),
                (None, Some(pid)) => os::send(pid, os::SIGTERM),
                _ => {}
            }
        }
        if self.end_at.is_some_and(|at| Instant::now() > at) {
            self.measure(&group);
            match (&group, pid) {
                (Some(group), _) => os::signal_group(group, os::SIGKILL),
                (None, Some(pid)) => os::send(pid, os::SIGKILL),
                _ => {}
            }
        }
        if self.looked.elapsed() < Duration::from_secs(1) {
            return;
        }
        self.looked = Instant::now();
        self.measure(&group);
        // Should that fail, others don't see this command for a while. It goes on.
        let _ = self.line.map(|line| line.keep(self.ticket));
        self.looks += 1;
        if self.looks.is_multiple_of(5) {
            self.line.inspect(|line| line.note_cut_off());
        }
        let Some((work, waits)) = group.as_deref().and_then(os::group_work) else {
            return;
        };
        // Less than 1% of a processor is only housekeeping.
        if waits || work.saturating_sub(self.work) > 10 {
            self.quiet_since = line::now();
        }
        self.work = work;
        let lend_after = env::var("TURN_IDLE_SECONDS")
            .ok()
            .and_then(|value| value.parse().ok());
        let is_idle = line::now().saturating_sub(self.quiet_since) >= lend_after.unwrap_or(60);
        if is_idle != self.ticket.entry.idle.is_some() {
            self.ticket.entry.idle = is_idle.then_some(self.quiet_since);
            self.write();
        }
    }

    fn measure(&mut self, group: &Option<String>) {
        if let Some((peak, processor, _)) = group.as_deref().and_then(os::group_totals) {
            self.used.peak = Some(peak);
            self.used.processor = Some(processor);
        }
    }
}
