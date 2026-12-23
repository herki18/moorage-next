//! `turn KIND -- COMMAND`: runs a heavy command once this computer has room for it.
//! No service: `line` explains how commands find out whose turn it is, `os` how one is held to its
//! memory and ended as a whole.

mod line;
mod os;

use line::{Answer, Line, Reason, Ticket, Used};
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::io::{self, BufRead, BufReader, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::process::CommandExt;
use std::process::{Command, exit};
use std::sync::Once;
use std::time::{Duration, Instant};
use std::{env, thread};

const HELD: &str = "TURN_HELD";
const GUARD: &str = "__guard";
const POLL: Duration = Duration::from_millis(300);
/// Agents' programs show nothing for a long wait otherwise, and one of them gives up after 30 min.
const REMIND: Duration = Duration::from_secs(600);
/// Claude ends everything 0.4 s after it has asked.
const ASKED_FROM_OUTSIDE: Duration = Duration::from_millis(200);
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
minutes for the same command from the same folder.
When a command ends, everything it started ends too. One that does nothing for a minute lends its
place to others until it goes on. `systemd-run` inside a command escapes its memory limit.";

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
    let line = Line::open().unwrap_or_else(|error| fail(&format!("can't open the line: {error}")));
    let result = match words[..] {
        ["list"] => line.print(),
        ["list", "--json"] => line.print_json(),
        ["stop", id] => line.stop(id),
        ["off"] => line.set_off(true),
        ["on"] => line.set_off(false),
        ["help" | "--help" | "-h"] => {
            println!("{HELP}\n\n{}", line.notes());
            Ok(())
        }
        _ => {
            eprintln!("{HELP}");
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
    let run = || -> io::Result<i32> {
        let line = Line::open()?;
        let is_inside = env::var(HELD).is_ok_and(|id| line.is_live(&id));
        if is_inside && memory.is_none() {
            // It has the place and the group of the command around it.
            run_directly(command);
        }
        let is_off = line.is_off() || env::var_os("TURN_OFF").is_some_and(|value| value == "1");
        // A person at a terminal doesn't wait. What they start counts for the others.
        let is_person =
            env::var_os("T3CODE_THREAD_ID").is_none() && io::IsTerminal::is_terminal(&io::stderr());
        let ticket = line.join(kind, memory, command, is_inside, is_off || is_person)?;
        wait_and_run(&line, ticket, command)
    };
    run().unwrap_or_else(|error| {
        say(&format!(
            "running straight away, because the line can't be used here: {error}"
        ));
        run_directly(command)
    })
}

fn run_directly(command: &[OsString]) -> ! {
    let error = Command::new(&command[0]).args(&command[1..]).exec();
    exit(cannot_start(command, &error));
}

fn cannot_start(command: &[OsString], error: &io::Error) -> i32 {
    say(&format!("can't run {}: {error}", command[0].display()));
    if error.kind() == io::ErrorKind::NotFound {
        127
    } else {
        126
    }
}

fn wait_and_run(line: &Line, mut ticket: Ticket, command: &[OsString]) -> io::Result<i32> {
    let mut told: Option<(Instant, Reason)> = None;
    loop {
        match line.try_start(&mut ticket)? {
            Answer::Start => return run_in_place(line, ticket, command),
            Answer::Stopped => {
                say("taken out of the line by `turn stop`; the command did not run.");
                line.finish(ticket, 143, "removed", &Used::default());
                return Ok(143);
            }
            Answer::Wait(why) => match &told {
                None => {
                    say(&format!(
                        "waiting for its turn: {why}. It starts by itself, so leave it running and \
                         don't start it again. Waiting counts towards a time limit."
                    ));
                    told = Some((Instant::now(), why));
                }
                // The numbers in a reason change all the time.
                Some((at, old))
                    if std::mem::discriminant(old) != std::mem::discriminant(&why)
                        || at.elapsed() > REMIND =>
                {
                    say(&format!("still waiting: {why}."));
                    told = Some((Instant::now(), why));
                }
                _ => {}
            },
        }
        thread::sleep(POLL);
    }
}

/// What the guard tells `turn`, one line each.
#[derive(Serialize, Deserialize)]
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

/// Runs around the command, in the group made for it if there is one.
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
    os::end_leftovers(LEFTOVERS, own);
    code
}

fn run_in_place(line: &Line, mut ticket: Ticket, command: &[OsString]) -> io::Result<i32> {
    os::catch_signals();
    let (group, front) = os::new_group(&ticket.entry.id, ticket.entry.asks).unzip();
    // Known before it exists: should this program be killed now, the next one still finds it.
    line.set_group(&mut ticket, group.clone())?;
    let mut watch = Watch {
        line,
        ticket: &mut ticket,
        how: None,
        end_at: None,
        work: 0,
        quiet_since: line::now(),
        looked: Instant::now(),
        used: Used::default(),
    };
    let mut outcome = watch.run(front.unwrap_or_default(), command)?;
    // Only when systemd itself said no. A command that was killed while starting must not run.
    if matches!(outcome, Outcome::Refused) {
        say(
            "running without a group of its own, so without a memory limit: systemd can't make one.",
        );
        watch.line.set_group(watch.ticket, None)?;
        outcome = watch.run(Vec::new(), command)?;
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
            let ran_out = out_of_memory && code != 0;
            if ran_out {
                let asked = ticket
                    .entry
                    .asks
                    .map(|bytes| format!(" It may use {}.", line::gigabytes(bytes)));
                say(&format!(
                    "a program in this command was ended because memory ran out.{}",
                    asked.unwrap_or_default()
                ));
            }
            let own = if ran_out {
                "out-of-memory"
            } else if code == 0 {
                "ok"
            } else {
                "failed"
            };
            (code, how.unwrap_or(own), Used { peak, processor })
        }
        Outcome::Reported(Report::Failed { code }) => (code, "not-started", Used::default()),
        _ => (
            if how.is_some() { 143 } else { 137 },
            how.unwrap_or("killed"),
            seen,
        ),
    };
    line.finish(ticket, code, how, &used);
    Ok(code)
}

