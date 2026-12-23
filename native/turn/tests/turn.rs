//! Runs the built program the way scripts do, each test in a line of its own.

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

const TURN: &str = env!("CARGO_BIN_EXE_turn");

struct Home(PathBuf);

impl Home {
    fn new(name: &str, limits: &str) -> Self {
        let folder = std::env::temp_dir().join(format!("turn-{name}-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("limits"), limits).unwrap();
        Self(folder)
    }

    fn command(&self, program: &str, args: &[&str]) -> Command {
        let mut command = Command::new(program);
        command
            .args(args)
            .env("TURN_HOME", &self.0)
            .env("TURN_IDLE_SECONDS", "2")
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
                start.elapsed() < Duration::from_secs(20),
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
    let home = Home::new("kind", "total 4\ncheck 2\n");
    let log = home.0.join("log");
    let script = format!("echo + >>{0}; sleep 0.3; echo - >>{0}", log.display());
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
    let home = Home::new("own", "total 1\n");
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
    let home = Home::new("killed", "total 1\n");
    let mark = home.0.join("mark");
    let mut first = home.start("x", &format!("sleep 5; touch {}", mark.display()));
    home.wait_for("running");
    let mut waiting = home.start("x", &format!("touch {}", mark.display()));
    home.wait_for("waiting");
    waiting.kill().unwrap();
    first.kill().unwrap();
    waiting.wait().unwrap();
    first.wait().unwrap();
    let start = Instant::now();
    assert!(home.turn(&["x", "--", "true"]).status.success());
    assert!(start.elapsed() < Duration::from_secs(4));
    assert!(!mark.exists());
}

#[test]
fn commands_waiting_for_a_lock_held_further_back_do_not_block_the_line() {
    let home = Home::new("cycle", "total 2\n");
    let lock = home.0.join("lock");
    let lock = lock.to_str().unwrap();
    let script = format!("sleep 1; {TURN} x -- true");
    let mut holder = home
        .command("flock", &[lock, "sh", "-c", &script])
        .spawn()
        .unwrap();
    sleep(Duration::from_millis(300));
    let waiters: Vec<_> = (0..3)
        .map(|_| home.start("x", &format!("flock {lock} true")))
        .collect();
    assert!(holder.wait().unwrap().success());
    for mut waiter in waiters {
        assert!(waiter.wait().unwrap().success());
    }
}

#[test]
fn ending_turn_ends_everything_the_command_started() {
    let home = Home::new("rest", "total 1\n");
    let mark = home.0.join("mark");
    let script = format!("(trap '' TERM; sleep 7; touch {}) & wait", mark.display());
    let crashing = format!("(sleep 7; touch {}) & kill -9 $$", mark.display());
    assert_eq!(home.start("x", &crashing).wait().unwrap().code(), Some(137));
    let mut first = home.start("x", &script);
    home.wait_for("running");
    let id = first.id().to_string();
    assert!(Command::new("kill").arg(&id).status().unwrap().success());
    first.wait().unwrap();
    sleep(Duration::from_secs(5));
    assert!(!mark.exists());
}

#[test]
fn a_project_can_be_turned_off_or_held_to_less() {
    let home = Home::new("project", "total 2\ntotal 1 mine\n");
    let start = |project: &str, script: &str| {
        let folder = home.0.join(project);
        fs::create_dir_all(folder.join(".git")).unwrap();
        let mut command = home.command(TURN, &["x", "--", "sh", "-c", script]);
        command.current_dir(folder).spawn().unwrap()
    };
    let mut first = start("mine", "sleep 60");
    home.wait_for("running");
    let mut second = start("mine", "exit 5");
    home.wait_for("waiting");
    assert_eq!(start("other", "exit 6").wait().unwrap().code(), Some(6));
    assert!(second.try_wait().unwrap().is_none());
    assert!(home.turn(&["off", "--project", "mine"]).status.success());
    assert_eq!(second.wait().unwrap().code(), Some(5));
    assert!(
        home.turn(&["stop", &first.id().to_string()])
            .status
            .success()
    );
    first.wait().unwrap();
}

#[test]
fn stop_ends_only_the_named_command_and_a_limit_counts_at_once() {
    let home = Home::new("stop", "total 1\n");
    let mut first = home.start("x", "trap '' TERM; sleep 60 & sleep 60");
    home.wait_for("running");
    let mut second = home.start("x", "exit 5");
    let mut third = home.start("x", "exit 6");
    home.wait_for("waiting");
    assert!(
        home.turn(&["stop", &second.id().to_string()])
            .status
            .success()
    );
    assert_eq!(second.wait().unwrap().code(), Some(143));
    assert!(first.try_wait().unwrap().is_none());
    assert!(home.turn(&["limit", "total", "2"]).status.success());
    assert_eq!(third.wait().unwrap().code(), Some(6));
    assert!(
        home.turn(&["stop", &first.id().to_string()])
            .status
            .success()
    );
    assert!(!first.wait().unwrap().success());
}
