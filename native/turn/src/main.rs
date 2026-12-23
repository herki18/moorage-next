//! `turn KIND -- COMMAND`: runs a heavy command once this computer has room for it.
//! No service: every command in line holds a lock on its own file, which the system frees however it
//! ends, and whoever looks next works out from those files who may start.

mod line;
mod os;

use line::{Answer, Line, Ticket};
use std::env;
use std::ffi::OsString;
use std::io::{self, Write};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Command, exit};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

const HELD: &str = "TURN_HELD";
const POLL: Duration = Duration::from_millis(300);
const REMIND: Duration = Duration::from_secs(30);

const HELP: &str = "\
turn KIND [--memory GB] -- COMMAND...
                     run COMMAND when this computer has room for another KIND. With --memory it
                     waits until that much is free, and may use no more
turn list [--json]   what runs, what waits and what ended last
turn stop ID         end one command, or take it out of the line
turn limit           show how many may run at once on this computer
turn limit KIND N    at most N of this kind; `none` for no limit of its own
turn limit total N   at most N heavy commands of any kind
turn off             commands run straight away, as if this program weren't here; `turn on` again

`limit`, `off` and `on` take --project NAME for one project only: the name of its main folder.
A project's own limit counts besides those of the computer.

KIND is any word: the project's script picks it. N may be 0 to hold new ones back.
A change counts from the next command that starts.
A command that does nothing for a minute lends its place to others until it goes on.";

/// For the person or agent who waits. Nobody may be reading any more, which must not end the command.
pub fn say(message: &str) {
    let _ = writeln!(io::stderr(), "turn: {message}");
}

fn main() {
    os::notice_children();
    let args: Vec<OsString> = env::args_os().skip(1).collect();
    let words: Vec<&str> = args.iter().map_while(|arg| arg.to_str()).collect();
    let split = args.iter().position(|arg| arg == "--");
    if let Some(at) = split.filter(|at| (1..=3).contains(at) && args.len() > at + 1) {
        if words.len() < at {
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
        if !is_kind(words[0]) {
            fail("a KIND is made of letters, digits and dashes, like `typecheck`");
        }
        exit(run(words[0], memory, &args[at + 1..]));
    }
    let line = Line::open().unwrap_or_else(|error| fail(&format!("can't open the line: {error}")));
    let (words, project) = match words[..] {
        [ref rest @ .., "--project", name] if is_project(name) => (rest, Some(name.to_owned())),
        ref all => (all, None),
    };
    let result = match *words {
        ["list"] => line.print(),
        ["list", "--json"] => line.print_json(),
        ["off"] => line.set_off(project, true),
        ["on"] => line.set_off(project, false),
        ["stop", id] => line.stop(id),
        ["limit"] => line.print_settings(),
        ["limit", kind, count] if is_kind(kind) => line.set_limit(project, kind, count),
        ["help" | "--help" | "-h"] => {
            println!("{HELP}");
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

fn is_project(name: &str) -> bool {
    !name.trim().is_empty() && name.trim() == name && !name.contains(char::is_control)
}

fn is_kind(word: &str) -> bool {
    !word.is_empty()
        && !["off", "on"].contains(&word)
        && !word.starts_with('-')
        && word
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn fail(message: &str) -> ! {
    say(message);
    exit(2);
}

fn run(kind: &str, memory: Option<u64>, command: &[OsString]) -> i32 {
    let line = match Line::open() {
        // Already inside a command that has a place: a second one could wait for the first for ever.
        Ok(line) if env::var(HELD).is_ok_and(|id| line.is_live(&id)) => run_directly(command),
        Ok(line) => line,
        Err(error) => {
            say(&format!(
                "running straight away, because the line can't be used here: {error}"
            ));
            run_directly(command)
        }
    };
    match wait_and_run(&line, kind, memory, command) {
        Ok(code) => code,
        Err(error) => {
            say(&format!(
                "running straight away, because the line failed: {error}"
            ));
            run_directly(command)
        }
    }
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

fn wait_and_run(
    line: &Line,
    kind: &str,
    memory: Option<u64>,
    command: &[OsString],
) -> io::Result<i32> {
    let mut ticket = line.join(kind, memory, command)?;
    let mut told: Option<Instant> = None;
    loop {
        match line.try_start(&mut ticket)? {
            Answer::Start => return Ok(run_in_place(line, ticket, memory, command)),
            Answer::Off => run_directly(command),
            Answer::Stopped => {
                say("taken out of the line by `turn stop`; the command did not run.");
                line.finish(ticket, 143, Some("taken out of the line"));
                return Ok(143);
            }
            Answer::Wait(why) => {
                if told.is_none_or(|at| at.elapsed() >= REMIND) {
                    told = Some(Instant::now());
                    say(&format!(
                        "waiting: {why}. Leave this running, it starts by itself."
                    ));
                }
            }
        }
        thread::sleep(POLL);
    }
}

fn run_in_place(line: &Line, mut ticket: Ticket, memory: Option<u64>, command: &[OsString]) -> i32 {
    let mut full = memory.map_or_else(Vec::new, |bytes| os::own_memory(ticket.id(), bytes));
    let has_group = !full.is_empty();
    if !has_group {
        line.without_group(&mut ticket);
    }
    full.extend(command.iter().cloned());
    let mut process = Command::new(&full[0]);
    process.args(&full[1..]).env(HELD, ticket.id());
    let child = match os::spawn(&mut process) {
        Ok(child) => child,
        Err(error) => {
            let code = cannot_start(command, &error);
            line.finish(ticket, code, Some("could not start"));
            return code;
        }
    };
    let (end, ended) = mpsc::channel();
    let (status, asked) = thread::scope(|scope| {
        let watcher = scope.spawn(|| line.look_after(&mut ticket, child.id(), ended));
        let status = os::wait(&child);
        drop(end);
        (status, watcher.join().unwrap_or(None))
    });
    let code = os::exit_code(status);
    let asked = asked.or_else(|| (!os::caught().is_empty()).then_some("ended from outside"));
    // It didn't end by itself, so what it started ends too. Otherwise it may leave something running.
    if asked.is_some() || status.signal().is_some() {
        os::end_rest();
    }
    let out_of_memory = has_group && code != 0 && os::ran_out_of_memory(ticket.id());
    if out_of_memory {
        let limit = memory.unwrap_or(0) >> 30;
        say(&format!(
            "this command was ended because memory ran out. It may use {limit} GB."
        ));
    }
    line.finish(
        ticket,
        code,
        asked.or(out_of_memory.then_some("ran out of memory")),
    );
    code
}
