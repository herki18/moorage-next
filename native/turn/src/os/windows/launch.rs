//! Finds a program as the shell around it would, and hands its arguments over unchanged. Windows by
//! itself looks in its own folder first, knows no `#!` line, and leaves it to each program to take
//! one long text apart.

use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::{self, Read};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::{env, iter, path};

/// What Windows starts by itself. `PATHEXT` also names scripts of other programs.
const ENDINGS: [&str; 4] = [".com", ".exe", ".bat", ".cmd"];
/// A script's program may be a script again.
const DEPTH: usize = 4;

pub fn is_ending(text: &str) -> bool {
    ENDINGS.iter().any(|end| end.eq_ignore_ascii_case(text))
}

fn ending(path: &Path) -> String {
    let end = path.extension().unwrap_or_default().to_string_lossy();
    format!(".{}", end.to_ascii_lowercase())
}

fn no(reason: impl Into<String>) -> io::Error {
    io::Error::other(reason.into())
}

/// The program of a command, ready to start.
pub fn find(words: &[OsString]) -> io::Result<Command> {
    let word = Path::new(&words[0]);
    let caller = super::caller();
    // `turn` itself is called by one of Git's shells when none of the others did.
    let takes_scripts = is_in_git_shell() && !["cmd", "powershell", "pwsh"].contains(&&*caller);
    let looks_here = caller == "cmd" && env::var_os("NoDefaultCurrentDirectoryInExePath").is_none();
    let path = if word.to_string_lossy().contains(['/', '\\', ':']) {
        with_ending(word, takes_scripts, true)
    } else {
        let here = looks_here
            .then(|| with_ending(word, false, false))
            .flatten();
        here.or_else(|| on_path(word, takes_scripts, |_| true))
    };
    let path =
        path.ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "there is no such program"))?;
    let args: Vec<_> = words[1..].iter().map(OsString::as_os_str).collect();
    launch(&path, &args, DEPTH)
}

/// Everything started from one of Git's shells knows it by this.
fn is_in_git_shell() -> bool {
    env::var_os("MSYSTEM").is_some()
}

/// The first file with this name that `is_meant`, in the order of `PATH`.
fn on_path(word: &Path, takes_scripts: bool, is_meant: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    env::split_paths(&env::var_os("PATH")?)
        .filter(|folder| folder.is_absolute())
        .filter_map(|folder| with_ending(&folder.join(word), takes_scripts, false))
        .find(|path| is_meant(path))
}

/// The file itself, or what one may leave the ending out of. Git's shells take the file itself
/// first, also a script. The others go on without a script, unless they were told its folder.
fn with_ending(path: &Path, takes_scripts: bool, is_told: bool) -> Option<PathBuf> {
    // What the Microsoft Store puts on `PATH` can be started, but not be opened.
    let is_file = |path: &PathBuf| fs::symlink_metadata(path).is_ok_and(|found| !found.is_dir());
    let itself = || iter::once(path.to_owned());
    let first = itself().filter(|path| is_ending(&ending(path)) || takes_scripts && !is_shim(path));
    let listed = env::var("PATHEXT").unwrap_or_default().to_ascii_lowercase();
    let listed: Vec<_> = listed.split(';').filter(|end| is_ending(end)).collect();
    let endings = if listed.is_empty() {
        &ENDINGS[..]
    } else {
        &listed
    };
    let longer = endings.iter().map(|end| {
        let mut longer = path.to_owned().into_os_string();
        longer.push(end);
        longer.into()
    });
    let last = itself().filter(|_| takes_scripts || is_told);
    first.chain(longer).chain(last).find(is_file)
}

/// Whether npm, pnpm or yarn made this script. The `.cmd` beside it starts the same, and needs no
/// shell for it.
fn is_shim(path: &Path) -> bool {
    let mut start = Vec::new();
    let read = File::open(path).and_then(|file| file.take(4096).read_to_end(&mut start));
    read.is_ok() && start.windows(8).any(|text| text == b"basedir=")
}

fn launch(path: &Path, args: &[&OsStr], depth: usize) -> io::Result<Command> {
    let mut command = Command::new(path::absolute(path)?);
    match &*ending(path) {
        ".bat" | ".cmd" => {
            if args
                .iter()
                .any(|arg| arg.to_string_lossy().contains(['\r', '\n']))
            {
                return Err(no(
                    "an argument has more than one line, and Windows cuts it off there for a .cmd file",
                ));
            }
            command.args(args);
        }
        ".exe" | ".com" => hand_over(&mut command, path, args),
        end => {
            let mut start = Vec::new();
            File::open(path)?.take(512).read_to_end(&mut start)?;
            if start.starts_with(b"MZ") {
                hand_over(&mut command, path, args);
            } else if let Some(line) = start.strip_prefix(b"#!") {
                return script(path, line, args, depth);
            } else if end == ".ps1" {
                return Err(no(
                    "name the program that runs it, as in `powershell -File script.ps1`",
                ));
            } else {
                return Err(no(
                    "it is no program, and has no `#!` line that names the one to run it",
                ));
            }
        }
    }
    Ok(command)
}

