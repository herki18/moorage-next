//! Runs the built program the way scripts do, each test in a line of its own. On Windows with the
//! shell that comes with Git.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

#[cfg(windows)]
#[path = "windows/mod.rs"]
mod windows;

const TURN: &str = env!("CARGO_BIN_EXE_turn");
/// Starting a program takes Windows much longer, above all when a virus scanner looks at it.
const PACE: u64 = if cfg!(windows) { 3 } else { 1 };

/// As a script of `sh` names it.
fn for_script(path: impl AsRef<Path>) -> String {
    let path = path.as_ref().to_str().unwrap();
    if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    }
}

/// A folder as `turn` and the server write it down.
fn spelled(folder: &Path) -> String {
    let folder = fs::canonicalize(folder).unwrap();
    let folder = folder.to_str().unwrap();
    folder.strip_prefix(r"\\?\").unwrap_or(folder).to_owned()
}

fn git(folder: &Path, args: &[&str]) {
    let mut git = Command::new("git");
    assert!(
        git.args(args)
            .current_dir(folder)
            .status()
            .unwrap()
            .success()
    );
}

struct Home(PathBuf);

impl Home {
    fn new(name: &str, settings: &str) -> Self {
        let folder = std::env::temp_dir().join(format!("turn-{name}-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let home = Self(folder);
        home.set(settings);
        home
    }

    fn set(&self, settings: &str) {
        fs::write(self.0.join("settings.json"), settings).unwrap();
    }

    fn command(&self, program: &str, args: &[&str]) -> Command {
        let mut command = Command::new(program);
        #[cfg(windows)]
        command.env("PATH", windows::path_with_git(&self.0));
        command
            .args(args)
            .env("TURN_HOME", &self.0)
            .env("TURN_IDLE_SECONDS", "99")
            .env_remove("T3CODE_PROJECT_ID")
            .env_remove("TURN_HELD");
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    fn start(&self, kind: &str, script: &str) -> Child {
        self.command(TURN, &[kind, "--", "sh", "-c", script])
            .spawn()
            .unwrap()
    }

    fn turn(&self, args: &[&str]) -> Output {
        self.command(TURN, args).output().unwrap()
    }

    fn list(&self) -> String {
        String::from_utf8(self.turn(&["list"]).stdout).unwrap()
    }

    fn wait_for(&self, text: &str) {
        let start = Instant::now();
        while !self.list().contains(text) {
            assert!(
                start.elapsed() < Duration::from_secs(20 * PACE),
                "no `{text}` in:\n{}",
                self.list()
            );
            sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_kind_never_runs_more_than_its_limit_and_does_not_hold_up_others() {
    let home = Home::new("kind", r#"{"total":4,"kinds":{"check":2}}"#);
    let log = home.0.join("log");
    let log_file = for_script(&log);
    let script = format!("echo + >>{log_file}; sleep 0.{PACE}; echo - >>{log_file}");
    let checks: Vec<_> = (0..5).map(|_| home.start("check", &script)).collect();
    home.wait_for("check: 2 of 2 in use");
    assert!(home.turn(&["other", "--", "true"]).status.success());
    for mut check in checks {
        assert!(check.wait().unwrap().success());
    }
    let mut running = 0;
    for line in fs::read_to_string(&log).unwrap().lines() {
        running += if line == "+" { 1 } else { -1 };
        assert!(running <= 2);
    }
}

#[test]
fn input_output_and_result_are_the_commands_own() {
    let home = Home::new("own", r#"{"total":1}"#);
    let mut cat = home.command(
        TURN,
        &["x", "--", "sh", "-c", "cat; echo problem >&2; exit 37"],
    );
    let mut child = cat.stdin(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(b"a ${b} $$").unwrap();
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.stdout, b"a ${b} $$");
    assert_eq!(output.stderr, b"problem\n");
    assert_eq!(output.status.code(), Some(37));
    assert_eq!(
        home.turn(&["x", "--", "sh", "-c", "kill -9 $$"])
            .status
            .code(),
        Some(137)
    );
    assert_eq!(
        home.turn(&["x", "--", "no-such-program"]).status.code(),
        Some(127)
    );
}

#[test]
fn a_killed_caller_frees_its_place_and_takes_its_command_along() {
    let home = Home::new("killed", r#"{"total":1}"#);
    let mark = home.0.join("mark");
    let touch = format!("touch {}", for_script(&mark));
    let mut first = home.start("x", &format!("sleep {}; {touch}", 5 * PACE));
    home.wait_for("running");
    let mut waiting = home.start("x", &touch);
    home.wait_for("waiting");
    waiting.kill().unwrap();
    first.kill().unwrap();
    waiting.wait().unwrap();
    first.wait().unwrap();
    // As after a crash: a line that was cut off takes no other one with it.
    let history = home.0.join("history.jsonl");
    fs::write(&history, "{\"half").unwrap();
    let start = Instant::now();
    assert!(home.turn(&["x", "--", "true"]).status.success());
    assert!(start.elapsed() < Duration::from_secs(4 * PACE));
    assert!(!mark.exists());
    let lines = fs::read_to_string(&history).unwrap();
    for how in ["killed", "gave-up", "ok"] {
        let found = lines.lines().filter(|line| {
            line.starts_with("{\"version") && line.contains(&format!("\"how\":\"{how}\""))
        });
        assert_eq!(found.count(), 1, "{how} in:\n{lines}");
    }
}

#[test]
fn commands_waiting_for_a_lock_held_further_back_do_not_block_the_line() {
    let home = Home::new("cycle", r#"{"total":2}"#);
    let lock = for_script(home.0.join("lock"));
    let held = home.0.join("held");
    #[cfg(windows)]
    windows::make_flock(&home.0);
    let script = format!(
        "flock {lock} sh -c 'touch {}; sleep {PACE}; {} x -- true'",
        for_script(&held),
        for_script(TURN)
    );
    // Only what does nothing for a while lends its place, and on a busy computer a short one does too.
    let start = |args: &[&str]| {
        let mut command = home.command(args[0], &args[1..]);
        command.env("TURN_IDLE_SECONDS", "2").spawn().unwrap()
    };
    let mut holder = start(&["sh", "-c", &script]);
    while !held.exists() {
        sleep(Duration::from_millis(20));
    }
    let waiters: Vec<_> = (0..3)
        .map(|_| start(&[TURN, "x", "--", "sh", "-c", &format!("flock {lock} true")]))
        .collect();
    assert!(holder.wait().unwrap().success());
    for mut waiter in waiters {
        assert!(waiter.wait().unwrap().success());
    }
}

#[test]
fn ending_turn_ends_everything_the_command_started() {
    let home = Home::new("rest", r#"{"total":1}"#);
    let mark = home.0.join("mark");
    let touch = format!("sleep {}; touch {}", 7 * PACE, for_script(&mark));
    let script = format!("(trap '' TERM; {touch}) & wait");
    let crashing = format!("({touch}) & kill -9 $$");
    assert_eq!(home.start("x", &crashing).wait().unwrap().code(), Some(137));
    let mut first = home.start("x", &script);
    home.wait_for("running");
    // Windows has no way to ask a program to end.
    if cfg!(windows) {
        first.kill().unwrap();
    } else {
        let id = first.id().to_string();
        assert!(Command::new("kill").arg(&id).status().unwrap().success());
    }
    first.wait().unwrap();
    sleep(Duration::from_secs(7 * PACE - 2));
    assert!(!mark.exists());
}

#[test]
fn a_file_nobody_can_read_stops_the_line_only_while_its_command_lives() {
    let home = Home::new("unreadable", r#"{"total":1}"#);
    let file = |end: &str| home.0.join("commands").join(format!("1-1.{end}"));
    fs::create_dir_all(file("json")).unwrap();
    let run = || home.turn(&["x", "--", "echo", "done"]);
    assert_eq!(run().stderr, b"");
    assert!(home.turn(&["list"]).status.success());
    // It may hold the only place.
    let lock = fs::File::create(file("lock")).unwrap();
    lock.lock().unwrap();
    let mut waiting = home.start("x", "echo done");
    sleep(Duration::from_secs(3));
    assert!(waiting.try_wait().unwrap().is_none());
    drop(lock);
    assert!(waiting.wait().unwrap().success());
}

#[test]
fn turning_it_off_lets_new_commands_go_and_keeps_the_waiting_ones_in_line() {
    let home = Home::new("off", r#"{"total":1}"#);
    let mut first = home.start("x", "sleep 60");
    home.wait_for("running");
    let mut second = home.start("x", "exit 5");
    home.wait_for("waiting");
    assert!(home.turn(&["off"]).status.success());
    assert_eq!(home.start("x", "exit 6").wait().unwrap().code(), Some(6));
    assert!(second.try_wait().unwrap().is_none());
    assert!(
        home.turn(&["stop", &first.id().to_string()])
            .status
            .success()
    );
    first.wait().unwrap();
    assert_eq!(second.wait().unwrap().code(), Some(5));
}

#[test]
fn a_project_is_its_main_folder_and_can_have_less() {
    let home = Home::new("project", "{}");
    let main = home.0.join("mine");
    let tree = home.0.join("other tree");
    fs::create_dir(&main).unwrap();
    for args in [
        &["init", "-q"][..],
        &[
            "-c",
            "user.name=a",
            "-c",
            "user.email=a@b.invalid",
            "commit",
            "-q",
            "--allow-empty",
            "-mx",
        ],
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "other",
            tree.to_str().unwrap(),
        ],
    ] {
        git(&main, args);
    }
    let main_folder = spelled(&main);
    // Windows doesn't tell them apart.
    let main_folder = match cfg!(windows) {
        true => main_folder.to_uppercase(),
        false => main_folder,
    };
    home.set(&format!(
        r#"{{"total":4,"projects":[{{"folders":[{main_folder:?}],"total":1}}],"known":{{"mine":{main_folder:?}}}}}"#
    ));
    let start = |folder: &PathBuf, script: &str| {
        let mut command = home.command(TURN, &["x", "--", "sh", "-c", script]);
        command.current_dir(folder).spawn().unwrap()
    };
    let mut first = start(&main, "sleep 60");
    home.wait_for("running");
    let mut second = start(&tree, "exit 5");
    home.wait_for("allowed for this project");
    assert_eq!(start(&home.0, "exit 6").wait().unwrap().code(), Some(6));
    // In a folder that is no project, an agent works for its own.
    let mut third = home.command(TURN, &["x", "--", "sh", "-c", "exit 7"]);
    third.current_dir(&home.0).env("T3CODE_PROJECT_ID", "mine");
    let mut third = third.spawn().unwrap();
    sleep(Duration::from_millis(600 * PACE));
    assert!(third.try_wait().unwrap().is_none());
    assert!(second.try_wait().unwrap().is_none());
    assert!(
        home.turn(&["stop", &first.id().to_string()])
            .status
            .success()
    );
    first.wait().unwrap();
    assert_eq!(second.wait().unwrap().code(), Some(5));
    assert_eq!(third.wait().unwrap().code(), Some(7));
}

#[test]
fn only_what_needs_little_memory_and_processor_time_goes_past_a_full_line() {
    let home = Home::new("small", r#"{"total":1}"#);
    // Where the folder for such files is in a project, as a whole profile can be.
    git(&home.0, &["init", "-q"]);
    let folder = spelled(&home.0);
    let past = |program: &str, processor: u64| {
        format!(
            r#"{{"kind":"x","project":{folder:?},"program":"{program}","how":"ok","peak":1000,"processor":{processor}}}"#
        ) + "\n"
    };
    let history = home.0.join("history.jsonl");
    fs::write(
        &history,
        past("true", 1_000).repeat(3) + &past("sh", 60_000).repeat(3),
    )
    .unwrap();
    let go = |args: &[&str]| {
        let mut command = home.command(TURN, &[&["x", "--", "timeout", "60"], args].concat());
        command.current_dir(&home.0).spawn().unwrap()
    };
    let mut first = go(&["sleep", "60"]);
    home.wait_for("running");
    let mut busy = go(&["sh", "-c", "exit hunter2"]);
    assert!(go(&["true"]).wait().unwrap().success());
    home.wait_for("waiting");
    // It can't tell any more that it gave up, so another one has to.
    busy.kill().unwrap();
    busy.wait().unwrap();
    home.list();
    first.kill().unwrap();
    first.wait().unwrap();
    let kept = fs::read_to_string(&history).unwrap();
    let last = kept.lines().last().unwrap();
    for part in [
        r#""program":"sh""#,
        r#""how":"gave-up""#,
        r#""code":"total-full""#,
    ] {
        assert!(last.contains(part), "{last}");
    }
    assert!(!kept.contains("hunter2"));
}

/// Without systemd, or when it refuses, a command runs in its caller's group. Ending that group once
/// ended the agent that had called `turn`. The whole test runs in a group made for it, so that a
/// relapse can't reach whoever runs the tests.
#[cfg(unix)]
#[test]
fn without_a_group_of_its_own_it_never_touches_the_one_it_runs_in() {
    use std::os::unix::fs::PermissionsExt;
    let home = Home::new("foreign", r#"{"total":9}"#);
    let refusing = home.0.join("bin");
    fs::create_dir(&refusing).unwrap();
    let fake = refusing.join("systemd-run");
    fs::write(&fake, "#!/bin/sh\nexit 1\n").unwrap();
    fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
    // The number tells these from anyone else's.
    let nap = format!("sleep 48.{}", std::process::id());
    let script = format!(
        r#"sleep 47 & bystander=$!
        for how in none refused; do
            run() {{
                if [ $how = none ]; then env -u XDG_RUNTIME_DIR "$@"; else PATH={}:$PATH "$@"; fi
            }}
            run {TURN} x -- sh -c '{nap} & exit 3'; echo "$how ended $?"
            for signal in TERM KILL; do
                run {TURN} x -- sh -c '{nap} & {nap}' & sleep 0.7
                kill -$signal $(pgrep -P $! turn || echo $!); wait $!; sleep 1.5
                echo "$how $signal left $(pgrep -cxf '{nap}')"
            done
        done
        kill -0 $bystander && echo bystander lives; kill $bystander"#,
        refusing.display()
    );
    let unit = format!("--unit=turntest-{}.scope", std::process::id());
    let caged = [
        "--user",
        "--scope",
        "-q",
        "--collect",
        "--slice=turntest.slice",
        &unit,
    ];
    let is_there = Command::new("systemd-run")
        .args(["--user", "--scope", "-q", "--collect", "true"])
        .status();
    if !is_there.is_ok_and(|status| status.success()) {
        eprintln!("skipped: no systemd to make a safe place for this test");
        return;
    }
    let mut command = home.command("systemd-run", &caged);
    let output = command.args(["sh", "-c", &script]).output().unwrap();
    let said = String::from_utf8_lossy(&output.stdout);
    let expected = ["none", "refused"]
        .map(|how| format!("{how} ended 3\n{how} TERM left 0\n{how} KILL left 0\n"));
    assert_eq!(said, expected.concat() + "bystander lives\n", "{output:?}");
}

#[test]
fn stop_ends_only_the_named_command_and_a_limit_counts_at_once() {
    let home = Home::new("stop", r#"{"total":1}"#);
    let mut first = home.start("x", "trap '' TERM; sleep 60 & sleep 60");
    home.wait_for("running");
    let mut second = home.start("x", "exit 5");
    let mut third = home.start("x", "exit 6");
    home.wait_for("waiting");
    // The server shows the reason from the command's own file.
    let written = |id: u32| {
        let files = fs::read_dir(home.0.join("commands")).unwrap();
        let mut own = files
            .map(|file| file.unwrap().path())
            .filter(|path| path.to_str().unwrap().ends_with(&format!("-{id}.json")));
        fs::read_to_string(own.next().unwrap()).unwrap()
    };
    assert!(written(second.id()).contains(r#""code":"total-full""#));
    assert!(!written(first.id()).contains(r#""code""#));
    assert!(
        home.turn(&["stop", &second.id().to_string()])
            .status
            .success()
    );
    assert_eq!(second.wait().unwrap().code(), Some(143));
    assert!(first.try_wait().unwrap().is_none());
    home.set(r#"{"total":2}"#);
    assert_eq!(third.wait().unwrap().code(), Some(6));
    assert!(
        home.turn(&["stop", &first.id().to_string()])
            .status
            .success()
    );
    assert!(!first.wait().unwrap().success());
}

#[test]
fn a_memory_limit_for_all_holds_new_ones_back_but_never_for_good() {
    let home = Home::new("memory", r#"{"total":4,"memory":3221225472}"#);
    let go = |gigabytes: &str, script: &str| {
        home.command(
            TURN,
            &["x", "--memory", gigabytes, "--", "sh", "-c", script],
        )
        .spawn()
        .unwrap()
    };
    let release = home.0.join("release");
    let until = format!("until [ -e {} ]; do sleep 0.05; done", for_script(&release));
    let mut first = go("2", &until);
    home.wait_for("running");
    let mut second = go("2", "true");
    home.wait_for("of the 3.0 GB for heavy commands");
    // More counts at once, for what waits already.
    home.set(r#"{"total":4,"memory":4294967296}"#);
    assert!(second.wait().unwrap().success());
    // One within another would wait for the one around it, which waits for it.
    home.set(r#"{"total":4,"memory":1073741824}"#);
    let inner = format!("{} y --memory 1 -- true", for_script(TURN));
    let mut outer = go("1", &inner);
    // It asks for as much as the limit, so it waits until nothing else runs.
    home.wait_for("of the 1.0 GB for heavy commands");
    fs::write(&release, "").unwrap();
    assert!(first.wait().unwrap().success());
    assert!(outer.wait().unwrap().success());
    // It asks for more than the limit, and still gets its turn when it is alone.
    assert!(go("3", "true").wait().unwrap().success());
}
