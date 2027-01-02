# Running T3 Code in the background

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

## Use the desktop app on the same computer

Only one server can use a T3 home at a time. If the service is already running when you open the desktop app, choose **Turn off and open**. This turns off **Settings → Environments → Local environment** and leaves the service running.

If your projects don't appear, sign in to T3 Connect, or run `t3 pair` and add the link in **Settings → Environments**. To go back to the app's own server, run `t3 service uninstall`, then turn **Local environment** back on.

## Local network access

See [remote pairing](./remote-access.md#pair-over-a-lan-or-private-network). Linux VMs automatically expose only Tailscale for direct access. Use `t3 up --lan` to enable LAN or `t3 up --no-lan` to stop. On untrusted networks set `T3CODE_HOST=127.0.0.1` in `service.env` to keep traffic inside Connect. It overrides `T3CODE_LAN`.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your T3 home directory (`~/.t3/service.env` by default). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
T3CODE_PORT=3773
T3CODE_HOST=127.0.0.1
```

- `PATH`, `T3CODE_HOME`, `T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `t3 service restart` after editing (and `chmod 600 ~/.t3/service.env` if it holds secrets).

If an agent is missing, set **Settings → Providers → Command** to its absolute path on the host. After restarting, check `t3 service status` and refresh the provider.

## Keep running after logout

- Linux needs systemd user services and lingering. For memory pressure run `t3 service protect` as your user, review the changes before granting sudo, then restart the service. Reverse with `t3 service protect --undo`.
- On macOS and Windows stay logged in and lock the screen. On macOS, if protected folders fail, grant Full Disk Access to the `t3` path in `~/Library/LaunchAgents/com.t3tools.t3code.service.plist`.

## Memory limits for agents

Each agent, together with everything it starts, has a memory limit, and so do all agents of one server together. A second copy of the app on the same computer has limits of its own, for its own agents. The limits follow the computer's memory, with nothing to set up. On Linux they are:

| Computer's memory | One agent | All agents together |
| ----------------- | --------- | ------------------- |
| 16 GB             | 6.0 GB    | 9.6 GB              |
| 32 GB             | 8.6 GB    | 19.2 GB             |
| 64 GB             | 17.3 GB   | 38.4 GB             |

To change a limit or go back to these, open [**Builds → Limits**](./builds.md#limits) on any device. A change counts at once, also for agents that run.

Threads of one Codex provider run in one agent and share its limit. On Linux, so do those of one Antigravity provider, for most ways to sign in.

At a limit, Linux ends the process that uses the most memory, normally the command that ran away, and the agent carries on. The thread says that a command was stopped and what the limit was, the agent is told too, and **Builds → Ended** lists it for two weeks. Terminals you open and the OpenCode service count towards the limit for all agents, and terminals have no limit of their own. Commands started with [`turn --memory`](./builds.md) and builds in the older build queue have their own limit instead.

On Linux, these limits need systemd user sessions.

On Windows, the limits count the memory that programs reserve, which is often far more than they use, so they are higher: on a computer with 64 GB, 22.4 GB for one agent and 44.8 GB for all. Windows ends nothing at a limit. It refuses more memory, and most programs then fail by themselves. The thread and the agent are told that memory was the reason, and which program held the most. If the agent itself ends, its threads say so and wait for your next message. .NET programs stop at three quarters of the limit with an `OutOfMemoryException`, which is not reported. Terminals you open and the OpenCode service have no limit and don't count. Commands started with `turn` count towards the limit of their agent, also those with a limit of their own. A program that an agent has Windows start for it, through a scheduled task or WMI, has no limit either, and goes on when the server ends. Python from the Microsoft Store runs apart from its agent too, but is found and gets the limit of one agent for itself, and ends with its agent; **Limits** names any program that Windows keeps out of the limits. Muse Code joins its limits just after it starts, so on a busy computer it can miss the limit for all agents; its own limit still holds. If you gave Windows a small fixed page file, or none, lower the limits: other programs could otherwise be refused memory first.

Your other programs may leave less free than these limits allow. So when the whole computer has less than a sixteenth of its memory free, or less than 4 GB on one with 64 GB or more, one program that agents started is ended, whatever the limits say: the one that uses the most memory, not counting what it has only reserved. The thread and the agent are told. Agents themselves and programs that use less than 1 GB are spared. The next one is ended only if that was not enough. If it freed little, because your own programs hold the memory, the others are left alone for 10 minutes. If they grow by 1 GB together in that time, the one that grew most is ended.

## Keep tests from using the whole processor

Test and build programs usually start one worker for every processor thread, so a few agents testing at once can overload the computer. Moorage Next has the .NET builds and tests and the Rust tests of agents use a quarter of the threads. Change the number for a computer, or switch the limit off, under **Settings > Maintenance > Workers for agents' tests and builds** or on the [Builds page](./builds.md#limits). It applies to agents started after the change; for Cursor and OpenCode, which run one program for all their threads, when that program next starts. Terminals you open are not limited.

On Windows, agents' .NET runs also no longer add the folders they work in to your `PATH`. Entries from before stay until you remove them. If you set `DOTNET_ADD_GLOBAL_TOOLS_TO_PATH` yourself, your value counts.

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

**Settings → Labs → Delete old tool calls** permanently removes older tool details and reasoning above 1 GiB, including inactive subagent output after two days and ordinary thread output after 30. Compaction can shorten older calls after two days. Messages remain. Turn this off on each host to stop deletion. Lost details stay lost and long outputs can still be truncated.

Space returns gradually. **Settings → Maintenance → Reclaim** forces compaction and **stops running agents**. Older databases need this once before they shrink automatically.

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
t3 doctor          # Interactive repair (auto-stops/restarts a background service)
t3 doctor --dry-run
t3 doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `t3 doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
