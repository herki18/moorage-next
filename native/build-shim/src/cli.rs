//! `t3-build-service`: the commands people and agents type. The queue's own commands are the
//! service program's; the ones here have to start fast, so they live in this small binary.

use std::ffi::OsString;
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::symlink;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, exit};

use crate::rules::{self, HeavyArgs, Lookup, Rule};
use crate::{
    Action, Caller, QueueRequest, classify_command, find_real_tools_in_dirs, is_executable_file,
    path_dirs, queue_mode, queue_or_run, stop_own_build,
};

const GUIDE: &str = include_str!("guide.txt");

const USAGE: &str = "\
t3-build-service run [--memory <GB>] [--name <text>] [--lock] -- <command...>
t3-build-service add <program> [--heavy a,b | --light a,b] [--memory <GB>] [--lock]
t3-build-service remove <program>
t3-build-service list
t3-build-service explain -- <command...>
t3-build-service status
t3-build-service stop <number>
t3-build-service guide
t3-build-service queue on | off | pause | drain | resume";

fn fail(message: &str) -> ! {
    eprintln!("[builds] {message}");
    exit(2)
}

struct Options {
    memory_bytes: Option<u64>,
    name: Option<String>,
    lock: bool,
    heavy: Option<Vec<String>>,
    light: Option<Vec<String>>,
    rest: Vec<String>,
}

/// Options end at `--` or at the first word that isn't one, so a command's own flags are never read here.
fn parse_options(args: &[String], allowed: &[&str], options_after_word: bool) -> Options {
    let mut options = Options {
        memory_bytes: None,
        name: None,
        lock: false,
        heavy: None,
        light: None,
        rest: Vec::new(),
    };
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--" {
            options.rest.extend_from_slice(&args[i + 1..]);
            break;
        }
        if !arg.starts_with("--") {
            if !options_after_word {
                options.rest.extend_from_slice(&args[i..]);
                break;
            }
            options.rest.push(arg.to_string());
            i += 1;
            continue;
        }
        let (flag, inline) = match arg.split_once('=') {
            Some((flag, value)) => (flag, Some(value.to_string())),
            None => (arg, None),
        };
        if !allowed.contains(&flag) {
            fail(&format!("unknown option {flag}.\n{USAGE}"));
        }
        if flag == "--lock" {
            options.lock = true;
            i += 1;
            continue;
        }
        let value = inline.clone().or_else(|| args.get(i + 1).cloned());
        let Some(value) = value else {
            fail(&format!("{flag} needs a value."))
        };
        i += if inline.is_some() { 1 } else { 2 };
        match flag {
            "--memory" => {
                options.memory_bytes =
                    Some(rules::parse_memory(&value).unwrap_or_else(|why| fail(&why)));
            }
            "--name" => options.name = Some(value.split_whitespace().collect::<Vec<_>>().join(" ")),
            "--heavy" => {
                options.heavy = Some(rules::parse_words(&value).unwrap_or_else(|why| fail(&why)))
            }
            _ => options.light = Some(rules::parse_words(&value).unwrap_or_else(|why| fail(&why))),
        }
    }
    options
}

fn rules_path_or_fail(caller: &Caller) -> PathBuf {
    caller
        .rules_path()
        .unwrap_or_else(|| fail("there is no home folder to keep the list of programs in."))
}

/// The folder with the stand-ins, `bin` beside this program.
fn stand_in_dir(caller: &Caller) -> PathBuf {
    let dir = caller.own.parent().unwrap_or(Path::new("/")).join("bin");
    if !dir.is_dir() {
        fail(&format!(
            "the build queue isn't set up here: {} doesn't exist.",
            dir.display()
        ));
    }
    dir
}

fn is_stand_in(link: &Path, caller: &Caller) -> bool {
    fs::symlink_metadata(link).is_ok_and(|meta| meta.file_type().is_symlink())
        && fs::canonicalize(link).ok() == fs::canonicalize(&caller.own).ok()
}

/// Returns an error when something else already has the name.
fn put_link(dir: &Path, name: &str, target: &Path) -> io::Result<()> {
    let link = dir.join(name);
    if fs::symlink_metadata(&link).is_ok_and(|meta| meta.is_dir()) {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "a folder is in the way",
        ));
    }
    let temporary = dir.join(format!(".{name}.{}", std::process::id()));
    let _ = fs::remove_file(&temporary);
    symlink(target, &temporary)?;
    fs::rename(&temporary, &link)
}