enum Outcome {
    Reported(Report),
    /// Killed together with its guard, or before it could start.
    Killed,
    /// systemd made no group, and nothing was started.
    Refused,
}

/// Stays with a command from its start to its end.
struct Watch<'a> {
    line: &'a Line,
    ticket: &'a mut Ticket,
    /// Set when it was ended from outside.
    how: Option<&'static str>,
    end_at: Option<Instant>,
    work: u64,
    quiet_since: u64,
    looked: Instant,
    /// Read along the way, for a command that ends together with its guard.
    used: Used,
}

impl Watch<'_> {
    fn run(&mut self, front: Vec<OsString>, command: &[OsString]) -> io::Result<Outcome> {
        let (reader, writer) = io::pipe()?;
        let has_front = !front.is_empty();
        let mut words = front;
        words.push(env::current_exe()?.into());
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
        process.args(&words[1..]).env(HELD, &self.ticket.entry.id);
        for (name, value) in FOR_COMMANDS {
            if env::var_os(name).is_none() {
                process.env(name, value);
            }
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
        for signal in os::caught() {
            if let Some(pid) = pid {
                os::send(pid, signal);
            }
            if matches!(signal, os::SIGTERM | os::SIGHUP) && self.how.is_none() {
                self.how = Some("ended-from-outside");
                self.end_at = Some(Instant::now() + ASKED_FROM_OUTSIDE);
            }
        }
        if self.how.is_none() && self.line.is_stopped(self.ticket) {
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
            let _ = self.line.write(&self.ticket.entry);
        }
    }

    fn measure(&mut self, group: &Option<String>) {
        if let Some((peak, processor, _)) = group.as_deref().and_then(os::group_totals) {
            self.used = Used {
                peak: Some(peak),
                processor: Some(processor),
            };
        }
    }
}
