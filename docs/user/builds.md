# Heavy commands on your computers

Type checks, builds and large test runs of several agents can fill a computer's memory together. On Linux and Windows, Moorage Next brings `turn`: a command started with it waits until the computer has room, then runs in a memory group of its own. The **Builds** page shows what runs and waits on each computer, and holds the limits.

- **Open Builds**: Click **Builds** beside **Usage** in the sidebar footer (web/desktop), open **Builds** beside **Usage** in navigation (in the tab bar or at the top of Settings on phones), or type **Builds** in the command palette. Pick the computer at the top of the page.
- **Navigation indicator**: The **Builds** entry stays hidden while no connected computer takes turns, and shows a dot while something waits. You can also hide it in **Settings → Appearance → Sidebar** (web/desktop) or **Settings → Navigation tabs** (mobile).

## What the page shows

Every list has one line for each entry; the arrow at its start opens the rest, and a search field above finds threads, projects and commands or folders. A number beside **Now** says how much runs and waits. A dot on a part means that something there is worth a look: something stuck or taking turns switched off, a command that failed since you opened the page, or a disk that is almost full.

- **Now**: The computer's memory, with the share of heavy commands and of agents. What runs, with the memory it uses, and what waits, with its place in line and the reason. A command that has done nothing for a minute, or was paused, stands first: others may take its place until it goes on. **Stop** and **Remove** ask once: press again within a few seconds. **Not in line** lists commands of agents that use at least 2 GB without having taken a turn. Some agents don't tell which thread a command belongs to; it then says **Unknown thread**.
- **Limits**: How many heavy commands may run at once, for the computer and for each project, and how much memory agents and heavy commands use and may use.
- **Ended**: When a command started, how long it waited and ran, how much memory and processor time it used, and how it ended. Beside the newest it keeps, for a day, what was stopped, ran out of memory or gave up waiting, and the newest that failed. A command that **gave up waiting** never started, because the program that asked for it was ended first; open it to see how long it waited and for what. Runs of the same command that worked are one line, such as **×6**, up to a run that failed; open it to see each. **Failed** shows only those. It also lists programs of agents that the system ended because memory ran out, or that ended themselves when Windows gave them no more, with the thread, the program and the limit it reached, for two weeks.
- **Storage**: [What agents left on the disks](#storage), how much room it takes, and where new things go.

People allowed to change a computer's settings can stop a command, take it out of the line, and change limits. Everyone else sees the project, the kind of command, the program's name and the numbers, but not the whole command or whose thread it is, and can't change anything.

## Limits

- **How many may run at once**: The first number counts all heavy commands together. If you don't set it, it is half the processor's threads. Each kind of command, such as `typecheck`, can have a lower number of its own; a kind appears once it was used. 0 holds new commands until you raise it. A change counts at once, also for what waits already. Commands that turned out to need little memory and little processor time don't count in the first number.
- **Projects**: Every project can have limits of its own, which count besides those of the computer, or be switched off, so that its commands run straight away. Clones and worktrees of one repository are one project, and a submodule shares the switch and limits of the project around it. A command that an agent starts in some other folder, such as a copy it made, counts for the project of its thread. Cursor, OpenCode 2 and external OpenCode servers can't be told which project that is, so there it counts for the folder.
- **Off for a computer**: Switch **Take turns** off, or run `turn off` in a terminal; it is the same switch. New commands then start at once. What waits already stays in line, and a memory limit a command asked for still holds. `turn on` switches it on again.
- **All computers**: Switches every connected computer and names those it couldn't reach. One that was offline isn't changed when it comes back: the page shows which are on and which are off.
- **Agents**: How many [workers](./background-service.md#keep-tests-from-using-the-whole-processor) their tests and builds start.
- **Memory**: The most one agent, all agents together, and all heavy commands together may use, beside what they use now. Pick another size, or **Default** to go back; it counts at once, also for agents that run. If agents already use more than the new limit, the page asks first, because the system may end their largest programs. On Windows they get no more memory then, and may fail. See [memory limits for agents](./background-service.md#memory-limits-for-agents).
- **Memory of heavy commands**: Without a limit, commands wait only until the computer has room. With one, a new command that says how much memory it needs also waits until it fits under the limit together with those that run. Commands that turned out to need little don't count here either. Nothing that runs is ended for it, and a command that needs more than the limit runs when no other large one does.

The limits are kept in `~/.config/turn/settings.json` as well, where `turn` reads them. You can edit that file: what you change there shows on the page and is kept. If it can't be read, `turn` goes by its usual limits, and the page says so and leaves the file alone.

If several Moorage Next servers run on one computer, the first one keeps its limits. The others show them, and say so.

Taking turns works on Linux and Windows. On macOS it doesn't yet, and the page says so; the limit on workers works there as well.

## Use `turn` in a project's scripts

Put it in front of the heavy command in the project's own script, so that everyone who runs the script waits, agents and people alike:

```sh
turn typecheck --memory 4 -- npx tsc --noEmit
```

- `typecheck` is the kind: any word you like. Commands of the same kind share a limit.
- `--memory` is optional. The command then also waits until that many gigabytes are free, and may use no more. Without it, the command only takes a place.
- Output and exit code are the command's own. If a computer may not have `turn`, let the script test for it first: `command -v turn`, or `Get-Command turn` in PowerShell.
- A person who types the command in a terminal doesn't wait, but takes a place that counts for the others.
- On Windows, the number counts the memory that programs reserve, which is more than they use: ask for about half as much again. At the limit Windows ends nothing: it refuses, and the command fails by itself. .NET programs already stop at three quarters of the number, and **Ended** then only says that the command failed.
- When the command ends, so does everything it started. Don't use `turn` for something that is meant to go on, such as a dev server.
- Waiting counts towards an agent's time limit. If its command is cut off while waiting, the same command from the same folder gets its place back for ten minutes.

`turn list` shows the line in a terminal, `turn stop` with the number from that list ends a command, and `TURN_OFF=1` in front of a command skips the wait once. Agents learn the rest from `turn help`. Notes for agents about one computer go in `~/.config/turn/notes.md`, which `turn help` prints too; don't put secrets there.

Git Bash on Windows rewrites words that start with a slash for every program of Windows, and `turn` is one: `/api` becomes `C:/Program Files/Git/api`. Put `MSYS_NO_PATHCONV=1` in front of the command if a script needs such a word as it is.

On Windows, these files are in your user folder, such as `C:\Users\you\.config\turn`. Agents find `turn` there by its name. Your own terminal doesn't: the program is in `runtime\turn\bin` in the data folder of Moorage Next, usually `%LOCALAPPDATA%\MoorageNext\home`.

## Storage

**Storage** on the Builds page lists the clones, worktrees and temporary files of a computer, with the largest first: how much room each takes, its project and thread, when it was last used, and what in it is only there: files that weren't committed or that Git was told to leave out, commits that weren't pushed, and work that is half done. Clones and worktrees of your projects are listed wherever they are, also those Moorage Next didn't make.

Opening the page starts to measure sizes, after everything else the computer does, and that goes on when you close it. With many folders the first time takes minutes; the page says how many are done, and until then the sum and **Finished** are only a part. Nothing is measured before somebody opens the page. Sizes are kept for a day, or until a thread worked there again, so the page says how old each one is. Files that several folders share, as package managers do, count in each of them; the page then says how much is shared. **Up to** means that the disk can share more without telling.

**Finished** shows the worktrees nobody works in where every file is committed and nothing in Git is half done. One with an ignored file such as `.env`, with commits on no branch or with changes Git was told not to show isn't among them; **All** says why.

### One folder for what agents make

Set **Folder for agents' files** to have new clones, worktrees and temporary files together, on a disk with room. Without it, they go to the data folder of Moorage Next, and new clones to the folder you pick. **Worktree location** in Settings then shows the `worktrees` folder in it, and changes with it. A place you set for worktrees or clones yourself stays as it is. Nothing that exists is moved, and worktrees in an earlier folder are still used and cleaned up.

Keep the path short: with more than about 49 characters, some programs, such as Chrome, can't use it for temporary files. The page says so, and agents keep the computer's usual folder for them until you choose a shorter one. The folder can't be a whole disk, in memory, or inside a Git repository.

### Temporary files

Each thread's agent, and everything it starts, gets a folder of its own for temporary files, on disk instead of in memory. If a folder called `tmp` is already there, that one is left alone, and `moorage-tmp` is used.

On Linux, a thread's folder is cleared by itself once the thread has been finished, archived or deleted for 7 days and nothing in the folder has changed for as long. Moorage Next looks once an hour. Choose other days, or **Never**, at **Clear temporary files of finished threads** on the Storage page. If you go on with a thread after that, its agent starts with an empty folder.

A folder stays, however old it is, when:

- its thread, or for a helper or a side chat any thread above it, is still open, or its agent still runs. A helper that a thread on another computer started counts as open;
- a scheduled task that is switched on continues in the thread, or the thread has a goal that isn't reached;
- a program has something in it open, works in it, or was started to put its temporary files there. Programs of other users, such as some containers, can't be seen;
- a Git repository or worktree is anywhere in it, or something in it is write-protected, belongs to another user of the computer, or can't be read;
- Moorage Next didn't make it, or doesn't know its thread. The folder that several agents share always stays.

On Windows and macOS no temporary files are cleared, and the setting isn't shown. This setting clears nothing else: clones, worktrees and builds stay.

Terminals you open keep the computer's usual folder. So do programs that always write to `/tmp`. Cursor doesn't say which thread its commands belong to, so its files go to a folder shared by several agents, as do those that Codex, and Antigravity on Linux and macOS, make for themselves. Programs installed as Snap or Flatpak may not be able to open files in these folders.

### Rust builds

Some computers send all Rust builds to one folder, with `CARGO_TARGET_DIR`. Agents don't follow that: each worktree keeps its own `target`, so projects don't wait for each other, and the builds are where their code is. The first build in each worktree takes longer and needs its own room. Switch **Rust builds in their worktree** off, for the computer or for one project, to do as the computer says. The switch shows only on computers that name such a folder.

Codex starts login shells, which can set that folder again. Its builds then stay in the worktree only for projects with a `Cargo.toml` at the top and no target folder of their own in Cargo's configuration.

**Faster repeated Rust builds** is on as usual. Off, Rust keeps no extra files for it, which are often half of a build's size. It counts for agents that start after that.

## The older build queue

On Linux, `cargo` and `dotnet` still go through the build queue Moorage Next had before `turn`. Where it is installed and has something to show, or is held, the page has it under **Now** as **Older build queue**. If it isn't running, one line there says so. The rest of this page is about that queue.

### What goes through the queue

- **`cargo` and `dotnet`**: Type them as usual. Heavy commands take turns; small ones, such as `cargo fmt`, run directly.
- **Any other command**: Put `t3-build-service run --` in front of it:

  ```sh
  t3-build-service run --memory 6 --name "type check" -- npx tsc --noEmit
  ```

  You get its live output and its real exit code. `--memory` is optional: the least memory to keep free for it, in gigabytes, up to what this computer can give. `--name` is what the Builds page shows. `--lock` makes it take turns with `cargo`, `dotnet` and other `--lock` commands in the same checkout. Piped input works; the keyboard doesn't. Commands it starts don't wait again, so queue a whole script rather than each step in it.

- **Programs you add**: Teach the queue a program once, and everyone's use of it takes turns from the next command. Nothing restarts.

  ```sh
  t3-build-service add ng --heavy build,test --memory 3   # only these first words wait
  t3-build-service explain -- ng build                    # what would happen, without running it
  t3-build-service list
  t3-build-service remove ng
  ```

  A shell that used the program before needs `hash -r` after you add or remove it. `--light serve,lint` does the opposite: everything except those words waits. Without either, every use waits. Here `--memory` is only a first guess; the queue learns the real figure.

Only programs typed by name are caught. A program started by its full path, by `npx`, or by a package script from `node_modules/.bin` isn't, which is how most web tools start: use `run` for those. Programs that everything depends on, such as shells, Git, Node and Python, can't be added.

An added program looks installed to everyone who shares the queue. Where it isn't, it ends with exit code 127, so scripts that test for it and fall back to something else, such as `npx`, stop working there. Give programs with many small commands, such as `make`, `docker`, `go` or `uv`, a `--heavy` list.

The list is a small text file, `~/.local/state/moorage-builds/programs.conf`. A damaged line is ignored with a message, and that program runs directly.

### What agents are told

Moorage Next only tells agents that this computer has a build queue and that `t3-build-service guide` explains it. The guide has two parts:

- **How the queue works**: the same on every computer, and updated with the queue.
- **Notes for this computer**: whatever you or your agents write in `~/.local/state/moorage-builds/notes.md`, one line per fact. Use it for things other agents should know here, such as a graphics card that doesn't work, or how much memory one project's tests need on this computer. Changes count the next time an agent reads the guide, and updates leave the file alone. Don't put secrets in it.

How a project is built stays in the project itself.

To see the queue in a terminal, run `t3-build-service status`; `t3-build-service stop <number>` ends a build you asked for.

### Inspecting builds and logs

Select a computer from the environment switcher to inspect its build queue:

- **Memory**: Shows memory currently used by active builds, memory free for additional builds, and memory kept free for the system.
- **Active, waiting, and finished builds**: Lists who started each build (linked to the originating thread when started by an agent, or **You · terminal** when run directly), the project, the command, how long it waited or ran, peak memory, and why a queued build is waiting or a stopped one was stopped. Memory leaves out cached files the computer can drop at any time.
- **Live and historical logs**: Expand any running or finished build to read its output. Live logs stream new output without jumping while you read earlier lines, and recent build history and logs remain available after a build service restart.

### Stopping builds and holding the queue

People allowed to change a computer's settings can manage its queue from the Builds page:

- **Stop / Remove**: Stops an active build or removes a waiting build from the queue. The caller receives `[builds] stopped from the Builds page.` with a non-zero exit code.
- **Queue mode**: Switch the queue between **Running**, **Pause** (hold new builds while letting active builds finish), **Drain** (finish the builds already queued, hold new ones, then stay paused), and **Off** (run waiting and new builds directly, without the queue). Pause and Drain take an optional one-line reason, shown to waiting callers.

Guests and users without settings access on a computer can view its queue and logs, but cannot stop builds or change the queue mode.

### Order and quiet builds

- **Turns**: Up to four builds run at once, while there is memory for them. The oldest goes first, and newer builds don't take a folder an older one is waiting for.
- **Memory**: The first run of a build reserves 4 GB. Later runs reserve what earlier ones used, and at least 1 GB after a single run.
- **Large builds**: A build waiting for memory keeps newer ones out for 10 minutes, then lets them by for 10, and so on. One that needs more than is ever free can't stop everyone, and still gets its turn.
- **Memory nearly gone**: When nothing is building and there is no sensible room to start, builds wait up to 5 minutes together and then start anyway.
- **Quiet builds**: A build is stopped after 20 minutes with no output and no processor use. A long test that prints nothing but keeps working is left alone.

### Ending or repeating a command

- **Your own builds**: Pressing Ctrl-C, closing the terminal, or ending the command another way stops the build or takes it out of the queue. If another of your terminals follows the same build, it carries on.
- **Agents' builds**: A build an agent started carries on when its command is cut off, for example by a timeout, so the agent can run the command again and pick up where it left off. After 60 minutes without anyone following it, it is stopped. A command that got its input from a pipe or a file can't be picked up again, so it ends with the command that gave it. Stopping a thread doesn't stop a build that is already running: stop that on the Builds page.
- **Running the same command again**: It joins the build that is already going when nothing changed. If the code or the build settings changed, or the project isn't in a git repository, it gets its own build after the current one, with one line saying why. Changes outside the project's repository, and in files git ignores, aren't noticed.

### Where builds are written

A queued build writes to the same folder it would without the queue, including one set with `CARGO_TARGET_DIR` or `--target-dir`. Builds that write to the same folder take turns, so projects sharing one build one at a time.

### Memory and processor use

- **Shared limit**: All running builds together stay under a memory limit that leaves room for your other programs, and they don't use swap. The limit moves as other programs need more or less.
- **Your own limit**: A build started under a stricter memory limit, for example with `systemd-run --user --scope -p MemoryMax=1G cargo build`, is held to it. The [memory limit of the agent](./background-service.md#memory-limits-for-agents) that started a build doesn't count.
- **Out of memory**: A build that reaches a limit is stopped. The command ends with exit code 137 and a `[builds] stopped: out of memory` line, and the Builds page shows the same reason.
- **Whole computer out of memory**: The system ends a build before an agent.
- **Processor**: Builds together get as much as all agents together, and both give way to your other programs.

These limits need systemd user sessions. Without them, builds still queue but aren't limited or measured.

### Projects that pin a .NET SDK

Type plain `dotnet`, even when a project's `global.json` pins an SDK that only one of your .NET installs has: the stand-in picks the first install that can satisfy it, looking along `PATH`, then in `DOTNET_ROOT` and `~/.dotnet`. Calling an install by its full path skips the queue. Scripts that follow the `dotnet` command to its folder find the first .NET install on your `PATH`, as they would without the queue; re-run the installer after moving that install.

### Installation on Linux

Installing or repairing Moorage Next on Linux with `scripts/moorage-next/install.sh` sets up the build service automatically:

- **Independent background service**: Runs as its own systemd user unit (`moorage-next-builds.service`), enabled to start at boot without Moorage Next being opened. User lingering is required so it starts before you log in (which also starts your other enabled user services at boot); the installer enables it or prints the `sudo loginctl enable-linger` command if your account needs administrator approval.
- **Automatic `cargo` and `dotnet` stand-ins**: Places stand-in `cargo` and `dotnet` commands (and the `t3-build-service` CLI) ahead of real toolchains on `PATH` for new login and interactive shells, and Moorage Next automatically prepends them to its own `PATH` at startup for agent processes.
- **Survives Moorage Next restarts and updates**: Restarting or updating Moorage Next never interrupts active builds; after an update refreshes the build service binaries, the running service starts nothing new, lets running builds finish, and restarts. Waiting commands keep their place. If running builds take longer than 15 minutes, new ones start again, and the next attempt comes an hour later or as soon as nothing runs. Re-running `install.sh` repairs the unit, stand-ins, and shell `PATH` entries without duplicating them.

### Turning off or removing the build service

- **Turn off temporarily**: Switch the queue mode to **Off** on the Builds page, or run `t3-build-service queue off` in a terminal. Builds run directly while the service and stand-ins stay installed; run `t3-build-service queue on` (or choose **Running**) to re-enable queueing.
- **Remove completely**: Run `scripts/moorage-next/install.sh --uninstall-builds` (or `curl -fsSL https://raw.githubusercontent.com/herki18/moorage-next/main/scripts/moorage-next/install.sh | bash -s -- --uninstall-builds`). This stops, disables, and removes `moorage-next-builds.service`, removes the stand-in binaries and shell `PATH` blocks, and leaves Moorage Next running. Recent build history stays in `~/.local/state/moorage-builds` unless you delete that folder; restart `moorage-next.service` and open a new terminal to drop the removed `PATH` entry.