fn run(caller: &Caller, args: &[String], raw: &[OsString]) -> ! {
    let options = parse_options(args, &["--memory", "--name", "--lock"], false);
    let Some((program, program_args)) = options.rest.split_first() else {
        fail(&format!("run needs a command.\n{USAGE}"));
    };
    let tool = Path::new(program).file_name().map_or_else(
        || program.clone(),
        |name| name.to_string_lossy().into_owned(),
    );
    // Typed as a path it is that file, unless that file is a stand-in.
    let raw_command = &raw[raw.len() - options.rest.len()..];
    let raw_args = &raw_command[1..];
    let typed = PathBuf::from(&raw_command[0]);
    let as_path = (program.contains('/') && is_executable_file(&typed).is_some())
        .then(|| caller.cwd.join(&typed))
        .filter(|path| fs::canonicalize(path).ok() != fs::canonicalize(&caller.own).ok());
    let real = match as_path {
        Some(path) => Some(path),
        None if program.contains('/') && is_executable_file(&typed).is_none() => None,
        None => caller.real_tool(&tool),
    };
    let Some(real) = real else {
        eprintln!("[builds] {program} is not installed, or not on PATH.");
        exit(127)
    };
    let request = QueueRequest {
        tool: &tool,
        real: &real,
        args: program_args,
        minimum_estimate: options.memory_bytes,
        first_estimate: None,
        name: options.name.as_deref().filter(|name| !name.is_empty()),
        lock_folder: options.lock,
    };
    if caller.inside {
        caller.run_real(&real, raw_args);
    }
    queue_or_run(caller, &request, raw_args)
}

/// Printed whole, so a file that keeps growing must not bury the guide.
const MAX_NOTES_CHARS: usize = 6000;

/// The text that is true everywhere, then what people and agents noted about this computer.
fn guide(caller: &Caller) {
    let mut text = GUIDE.to_string();
    if let Some(rules) = caller.rules_path() {
        let path = rules.with_file_name("notes.md");
        text.push_str(&format!(
            "\nNOTES FOR THIS COMPUTER ({})\n{}\n",
            path.display(),
            notes(&path)
        ));
    }
    // In one piece and without complaint, for `guide | head`.
    let _ = io::stdout().write_all(text.as_bytes());
}

fn notes(path: &Path) -> String {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return "None yet.".to_string(),
        Err(error) => return format!("They can't be read ({error})."),
    };
    let text = String::from_utf8_lossy(&bytes);
    let text = text.trim();
    if text.is_empty() {
        return "None yet.".to_string();
    }
    let written = "Written by people and agents here, so check a line before you rely on it.";
    match text.char_indices().nth(MAX_NOTES_CHARS) {
        None => format!("{written}\n{text}"),
        Some((end, _)) => format!(
            "{written}\n{}\n[cut off: the file is too long, please shorten it]",
            &text[..end]
        ),
    }
}

fn describe(rule: &Rule) -> String {
    let mut parts = vec![match &rule.args {
        HeavyArgs::All => "always waits".to_string(),
        HeavyArgs::Only(words) => format!("waits for: {}", words.join(", ")),
        HeavyArgs::AllExcept(words) => format!("waits, except for: {}", words.join(", ")),
    }];
    if let Some(bytes) = rule.memory_bytes {
        parts.push(format!("first guess {} GB", rules::format_gb(bytes)));
    }
    if rule.lock_folder {
        parts.push("one at a time per checkout".to_string());
    }
    parts.join("; ")
}

