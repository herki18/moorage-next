//! What a command really runs, behind programs that only change how it is run.

use std::ffi::OsString;

struct Wrapper {
    name: &'static str,
    /// The words that make it one, as the `exec` of `pnpm exec`.
    after: &'static [&'static str],
    /// Options without a value, or with one in the same word when they end with `=`.
    alone: &'static [&'static str],
    /// Options whose value is the next word, or follows in the same one.
    with_value: &'static [&'static str],
    /// Words of its own before the program, as the time of `timeout`.
    own: usize,
    /// It takes the name of a package, which may have a version or be an address.
    is_runner: bool,
}

const PLAIN: Wrapper = Wrapper {
    name: "",
    after: &[],
    alone: &[],
    with_value: &[],
    own: 0,
    is_runner: false,
};
const RUNNER: Wrapper = Wrapper {
    alone: &[
        "-y",
        "--yes",
        "--no",
        "--no-install",
        "--bun",
        "-q",
        "--quiet",
    ],
    is_runner: true,
    ..PLAIN
};
const WRAPPERS: [Wrapper; 15] = [
    Wrapper {
        name: "timeout",
        alone: &[
            "--foreground",
            "--preserve-status",
            "-p",
            "-f",
            "-v",
            "--verbose",
            "--signal=",
            "--kill-after=",
        ],
        with_value: &["-s", "-k", "--signal", "--kill-after"],
        own: 1,
        ..PLAIN
    },
    Wrapper {
        name: "nice",
        alone: &["--adjustment="],
        with_value: &["-n", "--adjustment"],
        ..PLAIN
    },
    Wrapper {
        name: "ionice",
        alone: &["-t", "--ignore", "--class=", "--classdata="],
        with_value: &["-c", "-n", "--class", "--classdata"],
        ..PLAIN
    },
    Wrapper {
        name: "env",
        alone: &[
            "-",
            "-i",
            "--ignore-environment",
            "-v",
            "--debug",
            "--unset=",
            "--chdir=",
        ],
        with_value: &["-u", "-C", "--unset", "--chdir"],
        ..PLAIN
    },
    Wrapper {
        name: "time",
        alone: &[
            "-p",
            "--portability",
            "-v",
            "--verbose",
            "-a",
            "--append",
            "-q",
            "--quiet",
            "--format=",
            "--output=",
        ],
        with_value: &["-f", "-o", "--format", "--output"],
        ..PLAIN
    },
    Wrapper {
        name: "stdbuf",
        alone: &["--input=", "--output=", "--error="],
        with_value: &["-i", "-o", "-e", "--input", "--output", "--error"],
        ..PLAIN
    },
    Wrapper {
        name: "npx",
        ..RUNNER
    },
    Wrapper {
        name: "pnpx",
        ..RUNNER
    },
    Wrapper {
        name: "bunx",
        ..RUNNER
    },
    Wrapper {
        name: "uvx",
        ..RUNNER
    },
    Wrapper {
        name: "npm",
        after: &["exec"],
        ..RUNNER
    },
    Wrapper {
        name: "pnpm",
        after: &["exec", "dlx"],
        ..RUNNER
    },
    Wrapper {
        name: "yarn",
        after: &["exec", "dlx"],
        ..RUNNER
    },
    Wrapper {
        name: "bun",
        after: &["x"],
        ..RUNNER
    },
    Wrapper {
        name: "nohup",
        ..PLAIN
    },
];

/// The name alone, never something that may be an argument: the history keeps it, and arguments may
/// hold secrets. In doubt it is that of the wrapper.
pub fn name(command: &[OsString]) -> String {
    let words: Vec<_> = command
        .iter()
        .map(|word| crate::os::plain_name(crate::line::shown(word)))
        .collect();
    let mut rest = &words[..];
    while let Some(next) = behind(rest) {
        rest = next;
    }
    let program = rest.first().map_or("", String::as_str);
    let is_package = rest.len() < words.len();
    let name = if is_package {
        without_version(program)
    } else {
        program
    };
    // A whole command in one word, or a variable in front of it.
    let name = name.split([' ', '\t', '\n', '=']).next().unwrap_or("");
    name.chars().take(100).collect()
}

