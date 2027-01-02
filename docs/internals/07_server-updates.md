# Server updates

The [launcher](../../apps/server/src/serviceLauncher.ts) alone writes durable service state.
Remote updates replace the child only. Preflight exact staged versions against the running
launcher's advertised behavior. A unit file or protocol version cannot tell you whether
migration progress extends its trial deadline. Keep local `t3 update --yes` outside T3 available
without that deadline.

## Commit and rollback

- Persist pending intent before shutdown. Require space for a SQLite snapshot. A live clone needs
  WAL protection and validation against the stopped database. Fall back to an offline copy.
  Never overwrite a published snapshot on retry. Attachments are outside rollback.
- Report prepared only after migrations, dependency acquisition and binding. Gate work until
  durable launcher commit. An accepted RPC is pending. Match the update ID on reconnect.
  Desktop must return the prepare token before stopping its own backend.
- Stop failed trials before restoring. Never overwrite a file another reader holds.
  Restore under SQLite's exclusive lock or replace via a new file when readers remain.
  Retry disk exhaustion inside the launcher to avoid exhausting service restart limits.
  Retain the snapshot across restarts until the outcome is recorded.

## Interrupted work

Retire lost-process effects before admitting work. Continue from the durable outbox only after
activation. Bound consecutive crash recoveries. Never auto-resume archived, settled, snoozed,
user-stopped turns or those awaiting approval, a question response or a secret. A settled captain
still works, so its turns do resume.

## Update drain and admission gate

- Updates react to orchestration work changes instead of polling idle windows, and pull request
  watches do not block an update because their watches survive restarts.
- Entering a drain closes turn admission atomically and waits for any in-flight turn-start commit
  before reading active work, so no new turn can slip past the idle check. Incoming steers queue
  behind the running turn instead of extending or restarting it. Only a child of a running turn and
  a message sent with Send now still start; one SQL rule in `UpdateDrainGate` decides that for the
  outbox, the turn start and the status, so they cannot disagree.
- Every update request goes through `ServerUpdateDrain`, including the ones that name a version, so
  a message sent while any update installs is held rather than cut. Calling `ServerSelfUpdate`
  directly would bring that loss back.
- The next server starts what the drain held because of a row in `moorage.sqlite`, written when the
  drain or install begins. Shutdown is too late to write it: the launcher kills a server that closes
  slowly. A rolled-back update restores that database, so the old version finds the row too. The row
  expires, because a message must not start by itself days after someone sent it.