fn add(caller: &Caller, args: &[String]) {
    let options = parse_options(args, &["--memory", "--heavy", "--light", "--lock"], true);
    let [program] = options.rest.as_slice() else {
        fail(&format!("add needs one program name.\n{USAGE}"));
    };
    if options.heavy.is_some() && options.light.is_some() {
        fail("give --heavy or --light, not both.");
    }
    let real = if program.contains('/') {
        None
    } else {
        caller.real_tool(program)
    };
    if let Some(why) = rules::refusal(program, real.as_deref()) {
        fail(&format!("not added: {why}"));
    }
    if real.is_none() {
        fail(&format!(
            "not added: {program} is not on PATH here, so nobody types it by name. Use: t3-build-service run -- <command>"
        ));
    }
    let dir = stand_in_dir(caller);
    if fs::symlink_metadata(dir.join(program)).is_ok() && !is_stand_in(&dir.join(program), caller) {
        fail(&format!(
            "not added: {} is already there and isn't a stand-in.",
            dir.join(program).display()
        ));
    }
    let rule = Rule {
        program: program.clone(),
        args: match (options.heavy, options.light) {
            (Some(words), _) => HeavyArgs::Only(words),
            (None, Some(words)) => HeavyArgs::AllExcept(words),
            (None, None) => HeavyArgs::All,
        },
        memory_bytes: options.memory_bytes,
        lock_folder: options.lock,
    };
    let path = rules_path_or_fail(caller);
    // The entry first: a stand-in without one runs the program directly and says so.
    let existed = rules::write(&path, program, Some(&rule)).unwrap_or_else(|error| {
        fail(&format!(
            "not added: {} can't be written ({error}).",
            path.display()
        ))
    });
    if let Err(error) = put_link(&dir, program, Path::new("../t3-build-shim")) {
        fail(&format!(
            "the stand-in for {program} can't be created in {} ({error}).",
            dir.display()
        ));
    }
    println!(
        "{} {program}: {}.",
        if existed { "Changed" } else { "Added" },
        describe(&rule)
    );
    println!(
        "It counts from the next command, for everyone whose PATH starts with {}.",
        dir.display()
    );
    println!(
        "Note: {program} now looks installed to everyone here. Where it isn't, it ends with exit code 127, so a script that tests for it and falls back to something else, such as npx, stops working."
    );
    warn_if_not_caught(caller, program);
}

/// PATH decides who is caught, so say when it isn't the stand-in.
fn warn_if_not_caught(caller: &Caller, program: &str) -> bool {
    let first = path_dirs()
        .into_iter()
        .map(|dir| dir.join(program))
        .find(|p| is_executable_file(p).is_some());
    match first {
        Some(first) if !is_stand_in(&first, caller) && !caller.is_stand_in_dotnet(&first) => {
            println!(
                "Not caught here: PATH finds {} first. Use: t3-build-service run -- {program} ...",
                first.display()
            );
            true
        }
        _ => false,
    }
}

fn remove(caller: &Caller, args: &[String]) {
    let [program] = args else {
        fail(&format!("remove needs one program name.\n{USAGE}"))
    };
    if matches!(program.as_str(), "cargo" | "dotnet") {
        fail(&format!("{program} is built in and can't be removed."));
    }
    if program.contains('/') {
        fail("give the program's name, not a path.");
    }
    let dir = stand_in_dir(caller);
    let link = dir.join(program);
    let had_link = program != "t3-build-service" && is_stand_in(&link, caller);
    // The stand-in first, so no command finds one without an entry.
    if had_link && let Err(error) = fs::remove_file(&link) {
        fail(&format!("{} can't be removed ({error}).", link.display()));
    }
    let path = rules_path_or_fail(caller);
    let existed = rules::write(&path, program, None)
        .unwrap_or_else(|error| fail(&format!("{} can't be written ({error}).", path.display())));
    if !existed && !had_link {
        fail(&format!("{program} is not in the list."));
    }
    println!("Removed {program}. It runs directly from the next command.");
}

fn list(caller: &Caller) {
    println!("cargo: built in\ndotnet: built in");
    let path = rules_path_or_fail(caller);
    let dir = stand_in_dir(caller);
    match rules::entries(&path) {
        Err(why) => println!("{why}. Added programs run directly until it is repaired."),
        Ok(entries) => {
            for (line, entry) in entries {
                match entry {
                    Err(why) => println!("line {line} is ignored: {why}"),
                    Ok(rule) => {
                        let missing = if is_stand_in(&dir.join(&rule.program), caller) {
                            ""
                        } else {
                            " (its stand-in is missing; add it again)"
                        };
                        println!("{}: {}{missing}", rule.program, describe(&rule));
                    }
                }
            }
        }
    }
    println!("List: {}", path.display());
}