/// The words of the program that the first of these runs. None when it is no wrapper, or in doubt.
fn behind(words: &[String]) -> Option<&[String]> {
    let first = words.first()?.as_str();
    let wrapper = WRAPPERS.iter().find(|wrapper| wrapper.name == first)?;
    let mut at = 1;
    if !wrapper.after.is_empty() {
        if !wrapper.after.contains(&words.get(1)?.as_str()) {
            return None;
        }
        at = 2;
    }
    loop {
        let word = words.get(at)?.as_str();
        if word == "--" {
            at += 1;
            break;
        }
        // `-k5`, and `-5` of `nice`.
        let is_joined = wrapper
            .with_value
            .iter()
            .any(|option| option.len() == 2 && word.len() > 2 && word.starts_with(option))
            || (first == "nice"
                && word
                    .strip_prefix('-')
                    .is_some_and(|rest| rest.parse::<u8>().is_ok()));
        if wrapper.with_value.contains(&word) {
            at += 2;
        } else if wrapper.alone.contains(&word)
            || is_joined
            || word
                .split_once('=')
                .is_some_and(|(option, _)| wrapper.alone.contains(&&*format!("{option}=")))
        {
            at += 1;
        } else if word.starts_with('-') {
            return None;
        } else {
            break;
        }
    }
    for own in 0..wrapper.own {
        // A time was forgotten when this is no number: then the next word is an argument.
        let time = words.get(at + own)?.trim_start_matches('.');
        if !time.starts_with(|letter: char| letter.is_ascii_digit()) {
            return None;
        }
    }
    at += wrapper.own;
    if first == "env" {
        while words.get(at)?.contains('=') {
            at += 1;
        }
    }
    let next = words.get(at)?;
    let name = if wrapper.is_runner {
        without_version(next)
    } else {
        next
    };
    // An address with a login in it, a value, or a script with its arguments in one word.
    let is_name = !name.is_empty()
        && !name.starts_with('-')
        && name
            .chars()
            .all(|letter| letter.is_alphanumeric() || "._+-/@".contains(letter))
        && !name.trim_start_matches('@').contains('@');
    is_name.then(|| &words[at..])
}

/// `@scope/tool@1.2` is `@scope/tool`.
fn without_version(package: &str) -> &str {
    match package.rfind('@') {
        Some(at) if at > 0 => &package[..at],
        _ => package,
    }
}

#[cfg(test)]
mod tests {
    use super::name;

    #[test]
    fn a_wrapper_gives_the_name_of_what_it_runs_and_never_an_argument() {
        for (command, expected) in [
            ("timeout 600 dotnet test", "dotnet"),
            (
                "/usr/bin/timeout -k 5 --signal=KILL 10m ./run-tests.sh all",
                "./run-tests.sh",
            ),
            ("timeout -s9 60 nice -n 10 ionice -c3 env A=b -- x", "env"),
            (
                "env -u HOME TOKEN=hunter2 stdbuf -oL /opt/bin/vitest run",
                "vitest",
            ),
            ("nice -5 npx --yes vitest@4 run", "vitest"),
            ("npx @scope/tool@latest", "@scope/tool"),
            ("time -p pnpm exec tsc --noEmit", "tsc"),
            ("pnpm test hunter2", "pnpm"),
            ("bash -c hunter2", "bash"),
            // In doubt.
            ("timeout --new-option hunter2 60 x", "timeout"),
            ("timeout 60", "timeout"),
            ("timeout ./deploy hunter2", "timeout"),
            ("env -S hunter2", "env"),
            ("env A=hunter2", "env"),
            ("npx -p hunter2 x", "npx"),
            ("npx git+https://me:hunter2@example.com/x", "npx"),
            ("timeout 60 npx -c hunter2", "npx"),
        ] {
            // Git's shells write a program's folder this way for a program of Windows.
            let command = match cfg!(windows) {
                true => command
                    .replace("/usr/", "C:/Git/usr/")
                    .replace("/opt/", "C:/opt/"),
                false => command.to_owned(),
            };
            let words: Vec<_> = command.split(' ').map(Into::into).collect();
            assert_eq!(name(&words), expected, "{command}");
        }
        assert_eq!(name(&["npm test -- --token hunter2".into()]), "npm");
        assert_eq!(name(&["API_KEY=hunter2".into(), "npm".into()]), "API_KEY");
    }

    #[cfg(windows)]
    #[test]
    fn a_program_has_one_name_in_every_shell() {
        for (command, expected) in [
            (r"C:\nvm4w\nodejs\NODE.EXE hunter2.js", "NODE"),
            (r"C:\nvm4w\nodejs\npx.cmd --yes vitest@4 run", "vitest"),
            (r".\node_modules\.bin\vp.cmd test", "./node_modules/.bin/vp"),
            ("./node_modules/.bin/vp test", "./node_modules/.bin/vp"),
            (
                r"timeout.exe 60 .\scripts\build.bat hunter2",
                "./scripts/build",
            ),
            // Windows' own one is no wrapper.
            ("timeout /t 5 hunter2", "timeout"),
            (r"npx C:\hunter2\x.js", "x.js"),
            ("cmd /c hunter2", "cmd"),
            (".cmd hunter2", ".cmd"),
        ] {
            let words: Vec<_> = command.split(' ').map(Into::into).collect();
            assert_eq!(name(&words), expected, "{command}");
        }
    }
}
