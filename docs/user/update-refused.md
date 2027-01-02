# When Moorage Next refuses an update

An update replaces the server, but the small launcher around it keeps running until the background service restarts. An old launcher could damage the database if the update has to be undone, so the update is refused and nothing is changed.

Do these steps on the computer whose update was refused. Restarting stops the agents that are running there.

> **Mind the `t3` command.** On a computer that also has the original T3 Code, plain `t3` belongs to T3 Code, with its own service and data. If a message names a `t3` command, use Moorage Next's own copy instead: `<data>/runtime/versions/<version>/t3`. `<data>` is `~/.local/share/moorage-next/home` on Linux and `%LOCALAPPDATA%\MoorageNext\home` on Windows, unless you chose another folder.

## Update refused: old service launcher

1. Restart Moorage Next's service from a terminal outside the app:
   - **Linux:** `systemctl --user restart moorage-next.service`
   - **Windows:** in Task Scheduler, end the task `moorage-next-<domain>-<user>`, then run it again.
2. Wait until the app is connected again, then update from the app.

If the update is refused again, install the newest version by hand:

1. Stop the service: `systemctl --user stop moorage-next.service` on Linux, or disable and end the task on Windows. Wait until no `t3` or `moorage-next` process of Moorage Next is left.
2. Copy the folder `<data>/userdata` somewhere safe. This way of updating makes no backup by itself.
3. Run `scripts/moorage-next/install.sh` on Linux or `scripts/moorage-next/install-windows.ps1` on Windows, from a checkout of [this repository](https://github.com/herki18/moorage-next). It installs the newest version, keeps your data and settings, and starts the service again.
