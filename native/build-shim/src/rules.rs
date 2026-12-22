//! The programs people and agents added to the queue: one line per program in `programs.conf`,
//! such as `ng heavy=build,test memory=2 lock=yes`. It is read again for every command.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

const BYTES_PER_GB: f64 = 1024.0 * 1024.0 * 1024.0;

#[derive(Debug, PartialEq, Clone)]
pub enum HeavyArgs {
    All,
    Only(Vec<String>),
    AllExcept(Vec<String>),
}

#[derive(Debug, PartialEq, Clone)]
pub struct Rule {
    pub program: String,
    pub args: HeavyArgs,
    pub memory_bytes: Option<u64>,
    pub lock_folder: bool,
}

#[derive(Debug, PartialEq)]
pub enum Lookup {
    Found(Rule),
    Missing,
    Broken(String),
}

/// Stand-ins for these would break other programs, or put every small command in the queue.
const REFUSED: &[&str] = &[
    // Shells and what starts or controls other programs.
    "sh",
    "bash",
    "dash",
    "zsh",
    "fish",
    "ksh",
    "csh",
    "tcsh",
    "busybox",
    "coreutils",
    "env",
    "sudo",
    "su",
    "doas",
    "pkexec",
    "exec",
    "command",
    "xargs",
    "timeout",
    "nohup",
    "nice",
    "ionice",
    "setsid",
    "choom",
    "flock",
    "kill",
    "pkill",
    "killall",
    "ps",
    "pgrep",
    "loginctl",
    "journalctl",
    "dbus-send",
    "busctl",
    "tmux",
    "screen",
    // Small tools every script needs.
    "ls",
    "cat",
    "cp",
    "mv",
    "rm",
    "mkdir",
    "rmdir",
    "ln",
    "chmod",
    "chown",
    "touch",
    "head",
    "tail",
    "sort",
    "uniq",
    "wc",
    "tr",
    "cut",
    "tee",
    "sed",
    "grep",
    "egrep",
    "fgrep",
    "rg",
    "awk",
    "gawk",
    "mawk",
    "find",
    "which",
    "test",
    "true",
    "false",
    "echo",
    "printf",
    "sleep",
    "date",
    "mktemp",
    "readlink",
    "realpath",
    "dirname",
    "basename",
    "stat",
    "df",
    "du",
    "id",
    "whoami",
    "uname",
    "hostname",
    "tar",
    "gzip",
    "xz",
    "zstd",
    "unzip",
    "zip",
    "curl",
    "wget",
    "ssh",
    "scp",
    "rsync",
    "jq",
    "sha256sum",
    "diff",
    // Version control, language runtimes and the package managers that start everything else.
    "git",
    "gh",
    "node",
    "nodejs",
    "deno",
    "bun",
    "npm",
    "npx",
    "pnpm",
    "pnpx",
    "yarn",
    "corepack",
    "vp",
    "vpr",
    "vpx",
    "python",
    "ruby",
    "perl",
    "rustup",
    "rustc",
    "cc",
    "c++",
    "gcc",
    "g++",
    "clang",
    "clang++",
    "ld",
    "as",
    "ar",
    // The agents, and Moorage Next itself.
    "claude",
    "codex",
    "opencode",
    "cursor-agent",
    "gemini",
    "grok",
    "kiro",
    "pi",
    "t3",
    "moorage-next",
    "t3-build-service",
    "t3-build-shim",
];

fn is_refused_name(name: &str) -> bool {
    let unversioned = name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.' || c == '-');
    REFUSED.contains(&name)
        || REFUSED.contains(&unversioned)
        || name.starts_with("systemd")
        || name == "systemctl"
}

fn is_word(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._+:@/-".contains(c))
}

/// Why `program` can't get a stand-in, or None when it can. `real` is the program itself, when found.
pub fn refusal(program: &str, real: Option<&Path>) -> Option<String> {
    if matches!(program, "cargo" | "dotnet") {
        return Some(format!(
            "{program} is built in; the queue already handles it."
        ));
    }
    if program.contains('/') {
        return Some(
            "give the program's name, not a path: only commands typed by name are caught."
                .to_string(),
        );
    }
    if !is_word(program) || program.starts_with(['-', '.']) {
        return Some(format!("{program:?} is not a program name."));
    }
    let resolved = real
        .and_then(|path| fs::canonicalize(path).ok())
        .and_then(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().into_owned())
        });
    let hit = [Some(program.to_string()), resolved]
        .into_iter()
        .flatten()
        .find(|name| is_refused_name(name))?;
    let who = if hit == program {
        program.to_string()
    } else {
        format!("{program} is {hit}, and {hit}")
    };
    Some(format!(
        "{who} is used by almost everything, so a fault here would stop other agents. Put the heavy command itself in the queue: t3-build-service run -- <command>"
    ))
}