fn explain(caller: &Caller, args: &[String]) {
    let options = parse_options(args, &[], false);
    let Some((program, program_args)) = options.rest.split_first() else {
        fail(&format!("explain needs a command.\n{USAGE}"));
    };
    let line = options.rest.join(" ");
    let direct = |why: &str| println!("{line}\nRuns directly: {why}.");
    if program.contains('/') {
        direct(
            "it is started by its path, which the queue can't catch. To queue it: t3-build-service run -- <command>",
        );
        return;
    }
    let (heavy, why, memory, lock) = if matches!(program.as_str(), "cargo" | "dotnet") {
        let action = classify_command(program, program_args, false);
        let why = match action {
            Action::Direct => "this kind of command is small, or doesn't end by itself",
            Action::Queue => "it builds",
            Action::BuildThenRun { .. } => "its build waits; the program itself then runs directly",
        };
        (action != Action::Direct, why.to_string(), None, true)
    } else {
        match rules::lookup(&rules_path_or_fail(caller), program) {
            Lookup::Missing => {
                let real = caller.real_tool(program);
                let can_add = real.is_some() && rules::refusal(program, real.as_deref()).is_none();
                let always = if can_add {
                    ". To always queue it: t3-build-service add"
                } else {
                    ""
                };
                direct(&format!(
                    "it is not in the list. To queue it once: t3-build-service run -- <command>{always}"
                ));
                return;
            }
            Lookup::Broken(why) => {
                direct(&why);
                return;
            }
            Lookup::Found(rule) => {
                let (heavy, why) = rules::is_heavy(&rule, program_args);
                (heavy, why, rule.memory_bytes, rule.lock_folder)
            }
        }
    };
    if !heavy {
        direct(&why);
        return;
    }
    println!("{line}\nWaits its turn: {why}.");
    println!(
        "Memory: {} until a run was measured, then what it really used.",
        memory.map_or("the usual first guess".to_string(), |bytes| format!(
            "{} GB",
            rules::format_gb(bytes)
        ))
    );
    println!(
        "Folder: {}.",
        if lock {
            "one at a time in the same project"
        } else {
            "not locked"
        }
    );
    if !warn_if_not_caught(caller, program) {
        match queue_mode().as_deref() {
            None => println!("The queue isn't running now, so it would run directly."),
            Some("off") => println!("The queue is turned off now, so it would run directly."),
            Some("paused" | "draining") => {
                println!("The queue is paused now, so it waits until someone resumes it.")
            }
            Some(_) => {}
        }
    }
}

/// Lays down everything the installer can't know: the link of each added program, and a dotnet
/// stand-in that tools can find a .NET folder with. Runs after every update; safe to repeat.
fn link(caller: &Caller) {
    let dir = stand_in_dir(caller);
    let shim = Path::new("../t3-build-shim");
    let mut failed = false;
    let mut report = |name: &str, result: io::Result<()>| {
        if let Err(error) = result {
            eprintln!("[builds] the stand-in for {name} can't be created ({error}).");
            failed = true;
        }
    };
    report("t3-build-service", put_link(&dir, "t3-build-service", shim));
    report("cargo", put_link(&dir, "cargo", shim));
    report("dotnet", link_dotnet(caller, &dir));
    if let Some(path) = caller.rules_path() {
        for (_, entry) in rules::entries(&path).unwrap_or_default() {
            let Ok(rule) = entry else { continue };
            let target = dir.join(&rule.program);
            if fs::symlink_metadata(&target).is_err() {
                report(&rule.program, put_link(&dir, &rule.program, shim));
            }
        }
    }
    if failed {
        exit(1)
    }
}

