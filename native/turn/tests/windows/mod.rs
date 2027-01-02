//! What only Windows has to prove: its shells, its jobs, and how it hands over arguments.

use super::*;
use std::env;
use std::ffi::OsString;
use std::os::windows::process::CommandExt;
use windows_sys::Win32::System::Console::{
    AttachConsole, CTRL_C_EVENT, FreeConsole, GenerateConsoleCtrlEvent, SetConsoleCtrlHandler,
};
use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, DETACHED_PROCESS};

/// `sh` and the small programs come with Git, whatever shell the tests are started from.
fn git_folder() -> PathBuf {
    let asked = Command::new("git").arg("--exec-path").output().unwrap();
    let inner = PathBuf::from(String::from_utf8(asked.stdout).unwrap().trim());
    inner.ancestors().nth(3).unwrap().to_owned()
}

pub fn path_with_git(home: &Path) -> OsString {
    let own = [home.join("bin"), git_folder().join(r"usr\bin")];
    let all = env::split_paths(&env::var_os("PATH").unwrap()).collect::<Vec<_>>();
    env::join_paths(own.into_iter().chain(all)).unwrap()
}

/// Git's shell has none.
pub fn make_flock(home: &Path) {
    let script = "#!/usr/bin/perl\nopen F, '>>', shift; flock F, 2; exit system(@ARGV) >> 8;\n";
    fs::create_dir_all(home.join("bin")).unwrap();
    fs::write(home.join("bin").join("flock"), script).unwrap();
}

fn text(output: &[u8]) -> String {
    String::from_utf8_lossy(output).replace("\r\n", "\n")
}

/// Ending an agent's whole job once ended the agent that had called `turn`. Here the `turn` around
/// everything has the part of the agent, so that a relapse can't reach whoever runs the tests.
#[test]
fn it_never_touches_the_job_it_runs_in() {
    let home = Home::new("foreign", r#"{"total":9}"#);
    let mark = for_script(home.0.join("mark"));
    let turn = for_script(TURN);
    let script = format!(
        r#"unset TURN_HELD; sleep 97 & bystander=$!
        {turn} x -- sh -c '(sleep 9; touch {mark}) & exit 3'; echo "ended $?"
        {turn} x -- sh -c '(sleep 9; touch {mark}) & sleep 9' & sleep 3; kill -9 $!; wait $!
        {turn} x -- sh -c '(sleep 9; touch {mark}) & sleep 9' & sleep 3
        {turn} stop $({turn} list | grep -o '^[0-9]*  .* x ' | tail -1 | cut -d' ' -f1) >/dev/null
        wait $!; echo "stopped $?"; sleep 9
        [ -e {mark} ] && echo something was left; kill -0 $bystander && echo bystander lives"#
    );
    let output = home.turn(&["agent", "--", "sh", "-c", &script]);
    let said = text(&output.stdout);
    assert_eq!(
        said, "ended 3\nstopped 143\nbystander lives\n",
        "{output:?}"
    );
}

#[test]
fn a_helper_left_behind_is_ended_and_named() {
    let home = Home::new("helper", "{}");
    let start = r#"start "" /b ping -n 99 127.0.0.1 >nul & exit 3"#;
    let begun = Instant::now();
    let output = home.turn(&["x", "--", "cmd", "/c", start]);
    assert_eq!(output.status.code(), Some(3));
    let said = text(&output.stderr);
    assert!(
        said.contains("left running") && said.contains(": PING\n"),
        "{said}"
    );
    assert!(begun.elapsed() < Duration::from_secs(30));
}

/// Windows starts what this Python starts outside the command's job.
#[test]
fn what_python_from_the_store_starts_belongs_to_the_command() {
    let store = PathBuf::from(env::var_os("LOCALAPPDATA").unwrap()).join(r"Microsoft\WindowsApps");
    let python = store.join("python.exe");
    let runs = |python: &Path| Command::new(python).args(["-c", ""]).status();
    if !runs(&python).is_ok_and(|status| status.success()) {
        eprintln!("skipped: no Python from the Microsoft Store");
        return;
    }
    let home = Home::new("store", "{}");
    let mark = home.0.join("mark");
    let script = "import subprocess, sys; child = subprocess.Popen(['sh', '-c', sys.argv[1]]); \
                  sys.argv[2] == 'wait' and child.wait(); sys.exit(5)";
    let inner = format!("sleep 9; touch {}", for_script(&mark));
    let start = |how: &str| {
        let words = [
            "x",
            "--",
            python.to_str().unwrap(),
            "-c",
            script,
            &inner,
            how,
        ];
        home.command(TURN, &words).spawn().unwrap()
    };
    let output = start("leave").wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(5));
    assert!(text(&output.stderr).contains("left running"), "{output:?}");
    let mut forced = start("wait");
    home.wait_for("running");
    sleep(Duration::from_secs(4));
    forced.kill().unwrap();
    forced.wait().unwrap();
    sleep(Duration::from_secs(9));
    assert!(!mark.exists());
}

