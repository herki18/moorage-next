# Build queue

Monitor and manage builds queued by the Linux build service across your connected computers.

- **Open Builds**: Click **Builds** beside **Usage** in the sidebar footer (web/desktop), open **Builds** beside **Usage** in navigation (in the tab bar or at the top of Settings on phones), or type **Builds** in the command palette.
- **Navigation indicator**: The **Builds** entry stays hidden when no connected computer has the build service installed, and shows a dot while builds are waiting or the queue is held. You can also hide it in **Settings → Appearance → Sidebar** (web/desktop) or **Settings → Navigation tabs** (mobile).

## Inspecting builds and logs

Select a computer from the environment switcher to inspect its build queue:

- **Memory**: Shows memory currently used by active builds, memory free for additional builds, and memory kept free for the system.
- **Active, waiting, and finished builds**: Lists who started each build (linked to the originating thread when started by an agent, or **You · terminal** when run directly), the project, the command, how long it waited or ran, peak memory, and why a queued build is waiting or a stopped one was stopped. Memory leaves out cached files the computer can drop at any time.
- **Live and historical logs**: Expand any running or finished build to read its output. Live logs stream new output without jumping while you read earlier lines, and recent build history and logs remain available after a build service restart.

## Stopping builds and holding the queue

People allowed to change a computer's settings can manage its queue from the Builds page:

- **Stop / Remove**: Stops an active build or removes a waiting build from the queue. The caller receives `[builds] stopped from the Builds page.` with a non-zero exit code.
- **Queue mode**: Switch the queue between **Running**, **Pause** (hold new builds while letting active builds finish), **Drain** (finish the builds already queued, hold new ones, then stay paused), and **Off** (run waiting and new builds directly, without the queue). Pause and Drain take an optional one-line reason, shown to waiting callers.

Guests and users without settings access on a computer can view its queue and logs, but cannot stop builds or change the queue mode.

## Ending or repeating a command

- **Your own builds**: Pressing Ctrl-C, closing the terminal, or ending the command another way stops the build or takes it out of the queue. If another of your terminals follows the same build, it carries on.
- **Agents' builds**: A build an agent started carries on when its command is cut off, for example by a timeout, so the agent can run the command again and pick up where it left off.
- **Running the same command again**: It joins the build that is already going when nothing changed. If the code or the build settings changed, or the project isn't in a git repository, it gets its own build after the current one, with one line saying why. Changes outside the project's repository, and in files git ignores, aren't noticed.

## Where builds are written

A queued build writes to the same folder it would without the queue, including one set with `CARGO_TARGET_DIR` or `--target-dir`. Builds that write to the same folder take turns, so projects sharing one build one at a time.

## Memory and processor use

- **Shared limit**: All running builds together stay under a memory limit that leaves room for your other programs, and they don't use swap. The limit moves as other programs need more or less.
- **Your own limit**: A build started under a stricter memory limit, for example with `systemd-run --user --scope -p MemoryMax=1G cargo build`, is held to it. The [memory limit of the agent](./background-service.md#memory-limits-for-agents) that started a build doesn't count.
- **Out of memory**: A build that reaches a limit is stopped. The command ends with exit code 137 and a `[builds] stopped: out of memory` line, and the Builds page shows the same reason.
- **Processor**: Builds give way when other programs want the processor.

These limits need systemd user sessions. Without them, builds still queue but aren't limited or measured.

## Projects that pin a .NET SDK

Type plain `dotnet`, even when a project's `global.json` pins an SDK that only one of your .NET installs has: the stand-in picks the first install that can satisfy it, looking along `PATH`, then in `DOTNET_ROOT` and `~/.dotnet`. Calling an install by its full path skips the queue.

## Installation on Linux

Installing or repairing Moorage Next on Linux with `scripts/moorage-next/install.sh` sets up the build service automatically:

- **Independent background service**: Runs as its own systemd user unit (`moorage-next-builds.service`), enabled to start at boot without Moorage Next being opened. User lingering is required so it starts before you log in (which also starts your other enabled user services at boot); the installer enables it or prints the `sudo loginctl enable-linger` command if your account needs administrator approval.
- **Automatic `cargo` and `dotnet` stand-ins**: Places stand-in `cargo` and `dotnet` commands (and the `t3-build-service` CLI) ahead of real toolchains on `PATH` for new login and interactive shells, and Moorage Next automatically prepends them to its own `PATH` at startup for agent processes.
- **Survives Moorage Next restarts and updates**: Restarting or updating Moorage Next never interrupts active builds; after an update refreshes the build service binaries, the running service restarts itself cleanly once idle to pick up the new version. Re-running `install.sh` repairs the unit, stand-ins, and shell `PATH` entries without duplicating them.

## Turning off or removing the build service

- **Turn off temporarily**: Switch the queue mode to **Off** on the Builds page, or run `t3-build-service queue off` in a terminal. Builds run directly while the service and stand-ins stay installed; run `t3-build-service queue on` (or choose **Running**) to re-enable queueing.
- **Remove completely**: Run `scripts/moorage-next/install.sh --uninstall-builds` (or `curl -fsSL https://raw.githubusercontent.com/herki18/moorage-next/main/scripts/moorage-next/install.sh | bash -s -- --uninstall-builds`). This stops, disables, and removes `moorage-next-builds.service`, removes the stand-in binaries and shell `PATH` blocks, and leaves Moorage Next running. Recent build history stays in `~/.local/state/moorage-builds` unless you delete that folder; restart `moorage-next.service` and open a new terminal to drop the removed `PATH` entry.