/// As Linux reads the first line of a script, but with the program looked up by its name: the folder
/// in the line is one of another system.
fn script(path: &Path, line: &[u8], args: &[&OsStr], depth: usize) -> io::Result<Command> {
    let line = line.split(|byte| *byte == b'\n').next().unwrap_or_default();
    let line = String::from_utf8_lossy(line);
    let (program, rest) = match line.trim().split_once([' ', '\t']) {
        Some((program, rest)) => (program, rest.trim()),
        None => (line.trim(), ""),
    };
    let mut words: Vec<&str> = match program.rsplit('/').next() {
        Some("env") => match rest.strip_prefix("-S") {
            Some(rest) => rest.split_whitespace().collect(),
            None => vec![rest],
        },
        name => name.into_iter().chain([rest]).collect(),
    };
    words.retain(|word| !word.is_empty());
    let Some((name, own)) = words.split_first() else {
        return Err(no("its `#!` line names no program"));
    };
    if depth == 0 {
        return Err(no("its `#!` line leads in a circle"));
    }
    let program = interpreter(name).ok_or_else(|| {
        no(format!(
            "its `#!` line asks for {name}, which is not on PATH"
        ))
    })?;
    // Scripts look for the folder they are in, and only some take backslashes for that.
    let itself = OsString::from(path.to_string_lossy().replace('\\', "/"));
    let own = own.iter().map(OsStr::new);
    let args: Vec<_> = own.chain([&*itself]).chain(args.iter().copied()).collect();
    launch(&program, &args, depth - 1)
}

/// Windows' own `bash` runs in WSL, which is another system: outside the command's job, and without
/// this one's programs.
fn interpreter(name: &str) -> Option<PathBuf> {
    let is_shell = matches!(name, "sh" | "bash");
    let is_wsl = |path: &Path| {
        let folder = path.parent().unwrap_or(path).to_string_lossy();
        let folder = folder.to_ascii_lowercase();
        folder.ends_with(r"\system32") || folder.ends_with(r"\microsoft\windowsapps")
    };
    on_path(name.as_ref(), is_in_git_shell(), |path| {
        !is_shell || !is_wsl(path)
    })
    .or_else(|| {
        // Git's installer only puts Git itself on `PATH`.
        let git = on_path("git".as_ref(), false, |_| is_shell)?;
        let shells = git
            .ancestors()
            .map(|folder| folder.join("bin").join(name).with_extension("exe"));
        shells.into_iter().find(|shell| shell.is_file())
    })
}

fn hand_over(command: &mut Command, path: &Path, args: &[&OsStr]) {
    let is_cmd = path
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("cmd.exe"));
    let quote = match (is_cmd, is_cygwin(path)) {
        (true, _) => for_cmd,
        (_, true) => for_cygwin,
        _ => {
            command.args(args);
            return;
        }
    };
    for arg in args {
        command.raw_arg(quote(arg));
    }
}

/// Programs that came with Git's shells read their arguments by rules of their own.
pub fn is_cygwin(path: &Path) -> bool {
    let Some(folder) = path.parent() else {
        return false;
    };
    let has_library =
        |folder: &Path| ["msys-2.0.dll", "cygwin1.dll"].map(|name| folder.join(name).is_file());
    let is_shell = path
        .file_stem()
        .is_some_and(|name| name.eq_ignore_ascii_case("sh") || name.eq_ignore_ascii_case("bash"));
    // Git has a small program before its shells, which hands everything on as it came.
    has_library(folder).contains(&true)
        || is_shell && has_library(&folder.join(r"..\usr\bin")).contains(&true)
}

/// `cmd` takes the outer quotes off and reads the rest as it was typed.
fn for_cmd(arg: &OsStr) -> OsString {
    let text = arg.to_string_lossy();
    if !text.is_empty() && !text.contains([' ', '\t', '"', '&', '|', '<', '>', '^', '(', ')']) {
        return arg.to_owned();
    }
    let mut quoted = OsString::from("\"");
    quoted.push(arg);
    quoted.push("\"");
    quoted
}

/// Everything in quotes, as `*` and `@file` would be replaced otherwise. In there a backslash goes
/// before each quote and each backslash, but not in what starts like a path of Windows. The empty
/// quotes before one keep it from being taken for that.
fn for_cygwin(arg: &OsStr) -> OsString {
    const QUOTE: u16 = b'"' as u16;
    const BACKSLASH: u16 = b'\\' as u16;
    let letters: Vec<u16> = arg.encode_wide().collect();
    let is_path = letters.get(1) == Some(&(b':' as u16)) || letters.first() == Some(&BACKSLASH);
    let mut quoted: Vec<u16> = if is_path {
        vec![b'\'' as u16; 2]
    } else {
        vec![]
    };
    quoted.push(QUOTE);
    for letter in letters {
        if matches!(letter, QUOTE | BACKSLASH) {
            quoted.push(BACKSLASH);
        }
        quoted.push(letter);
    }
    quoted.push(QUOTE);
    OsString::from_wide(&quoted)
}