pub fn parse_memory(raw: &str) -> Result<u64, String> {
    let number = raw.trim().trim_end_matches(['g', 'G', 'b', 'B']);
    match number.parse::<f64>() {
        Ok(gb) if gb >= 0.1 && gb <= 4096.0 => Ok((gb * BYTES_PER_GB).round() as u64),
        _ => Err(format!(
            "memory has to be a number of gigabytes, not {raw:?}"
        )),
    }
}

pub fn parse_words(raw: &str) -> Result<Vec<String>, String> {
    let words: Vec<String> = raw.split(',').map(|w| w.trim().to_string()).collect();
    if words.iter().all(|word| is_word(word)) {
        Ok(words)
    } else {
        Err(format!("expected words separated by commas, not {raw:?}"))
    }
}

pub fn parse_line(line: &str) -> Result<Rule, String> {
    let mut fields = line.split_whitespace();
    let program = fields.next().ok_or("it is empty")?.to_string();
    if let Some(why) = refusal(&program, None) {
        return Err(why);
    }
    let mut rule = Rule {
        program,
        args: HeavyArgs::All,
        memory_bytes: None,
        lock_folder: false,
    };
    for field in fields {
        let (key, value) = field
            .split_once('=')
            .ok_or(format!("{field:?} is not key=value"))?;
        match key {
            "heavy" => rule.args = HeavyArgs::Only(parse_words(value)?),
            "light" => rule.args = HeavyArgs::AllExcept(parse_words(value)?),
            "memory" => rule.memory_bytes = Some(parse_memory(value)?),
            "lock" => {
                rule.lock_folder = match value {
                    "yes" => true,
                    "no" => false,
                    _ => return Err(format!("lock has to be yes or no, not {value:?}")),
                }
            }
            _ => return Err(format!("{key:?} is unknown")),
        }
    }
    Ok(rule)
}

fn format_line(rule: &Rule) -> String {
    let mut line = rule.program.clone();
    match &rule.args {
        HeavyArgs::All => {}
        HeavyArgs::Only(words) => line.push_str(&format!(" heavy={}", words.join(","))),
        HeavyArgs::AllExcept(words) => line.push_str(&format!(" light={}", words.join(","))),
    }
    if let Some(bytes) = rule.memory_bytes {
        line.push_str(&format!(" memory={}", format_gb(bytes)));
    }
    if rule.lock_folder {
        line.push_str(" lock=yes");
    }
    line
}

pub fn format_gb(bytes: u64) -> String {
    let gb = format!("{:.2}", bytes as f64 / BYTES_PER_GB);
    gb.trim_end_matches('0').trim_end_matches('.').to_string()
}

fn is_entry(line: &str) -> bool {
    let line = line.trim();
    !line.is_empty() && !line.starts_with('#')
}

fn is_entry_for(line: &str, program: &str) -> bool {
    is_entry(line) && line.split_whitespace().next() == Some(program)
}

fn read(path: &Path) -> Result<String, String> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(text),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(format!("{} can't be read ({error})", path.display())),
    }
}

/// Every entry with its line number; a damaged one says why.
pub fn entries(path: &Path) -> Result<Vec<(usize, Result<Rule, String>)>, String> {
    Ok(read(path)?
        .lines()
        .enumerate()
        .filter(|(_, line)| is_entry(line))
        .map(|(index, line)| (index + 1, parse_line(line)))
        .collect())
}

pub fn lookup(path: &Path, program: &str) -> Lookup {
    let text = match read(path) {
        Ok(text) => text,
        Err(why) => return Lookup::Broken(why),
    };
    match text
        .lines()
        .enumerate()
        .find(|(_, line)| is_entry_for(line, program))
    {
        None => Lookup::Missing,
        Some((index, line)) => match parse_line(line) {
            Ok(rule) => Lookup::Found(rule),
            Err(why) => Lookup::Broken(format!(
                "line {} of {} is damaged: {why}",
                index + 1,
                path.display()
            )),
        },
    }
}

