# Running T3 Code in the background

Run T3 Code as a background user service on Linux, macOS, or Windows so your host stays reachable without keeping a terminal open.

## Manage the service

Install the `t3` CLI first ([Command line](./install.md#command-line)), then run these commands on the host machine:

| Task                                    | Command                                                   |
| --------------------------------------- | --------------------------------------------------------- |
| Set up access from other devices        | `t3 up`                                                   |
| Check how other devices reach it        | `t3 status`                                               |
| Install and start (or repair)           | `t3 service install`                                      |
| Check status and log path               | `t3 service status`                                       |
| Update to a newer release               | `t3 update`                                               |
| Restart                                 | `t3 service restart`                                      |
| Stop and remove from startup            | `t3 service uninstall`                                    |
| Remove service, launcher, and downloads | `t3 uninstall` (keeps `~/.t3/userdata` and `service.env`) |

- Pairing codes are never written to logs; run `t3 pair` or `t3 up` on the host to connect a device.
- `t3 update` asks before restarting (pass `--yes` in scripts). Pin a version with `t3 update 0.0.42`, switch tracks with `--channel nightly`, or downgrade with `--allow-downgrade`.

## Local network access

With T3 Connect on, your signed-in desktop and mobile apps connect directly over your LAN or Tailscale when they can reach the host there, and through T3 Connect otherwise. There is nothing to turn on. A Linux virtual machine opens only Tailscale by itself, because its other network can belong to a hosting provider. If it is on your own LAN, run `t3 up --lan`. Direct connections use plain HTTP, so on a network you don't trust, add `T3CODE_HOST=127.0.0.1` to `service.env` to keep every connection inside T3 Connect. Hosted `app.t3.codes` always uses T3 Connect.

To pair devices over your LAN or tailnet without T3 Connect, run `t3 up --lan` (sets `T3CODE_LAN=true` in `service.env`), or `t3 up --no-lan` to stop. `T3CODE_HOST` overrides `T3CODE_LAN`.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your T3 home directory (`~/.t3/service.env` by default). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
T3CODE_PORT=3773
T3CODE_HOST=127.0.0.1
```

- `PATH`, `T3CODE_HOME`, `T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `t3 service restart` after editing (and `chmod 600 ~/.t3/service.env` if it holds secrets).

## Platform support

- **Linux**: Requires systemd user services with lingering enabled so T3 Code starts at boot and survives logout.
- **macOS**: Starts at login, stops at logout. Keep the Mac logged in and awake for unattended access. If agents can't read Desktop/Documents/Downloads, grant Full Disk Access to the `t3` path in `~/Library/LaunchAgents/com.t3tools.t3code.service.plist`. That path stays the same across updates, so the grant carries over; a service installed by an older version moves to it on its next update and needs the grant once more.
- **Windows**: Runs windowless via Task Scheduler (`t3code-<domain>-<user>`) while signed in and auto-restarts on exit. Lock the screen instead of signing out for unattended access.

> Note: Signing out of T3 Connect does not stop or uninstall the background service.

## Keep the server responsive under memory pressure (Linux)

On Linux, agents run at lower priority than the server, but heavy memory use can still trigger the OOM killer. Run as your normal user:

```sh
t3 service protect
```

It previews system changes, asks for confirmation and `sudo`, and optionally protects Tailscale and SSH too. Run `t3 service restart` for OOM-killer protection to take effect, or `t3 service protect --undo` to remove it.

### Memory limits for agents

Each agent, together with everything it starts, has a memory limit, and so do all agents of one server together. A second copy of the app on the same computer has limits of its own, for its own agents. The limits follow the computer's memory, with nothing to set up. On Linux they are:

| Computer's memory | One agent | All agents together |
| ----------------- | --------- | ------------------- |
| 16 GB             | 6.0 GB    | 9.6 GB              |
| 32 GB             | 8.6 GB    | 19.2 GB             |
| 64 GB             | 17.3 GB   | 38.4 GB             |

To change a limit or go back to these, open [**Builds → Limits**](./builds.md#limits) on any device. A change counts at once, also for agents that run.

At a limit, Linux ends the process that uses the most memory, normally the command that ran away, and the agent carries on. The thread says that a command was stopped and what the limit was, the agent is told too, and **Builds → Ended** lists it for two weeks. Terminals you open and the OpenCode service count towards the limit for all agents, and terminals have no limit of their own. Commands started with [`turn --memory`](./builds.md) and builds in the older build queue have their own limit instead.

On Linux, these limits need systemd user sessions.

On Windows, the limits count the memory that programs reserve, which is often far more than they use, so they are higher: on a computer with 64 GB, 22.4 GB for one agent and 44.8 GB for all. Windows ends nothing at a limit. It refuses more memory, and most programs then fail by themselves. The thread and the agent are told that memory was the reason, and which program held the most. If the agent itself ends, its threads say so and wait for your next message. .NET programs stop at three quarters of the limit with an `OutOfMemoryException`, which is not reported. Terminals you open and the OpenCode service have no limit and don't count. The same goes for a program that an agent has Windows start for it, through a scheduled task or WMI: it also goes on when the server ends. Python from the Microsoft Store runs apart from its agent too, but is found and gets the limit of one agent for itself, and ends with its agent; **Limits** names any program that Windows keeps out of the limits. Muse Code joins its limits just after it starts, so on a busy computer it can miss the limit for all agents; its own limit still holds. If you gave Windows a small fixed page file, or none, lower the limits: other programs could otherwise be refused memory first.

Your other programs may leave less free than these limits allow. So when the whole computer has less than a sixteenth of its memory free, or less than 4 GB on one with 64 GB or more, one program that agents started is ended, whatever the limits say: the one that uses the most memory, not counting what it has only reserved. The thread and the agent are told. Agents themselves and programs that use less than 1 GB are spared. The next one is ended only if that was not enough. If it freed little, because your own programs hold the memory, the others are left alone for 10 minutes. If they grow by 1 GB together in that time, the one that grew most is ended.

When the host is in trouble, the sidebar (or a pill at the bottom of the thread
list on mobile) says so: **Low on memory** (this can happen before
memory runs out), **Almost out of disk space** (where T3 Code keeps its data and
worktrees), **Machine overloaded** (work waiting for a CPU), or **Disk I/O waits**
(some tasks are waiting for disk reads or writes).
A machine that is merely busy shows nothing. With several machines in trouble,
one notice covers them all. On Linux the warning names the agents using the most
memory or CPU, and you can force stop one there to free the machine for the
rest. Their threads also show a warning icon in the thread list.

You can hide the notice until the problem clears, for an hour, or until tomorrow
(on mobile, swipe the pill away to hide it until the problem clears). Hiding
lasts only on that device, and a different problem always shows. A notice hidden
until the problem clears also shows again if the problem comes back later, or if
no device was connected to that machine for a while. The thread warning icons
stay. A machine running an older T3
Code can't tell when a problem clears, so there only the timed choices are
offered and a swipe hides the pill for an hour.

## Keep tests from using the whole processor

Test and build programs usually start one worker for every processor thread, so a few agents testing at once can overload the computer. Moorage Next has the .NET builds and tests and the Rust tests of agents use a quarter of the threads. Change the number for a computer, or switch the limit off, under **Settings > Maintenance > Workers for agents' tests and builds** or on the [Builds page](./builds.md#limits). It applies to agents started after the change; for Cursor and OpenCode, which run one program for all their threads, when that program next starts. Terminals you open are not limited.

A command that asks for its own number gets it. The one exception is a `RUST_TEST_THREADS` entry in a project's Cargo configuration: put `force = true` on it if its tests must run one by one.

Other test programs have no setting that leaves a project's own choice alone. Let the project follow the number instead, for example in a Vitest configuration:

```ts
maxWorkers: Number(process.env.MOORAGE_AGENT_WORKERS) || undefined,
```

## Troubleshooting

Run `t3 service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run T3 Code as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                           |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status t3code.service`, then run `t3 service install`.                                                      |
| `restart-pending`                      | Run `t3 service restart` to switch to the newly installed version.                                                                              |

For T3 Connect issues, see [T3 Connect troubleshooting](./t3-connect-troubleshooting.md).

## Reclaim database space

T3 Code automatically prunes old internal history while keeping conversations. To keep large databases small, turn on **Settings → Labs → Delete old tool calls** on each machine. Once its database passes 1 GiB, T3 Code then permanently deletes tool calls, their output and reasoning that nobody has needed for a while:

- **Subagents:** after 2 days without activity. The parent thread keeps the prompt and the answer.
- **Other threads:** after 30 days without activity.
- **Compacted threads:** 2 days after a compaction, long tool input and output from before it goes. The calls stay with the start and end of a long input, and commands keep the last 2,000 characters of their output.

Messages, answers, plans, failed steps, checkpoints, rendered pages, side chats and anything a live fork still shows stay. Turning it off stops the deletion but does not bring anything back. The provider's own session files are separate and are not changed.

With or without it, very long tool input and output is shortened when it is saved.

T3 Code returns freed space to the disk in the background while you keep working. With 1 GiB or more to return, that takes minutes to a few hours. To get it back at once, use **Reclaim** in **Settings → Maintenance** on any client. T3 Code on that machine goes offline for a few minutes, and running agents stop. Databases from older versions never shrink on their own until you do this once.

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
t3 doctor          # Interactive repair (auto-stops/restarts a background service)
t3 doctor --dry-run
t3 doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `t3 doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