/// Tools follow the `dotnet` on PATH to the file it links to, run that file by its new name, or look
/// for `sdk`, `shared` or `host` beside it. So the link ends at a stand-in still named `dotnet`, in a
/// folder that links to the rest of the first .NET on PATH: what they would find without the queue.
fn link_dotnet(caller: &Caller, dir: &Path) -> io::Result<()> {
    let folder = caller.dotnet_folder();
    fs::create_dir_all(&folder)?;
    let stand_in = folder.join("dotnet");
    let temporary = folder.join(format!(".dotnet.{}", std::process::id()));
    let _ = fs::remove_file(&temporary);
    if fs::hard_link(&caller.own, &temporary).is_err() {
        fs::copy(&caller.own, &temporary)?;
    }
    fs::rename(&temporary, &stand_in)?;
    // Renaming a hard link onto another one of the same file does nothing and leaves both.
    let _ = fs::remove_file(&temporary);

    let root = find_real_tools_in_dirs(
        "dotnet",
        &stand_in,
        &caller.visited,
        caller.search_dirs("dotnet"),
    )
    .into_iter()
    .filter_map(|found| {
        fs::canonicalize(found)
            .ok()?
            .parent()
            .map(Path::to_path_buf)
    })
    .find(|root| root.join("host").is_dir() && *root != folder);
    // None found is more likely a short PATH than .NET being gone, so the old links stay.
    if let Some(root) = root {
        for entry in fs::read_dir(&folder)?.flatten() {
            if entry.file_type().is_ok_and(|kind| kind.is_symlink()) {
                let _ = fs::remove_file(entry.path());
            }
        }
        for entry in fs::read_dir(&root)?.flatten() {
            let name = entry.file_name();
            if name != "dotnet" && !name.to_string_lossy().starts_with('.') {
                symlink(entry.path(), folder.join(&name))?;
            }
        }
    }
    put_link(dir, "dotnet", Path::new("../dotnet/dotnet"))
}

pub fn main(caller: &Caller, args: &[String], raw: &[OsString]) -> ! {
    let rest = args.get(1..).unwrap_or_default();
    let asks_help = rest
        .iter()
        .take_while(|a| *a != "--")
        .any(|a| a == "--help" || a == "-h");
    let verb = args.first().map_or("", String::as_str);
    let ours = matches!(
        verb,
        "run" | "add" | "remove" | "list" | "explain" | "guide" | "link" | "status" | "stop"
    );
    if (ours && asks_help && rest.first().is_some_and(|a| a.starts_with('-')))
        || matches!(verb, "" | "help" | "--help" | "-h")
    {
        println!("{USAGE}");
        exit(0)
    }
    match verb {
        "run" => run(caller, rest, raw),
        "add" => add(caller, rest),
        "remove" => remove(caller, rest),
        "list" => list(caller),
        "explain" => explain(caller, rest),
        "guide" => guide(caller),
        "link" => link(caller),
        // For scripts that act differently without a queue.
        "mode" => match queue_mode() {
            Some(mode) => println!("{mode}"),
            None => exit(1),
        },
        "stop" => match rest {
            [id] if id.trim_start_matches('#').parse::<u32>().is_ok() => {
                let id = id.trim_start_matches('#').parse().unwrap_or_default();
                if let Err(why) = stop_own_build(id) {
                    fail(&format!("not stopped: {why}"));
                }
                println!("Stopped {id}.");
            }
            _ => fail("stop needs a build's number. See yours with: t3-build-service status"),
        },
        "status" => through_service_program(caller, &["queue".into(), "status".into()]),
        "queue" | "--version" => through_service_program(caller, raw),
        _ => fail(&format!("unknown command {verb}.\n{USAGE}")),
    }
    exit(0)
}

fn through_service_program(caller: &Caller, args: &[OsString]) -> ! {
    let service = caller.own.with_file_name("t3");
    let error = Command::new(&service)
        .arg("build-service")
        .args(args)
        .exec();
    eprintln!("[builds] could not start {}: {error}", service.display());
    exit(127)
}

/// What the stand-in of an added program does with a command.
pub fn added_action(caller: &Caller, tool: &str, args: &[String]) -> (Action, Option<Rule>) {
    let Some(path) = caller.rules_path() else {
        return (Action::Direct, None);
    };
    match rules::lookup(&path, tool) {
        Lookup::Found(rule) => {
            let action = if rules::is_heavy(&rule, args).0 {
                Action::Queue
            } else {
                Action::Direct
            };
            (action, Some(rule))
        }
        Lookup::Missing => (Action::Direct, None),
        Lookup::Broken(why) => {
            eprintln!("[builds] {why}; running {tool} directly.");
            (Action::Direct, None)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prints_the_computers_notes_but_not_without_end() {
        let dir = std::env::temp_dir().join(format!("build-shim-notes-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("notes.md");
        assert_eq!(notes(&path), "None yet.");
        fs::write(&path, "- 2026-01-01 é: one fact\n").unwrap();
        assert!(notes(&path).ends_with("- 2026-01-01 é: one fact"));
        fs::write(&path, "é".repeat(MAX_NOTES_CHARS + 1)).unwrap();
        assert!(notes(&path).contains("[cut off"));
        fs::remove_dir_all(&dir).unwrap();
    }
}