/// Replaces the entry of `program`, or removes it. Lines of other programs stay as they are, damaged or not.
/// Returns whether there was one.
pub fn write(path: &Path, program: &str, rule: Option<&Rule>) -> io::Result<bool> {
    let dir = path.parent().unwrap_or(Path::new("/"));
    fs::create_dir_all(dir)?;
    // Two agents may add at once; without the lock the second rename would drop the first one's line.
    let lock = fs::File::create(dir.join("programs.conf.lock"))?;
    lock.lock()?;
    let text = match fs::read(path) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error),
    };
    let mut lines: Vec<&str> = text
        .lines()
        .filter(|line| !is_entry_for(line, program))
        .collect();
    let existed = lines.len() != text.lines().count();
    let added = rule.map(format_line);
    if let Some(line) = &added {
        lines.push(line);
    }
    let temporary: PathBuf = dir.join(format!("programs.conf.{}", std::process::id()));
    let mut next = lines.join("\n");
    if !next.is_empty() {
        next.push('\n');
    }
    fs::write(&temporary, next)?;
    fs::File::open(&temporary)?.sync_all()?;
    fs::rename(&temporary, path)?;
    Ok(existed)
}

/// Whether the command has to wait its turn, and why.
pub fn is_heavy(rule: &Rule, args: &[String]) -> (bool, String) {
    if args
        .iter()
        .take_while(|a| *a != "--")
        .any(|a| matches!(a.as_str(), "-h" | "--help" | "-V" | "--version"))
    {
        return (false, "it only asks for help or a version".to_string());
    }
    let first = args.iter().find(|a| !a.starts_with('-'));
    match (&rule.args, first) {
        (HeavyArgs::All, _) => (true, format!("every {} command is heavy", rule.program)),
        (HeavyArgs::Only(words), Some(first)) if words.contains(first) => {
            (true, format!("\"{first}\" is on its heavy list"))
        }
        (HeavyArgs::Only(words), _) => (false, format!("only {} is heavy", words.join(", "))),
        (HeavyArgs::AllExcept(words), Some(first)) if words.contains(first) => {
            (false, format!("\"{first}\" is on its light list"))
        }
        (HeavyArgs::AllExcept(words), _) => (
            true,
            format!("everything except {} is heavy", words.join(", ")),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_damaged_line_only_affects_its_own_program() {
        let dir = std::env::temp_dir().join(format!("t3-build-rules-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("programs.conf");
        fs::write(
            &path,
            "tsc memory=lots\n\u{0}\u{1}garbage\nbash\nng heavy=build,test memory=2.5 lock=yes\n",
        )
        .unwrap();

        let Lookup::Found(ng) = lookup(&path, "ng") else {
            panic!("ng is intact")
        };
        assert_eq!(ng.memory_bytes, Some(2_684_354_560));
        assert!(is_heavy(&ng, &["--verbose".into(), "build".into()]).0);
        assert!(!is_heavy(&ng, &["serve".into()]).0);
        assert!(!is_heavy(&ng, &["build".into(), "--help".into()]).0);
        assert!(matches!(lookup(&path, "tsc"), Lookup::Broken(why) if why.contains("line 1")));
        // Someone may have written the file by hand: a refused program stays refused.
        assert!(matches!(lookup(&path, "bash"), Lookup::Broken(_)));

        let vitest = Rule {
            program: "vitest".into(),
            args: HeavyArgs::AllExcept(vec!["list".into()]),
            memory_bytes: None,
            lock_folder: false,
        };
        assert!(!write(&path, "vitest", Some(&vitest)).unwrap());
        assert_eq!(lookup(&path, "vitest"), Lookup::Found(vitest));
        assert!(write(&path, "tsc", None).unwrap());
        assert_eq!(lookup(&path, "tsc"), Lookup::Missing);
        assert_eq!(lookup(&path, "ng"), Lookup::Found(ng));
        assert_eq!(entries(&path).unwrap().len(), 4);

        fs::write(&path, [0xff, 0xfe, 0x00]).unwrap();
        assert!(matches!(lookup(&path, "ng"), Lookup::Broken(_)));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_programs_everything_depends_on() {
        for name in [
            "bash",
            "sh",
            "git",
            "node",
            "python3",
            "python3.14",
            "sudo",
            "systemctl",
            "systemd-run",
            "env",
            "npx",
            "cargo",
            "/usr/bin/ng",
            "../ng",
            "-x",
            "a b",
            "",
        ] {
            assert!(refusal(name, None).is_some(), "{name} has to be refused");
        }
        // Another name for the shell is still the shell.
        assert!(refusal("mysh", Some(Path::new("/bin/sh"))).is_some());
        for name in ["ng", "tsc", "vitest", "unity-editor", "blender"] {
            assert_eq!(refusal(name, None), None);
        }
    }
}
