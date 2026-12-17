# Server updates

## Launcher ownership and compatibility

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime selected by systemd,
launchd, or Task Scheduler and is the only runtime writer of durable service state. Server children
request updates over inherited IPC and never rewrite their service definition. Foreground CLI
processes do not self-update.

Remote updates replace only the server child, not the launcher, so every existing background service
lags behind after a launcher-protocol bump. Keep new server runtimes compatible with the previous
launcher protocol unless impossible, and validate protocol compatibility during preflight.

Installations use exact versions and stage/preflight before publishing an immutable runtime so
restarts never depend on npm cache eviction or a moving tag.

## Commit boundary and database rollback

1. Record the pending update durably (atomic rename + fsync) before stopping the old child.
2. Refuse the update if a database snapshot will not fit on disk. When cloning is unavailable,
   the launcher can copy the main file under a WAL read transaction while the server runs. It
   copies the WAL after shutdown and checks that SQLite sees the same page count and latest event
   as the stopped database. A failed check falls back to an offline copy. Never overwrite a
   published snapshot on retry. Files outside SQLite (such as attachments) are outside rollback.
3. Start the new runtime as a trial. It must finish migrations, acquire fallible dependencies, bind
   HTTP, and hold long-running roots at the activation gate before reporting `prepared`.
4. Only after the launcher commits the new version durably and replies `committed` may the child
   release activation gates and accept work. A failed or timed-out trial stops and restores the
   snapshot before booting the old version. Another process (a CLI command, a duplicate server, a
   `sqlite3` session) can have the database open, and copying over files it holds corrupts the
   restore. Copy in place under SQLite's exclusive lock. SQLite grants it only when no other
   connection holds state for the database, and a connection that opens or first reads later
   waits. That needs a copy into the same file: macOS `cp -c` replaces the file, so there a
   connection opened earlier keeps the old one. If a process keeps the database open, restore
   into a new file and rename it into place, so that process keeps the old files. Copy in place
   without the lock only when nothing shows another process: SQLite cannot lock the file at all
   (a full disk, not a database), or on Windows, where the lock is untested. Keep that snapshot
   through service restarts in case the old version cannot open the restore. Mark it `.retained`
   only after recording the outcome.
   The next valid update request reclaims it even if a reinstall cleared the update record.

## Client acknowledgement

An accepted update RPC is only pending. Clients correlate the launcher's update ID with the
reconnected ready state to distinguish commit from rollback. Desktop updates use a two-phase handoff
(prepare token while connected, commit after receiving it) because installing stops the bundled
backend.

## Recovering interrupted threads

- On startup, retire effects tied to the lost process before admitting new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay readiness or the launcher's commit boundary.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).

## Update drain and admission gate

- Automatic updates ([`ServerUpdateDrain.ts`](../../apps/server/src/moorage/ServerUpdateDrain.ts))
  stage a newer release once, react to orchestration work events instead of polling idle windows,
  and hand already-staged runtimes directly to the launcher without re-running preflight. Only
  running turns and awaited/subagent background tasks hold an update; pull request watches survive
  restarts and do not block.
- Draining flips [`UpdateDrainGate.ts`](../../apps/server/src/orchestration-v2/UpdateDrainGate.ts)
  atomically and awaits any in-flight `starting -> running` commit before inspecting running work.
  While draining, the outbox holds `provider-turn.start`, `provider-turn.restart`,
  `provider-turn.steer`, and `provider-runtime.continue`, and incoming steers queue behind the
  running turn instead of extending or restarting it. Control, interrupts, and housekeeping keep
  running.
- Before launcher handoff, drain-held run IDs are written to `runtime/update-drain-held.json`
  ([`UpdateDrainHeldStore.ts`](../../apps/server/src/orchestration-v2/UpdateDrainHeldStore.ts)).
  Shutdown and startup recovery preserve those runs unheld and re-enqueue their starts automatically
  on the new version, while non-drain restarts keep user-created unstarted and queued runs in
  `queueHeld: true`. Startup queue resumption waits while a `provider-runtime.continue` effect is
  pending on the same thread so cut-turn continuations run before queued follow-ups.