#[test]
fn more_memory_than_asked_for_is_refused_and_named_as_the_reason() {
    let home = Home::new("refused", "{}");
    let take = r#"$x = "a" x (2 << 30); print "got it""#;
    let output = home.turn(&["x", "--memory", "1.5", "--", "perl", "-e", take]);
    assert!(
        !output.status.success() && output.stdout.is_empty(),
        "{output:?}"
    );
    let said = text(&output.stderr);
    assert!(said.contains("It may use 1.5 GB."), "{said}");
    let kept = fs::read_to_string(home.0.join("history.jsonl")).unwrap();
    assert!(kept.contains(r#""outOfMemory":true"#) && kept.contains(r#""how":"out-of-memory""#));
}

#[test]
fn three_shells_in_two_projects_keep_the_order() {
    let home = Home::new("shells", r#"{"total":1}"#);
    let projects = ["one", "two"].map(|name| home.0.join(name));
    for project in &projects {
        fs::create_dir(project).unwrap();
        git(project, &["init", "-q"]);
    }
    let log = for_script(home.0.join("log"));
    let mut first = home.start("x", "sleep 99");
    home.wait_for("running");
    let say = |word: &str| format!("sh -c 'echo {word} >>{log}'");
    let sh = format!("{} x -- {}", for_script(TURN), say("sh"));
    let powershell = format!("& '{TURN}' x -- {}; exit $LASTEXITCODE", say("powershell"));
    let cmd = format!(r#"{TURN} x -- sh -c "echo cmd >>{log}""#);
    let mut waiting = Vec::new();
    for round in 0..2 {
        for (at, program, args) in [
            (0, "sh", vec!["-c", &*sh]),
            (
                1,
                "powershell",
                vec!["-NoProfile", "-Command", &*powershell],
            ),
            (2, "cmd", vec!["/c", &*cmd]),
        ] {
            let mut command = home.command(program, &[]);
            if program == "cmd" {
                command.raw_arg(args.join(" "));
            } else {
                command.args(args);
            }
            let project = &projects[(round + at) % 2];
            waiting.push(command.current_dir(project).spawn().unwrap());
            let count = round * 3 + at + 1;
            let begun = Instant::now();
            while home.list().matches("· waiting").count() < count {
                assert!(begun.elapsed() < Duration::from_secs(60), "{}", home.list());
                sleep(Duration::from_millis(50));
            }
        }
    }
    let list = home.list();
    assert!(
        list.contains("one · x") && list.contains("two · x"),
        "{list}"
    );
    first.kill().unwrap();
    first.wait().unwrap();
    for mut one in waiting {
        assert!(one.wait().unwrap().success());
    }
    let order = text(&fs::read(home.0.join("log")).unwrap());
    assert_eq!(order, "sh\npowershell\ncmd\n".repeat(2));
}

#[test]
fn arguments_arrive_unchanged_through_each_kind_of_program() {
    let home = Home::new("arguments", r#"{"total":9}"#);
    let bin = home.0.join("bin");
    fs::create_dir(&bin).unwrap();
    let show = "process.stdout.write(JSON.stringify(process.argv.slice(2)))";
    let lines = "for one; do printf '%s\\n' \"$one\"; done\n";
    for (name, content) in [
        ("show.js", show.to_owned()),
        ("by-cmd.cmd", "@node \"%~dp0show.js\" %*\r\n".to_owned()),
        ("by-node", format!("#!/usr/bin/env node\n{show}\n")),
        ("by-bash.sh", format!("#!/bin/bash\n{lines}")),
    ] {
        fs::write(bin.join(name), content).unwrap();
    }
    let args = [
        "",
        "a b",
        "\"",
        "a\"b & c",
        "%PATH%",
        "100%",
        "^",
        "a^&b",
        "!x!",
        "*",
        "{a,b}",
        "@show.js",
        "it's",
        "$HOME",
        r"C:\x y\",
        r"a\\b",
        r"\\x\y",
        r#"C:\x "y""#,
        r#"\""#,
        "żółć",
        "/c",
        "--",
    ];
    let show = bin.join("show.js");
    for front in [
        &["node", show.to_str().unwrap()][..],
        &["by-cmd"],
        &["by-node"],
        &["./by-node"],
        &["by-bash.sh"],
        &[r".\by-bash.sh"],
    ] {
        let words = [&["x", "--"], front, &args].concat();
        let mut command = home.command(TURN, &words);
        // As in Git's shells, which run a script by its name.
        let output = command.env("MSYSTEM", "MINGW64").current_dir(&bin);
        let output = output.output().unwrap();
        let said = String::from_utf8_lossy(&output.stdout);
        if front[0].contains("bash") {
            assert_eq!(said, args.join("\n") + "\n", "{front:?}: {output:?}");
        } else {
            let said: Vec<String> =
                serde_json::from_str(&said).unwrap_or_else(|_| panic!("{front:?}: {output:?}"));
            assert_eq!(said, args, "{front:?}");
        }
    }
    // Everything behind a bare `--` that PowerShell would take for an option of its own.
    let inner = format!("& '{TURN}' x -- by-cmd -m:4 -p:A='b c' --logger:trx -q");
    let output = home.turn(&["x", "--", "powershell", "-NoProfile", "-Command", &inner]);
    let said = text(&output.stdout);
    assert_eq!(
        said, r#"["-m:4","-p:A=b c","--logger:trx","-q"]"#,
        "{output:?}"
    );
    let output = home.turn(&["x", "--", "by-cmd", "two\nlines"]);
    assert_eq!(output.status.code(), Some(126), "{output:?}");
    assert!(output.stdout.is_empty());
}

#[test]
fn a_program_is_the_one_its_shell_would_run() {
    let home = Home::new("found", r#"{"total":9}"#);
    let [first, second] = ["first", "second"].map(|name| home.0.join(name));
    for folder in [&first, &second] {
        fs::create_dir(folder).unwrap();
    }
    let say = |folder: &Path, name: &str, content: &str| {
        fs::write(folder.join(name), content).unwrap();
    };
    say(&first, "tool", "#!/bin/sh\necho script\n");
    say(&second, "tool.cmd", "@echo second\r\n");
    say(&first, "nothing.sh", "echo hidden\n");
    say(&first, "other.ps1", "echo hidden\n");
    let system = PathBuf::from(env::var_os("SystemRoot").unwrap()).join("System32");
    let git = git_folder();
    let run = |shell: &str, word: &str| {
        let folders = [&first, &second, &system, &git.join("cmd")].map(|folder| folder.to_owned());
        let mut command = home.command(TURN, &["x", "--", word]);
        command.env("PATH", env::join_paths(folders).unwrap());
        command.env_remove("MSYSTEM").current_dir(&first);
        if shell == "sh" {
            command.env("MSYSTEM", "MINGW64");
        }
        let output = command.output().unwrap();
        (output.status.code(), text(&output.stdout))
    };
    // No shell of Windows runs the script by its name. By its path it runs in all of them, with the
    // shell of Git, which isn't on this PATH, and never with the one of WSL.
    assert_eq!(run("cmd", "tool"), (Some(0), "second\n".to_owned()));
    for (shell, word) in [("sh", "tool"), ("cmd", "./tool"), ("cmd", r".\tool")] {
        assert_eq!(run(shell, word), (Some(0), "script\n".to_owned()), "{word}");
    }
    for (word, code) in [("./nothing.sh", 126), ("./other.ps1", 126), ("none", 127)] {
        assert_eq!(run("sh", word), (Some(code), String::new()), "{word}");
    }
    // Two files that differ, and a pair as npm makes them.
    say(&first, "both", "#!/bin/sh\necho script\n");
    say(&first, "both.cmd", "@echo batch\r\n");
    say(&first, "pair", "#!/bin/sh\nbasedir=.\necho script\n");
    say(&first, "pair.cmd", "@echo batch\r\n");
    for (shell, word, expected) in [
        ("sh", "./both", "script\n"),
        ("sh", "both", "script\n"),
        ("sh", "./pair", "batch\n"),
        ("cmd", "./both", "batch\n"),
        ("cmd", "both", "batch\n"),
    ] {
        let found = run(shell, word);
        assert_eq!(found, (Some(0), expected.to_owned()), "{shell}: {word}");
    }
}

#[test]
fn only_under_cmd_a_program_may_be_in_the_current_folder() {
    let home = Home::new("here", "{}");
    fs::write(home.0.join("here.bat"), "@echo here\r\n").unwrap();
    let run = |program: &str, args: &[&str], has_switch: bool| {
        let mut command = home.command(program, args);
        command.env_remove("NoDefaultCurrentDirectoryInExePath");
        if has_switch {
            command.env("NoDefaultCurrentDirectoryInExePath", "1");
        }
        let output = command.current_dir(&home.0).output().unwrap();
        (output.status.code(), text(&output.stdout))
    };
    let is_there = (Some(0), "here\n".to_owned());
    let is_not = (Some(127), String::new());
    for word in ["here.bat", "here"] {
        let words = ["/c", TURN, "x", "--", word];
        assert_eq!(run("cmd", &words, false), is_there, "{word}");
        assert_eq!(run("cmd", &words, true), is_not, "{word}");
        let script = format!("& '{TURN}' x -- {word}; exit $LASTEXITCODE");
        let words = ["-NoProfile", "-Command", &script];
        assert_eq!(run("powershell", &words, false), is_not, "{word}");
    }
}

#[test]
fn a_command_gives_way_and_opens_no_window_and_its_result_is_its_own() {
    let home = Home::new("quiet", "{}");
    let script = "$own = Get-Process -Id $PID; \"$($own.PriorityClass) $($own.MainWindowHandle)\"; \
                  exit -1073741819";
    let words = ["x", "--", "powershell", "-NoProfile", "-Command", script];
    for caller in [0, CREATE_NO_WINDOW, DETACHED_PROCESS] {
        let output = home.command(TURN, &words).creation_flags(caller).output();
        let output = output.unwrap();
        assert_eq!(
            text(&output.stdout),
            "BelowNormal 0\n",
            "{caller}: {output:?}"
        );
        assert_eq!(output.status.code(), Some(-1073741819));
    }
}

#[test]
fn one_that_waits_goes_when_its_caller_and_its_reader_are_gone() {
    let home = Home::new("gone", r#"{"total":1}"#);
    let mut first = home.start("x", "sleep 99");
    home.wait_for("running");
    let mut caller = home.command("cmd", &["/c", TURN, "x", "--", "true"]);
    let mut caller = caller.spawn().unwrap();
    home.wait_for("waiting");
    let reader = caller.stderr.take();
    caller.kill().unwrap();
    caller.wait().unwrap();
    sleep(Duration::from_secs(4));
    assert!(home.list().contains("waiting"), "{}", home.list());
    drop(reader);
    home.wait_for("cut off");
    first.kill().unwrap();
    first.wait().unwrap();
}

/// Run by the test below, as it gives its own console away.
#[test]
#[ignore = "the hand that the next test presses Ctrl+C with"]
fn press() {
    let Ok(pid) = env::var("TURN_TEST_PRESS") else {
        return;
    };
    // SAFETY: none of these take anything that has to live on.
    unsafe {
        FreeConsole();
        assert!(AttachConsole(pid.parse().unwrap()) != 0);
        SetConsoleCtrlHandler(None, 1);
        assert!(GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0) != 0);
    }
    sleep(Duration::from_millis(500));
}

#[test]
fn ctrl_c_is_the_commands_and_turn_stays_until_it_has_ended() {
    let home = Home::new("typed", "{}");
    // Some callers of the tests have it switched off, which is passed on.
    // SAFETY: takes nothing.
    unsafe { SetConsoleCtrlHandler(None, 0) };
    let script = "process.on('SIGINT', () => setTimeout(() => { console.log('done'); process.exit(4) }, 1500)); \
                  console.log('ready'); setInterval(() => {}, 1000)";
    for (words, expected) in [
        (&["x", "--", "node", "-e", script][..], Some(4)),
        // One that leaves it to Windows.
        (
            &["x", "--", "ping", "-n", "99", "127.0.0.1"],
            Some(0xC000_013A_u32 as i32),
        ),
    ] {
        let mut command = home.command(TURN, words);
        let child = command.creation_flags(CREATE_NO_WINDOW).spawn().unwrap();
        home.wait_for("running");
        sleep(Duration::from_secs(3));
        let hand = Command::new(env::current_exe().unwrap())
            .args(["--exact", "windows::press", "--ignored"])
            .env("TURN_TEST_PRESS", child.id().to_string())
            .output()
            .unwrap();
        assert!(hand.status.success(), "{hand:?}");
        let output = child.wait_with_output().unwrap();
        assert_eq!(output.status.code(), expected, "{output:?}");
        if expected == Some(4) {
            assert_eq!(text(&output.stdout), "ready\ndone\n");
        }
    }
}
