# Build queue

Monitor and manage builds queued by the Linux build service across your connected computers.

- **Open Builds**: Click **Builds** beside **Usage** in the sidebar footer (web/desktop), open **Builds** beside **Usage** in navigation (in the tab bar or at the top of Settings on phones), or type **Builds** in the command palette.
- **Navigation indicator**: The **Builds** entry stays hidden when no connected computer has the build service installed, and shows a dot while builds are waiting or the queue is held. You can also hide it in **Settings → Appearance → Sidebar** (web/desktop) or **Settings → Navigation tabs** (mobile).

## Inspecting builds and logs

Select a computer from the environment switcher to inspect its build queue:

- **Memory**: Shows memory currently used by active builds, memory free for additional builds, and memory kept free for the system.
- **Active, waiting, and finished builds**: Lists who started each build (linked to the originating thread when started by an agent, or **You · terminal** when run directly), the project, the command, how long it waited or ran, peak memory, and why a queued build is waiting.
- **Live and historical logs**: Expand any running or finished build to read its output. Live logs stream new output without jumping while you read earlier lines, and recent build history and logs remain available after a build service restart.

## Stopping builds and holding the queue

People allowed to change a computer's settings can manage its queue from the Builds page:

- **Stop / Remove**: Stops an active build or removes a waiting build from the queue. The caller receives `[builds] stopped from the Builds page.` with a non-zero exit code.
- **Queue mode**: Switch the queue between **Running**, **Pause** (hold new builds while letting active builds finish), **Drain** (finish queued builds and reject new ones), and **Off** (reject all new builds), with an optional one-line reason shown to waiting callers.

Guests and users without settings access on a computer can view its queue and logs, but cannot stop builds or change the queue mode.

## Installation on Linux

Installing or repairing Moorage Next on Linux with `scripts/moorage-next/install.sh` sets up the build service automatically:

- **Independent background service**: Runs as its own systemd user unit (`moorage-next-builds.service`), enabled to start at boot without Moorage Next being opened. User lingering is required so it starts before you log in (which also starts your other enabled user services at boot); the installer enables it or prints the `sudo loginctl enable-linger` command if your account needs administrator approval.
- **Automatic `cargo` and `dotnet` stand-ins**: Places stand-in `cargo` and `dotnet` commands (and the `t3-build-service` CLI) ahead of real toolchains on `PATH` for new login and interactive shells, and Moorage Next automatically prepends them to its own `PATH` at startup for agent processes.
- **Survives Moorage Next restarts and updates**: Restarting or updating Moorage Next never interrupts active builds; after an update refreshes the build service binaries, the running service restarts itself cleanly once idle to pick up the new version. Re-running `install.sh` repairs the unit, stand-ins, and shell `PATH` entries without duplicating them.

## Turning off or removing the build service

- **Turn off temporarily**: Switch the queue mode to **Off** on the Builds page, or run `t3-build-service queue off` in a terminal. Builds run directly while the service and stand-ins stay installed; run `t3-build-service queue on` (or choose **Running**) to re-enable queueing.
- **Remove completely**: Run `scripts/moorage-next/install.sh --uninstall-builds` (or `curl -fsSL https://raw.githubusercontent.com/herki18/moorage-next/main/scripts/moorage-next/install.sh | bash -s -- --uninstall-builds`). This stops, disables, and removes `moorage-next-builds.service`, removes the stand-in binaries and shell `PATH` blocks, and leaves Moorage Next running. Recent build history stays in `~/.local/state/moorage-builds` unless you delete that folder; restart `moorage-next.service` and open a new terminal to drop the removed `PATH` entry.
