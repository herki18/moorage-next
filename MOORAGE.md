# Moorage Next: working on the fork

Moorage Next is an unofficial fork of T3 Code (github.com/pingdotgg/t3code). Upstream lands hundreds of
commits a day, so the fork changes as few upstream files as it can and merges upstream often.

## Listing features

A pull request that adds, changes or removes a feature updates its line in
[FEATURES.md](./FEATURES.md), in the same pull request.

## Merging upstream

Remotes: `origin` is this fork, `upstream` is T3 Code (fetch only).

```sh
git fetch upstream
git switch -c merge-upstream-$(date +%Y%m%d) origin/main
git merge upstream/main
# resolve conflicts, run the checks for what conflicted, then push the branch and open a pull request
```

Always merge all of upstream's `main`, never single commits: a cherry-picked change comes back as a
conflict later. `main` is public and others build on it, so it is never rebased. Merge the pull
request with a merge commit, never squashed, or Git forgets what has already arrived.

Never use GitHub's "Sync fork" button or `gh repo sync` once `main` has the fork's own commits: they
refuse to sync or overwrite `main` with upstream's.

When `README.md` conflicts, keep the fork's version. When upstream changes an icon file, keep the
fork's file.

## Where the fork's changes live

- `packages/shared/src/productName.ts`: the product name, the one place to rename the app.
- `apps/web/vite/productName.ts`: a build step that shows that name wherever upstream's web app says
  "T3 Code" (and "T3 thread", "T3 server" and similar), including the translations, the page title
  and the web app manifest. Upstream's text and translation files stay unchanged. Names of T3's own
  services (T3 Connect, T3 Chat, the T3 team) stay as they are. It does not run in tests, on
  server-written text or on the fork's own sample items. The same file gives the page for a failed
  start (`apps/web/src/lib/bootError.ts`) our bug form and releases, and takes out its triage command,
  which installs T3 Code and reports to it. The build stops when T3 Code changes those lines; fix the
  list there. The bug form opens only while Issues are switched on in the repository's settings.
- `apps/web/vite.config.ts`: a web app built by hand links its version and release notes to our
  releases. On GitHub T3 Code's own setting already gives this repository.
- `apps/web/src/components/T3Wordmark.tsx`: draws Moorage Next's mark instead of upstream's
  wordmark; `SidebarChrome.tsx` and `ui/standalone-page.tsx` print the product name beside it.
  `t3WordmarkPath.ts` beside it gives T3 Code's Wrapped the same mark, and `wrapped/shareCard.ts`
  prints the product name on the picture people share. The phone apps show that picture from a
  generated file: after changing either, run `node scripts/generate-mobile-wrapped.ts`.
- Browser icons: `apps/web/src/moorage/appIcon.ts` holds the two designs drawn so far and the one in
  use. `scripts/moorage-next/icons.ts` draws it into `apps/web/public` (the installed version) and
  `apps/web/public/dev-version` (the dev version), and `icons.ts sheet <png>` pictures both designs
  in browser tabs beside Moorage's icon. `build-release.sh` copies them over the server build's.
  A dev version (`vp run dev`, also through `dev.sh`) shows its own icon and a name ending in "Dev"
  (`apps/web/vite/devVersion.ts`, `apps/web/src/moorage/devVersion.ts`).
- Desktop and phone icons: every file under `assets/dev`, `assets/nightly` and `assets/prod` keeps
  upstream's file names but holds Moorage's anchor icon.
- Desktop: `apps/desktop/src/app/DesktopEnvironment.ts`, `apps/desktop/package.json` (`productName`)
  and `resolveDesktopProductName` in `scripts/build-desktop-artifact.ts`.
- Desktop app kept apart from the official T3 Code, so both can be installed and run at once. The
  names are in `packages/shared/src/productName.ts` (`DESKTOP_APP_ID`, `DESKTOP_COMMAND_NAME`,
  `DESKTOP_HOME_DIRECTORY`); each place below uses them in a line or two:
  - Data folder `~/.moorage-next` when `T3CODE_HOME` is not set: `DesktopStatePaths.ts`, and inside
    WSL `apps/desktop/src/wsl/DesktopWslEnvironment.ts`. The server the app starts is given this
    folder.
  - A computer added over SSH: the desktop build puts our release address and folder into T3 Code's
    scripts (`packages/ssh/src/tunnel.ts`) through the same build step as the server's
    (`scripts/lib/moorage-next-identity.ts`, its shell parts in `moorage-next-ssh.ts`). It needs both
    files, because our server in `~/.t3` would open T3 Code's live data. The scripts look for the
    folder that `moorage-next.service` names, then `~/.local/share/moorage-next/home`, and use
    `~/.moorage-next` when neither is there. They keep the version that runs or that the service
    starts; otherwise they install the newest release, which
    `apps/desktop/src/moorage/sshRelease.ts` looks up, as the app's own version is T3 Code's.
    `scripts/moorage-next/ssh-connect.test.ts` runs them beside a T3 Code that must stay the same. They also set
    `T3CODE_HOME` to that folder for every program they start, because the login shell there can name
    T3 Code's, and never use a `t3` they find on `PATH`.
  - Advice about a server that holds the data folder names our command, not `t3` or `npx t3@latest`:
    `withOwnCommands` in `productName.ts`, put into `DesktopHomeOwner.ts` and `DesktopWslBackend.ts` by
    the same build step. It changes the text after the translation, which T3 Code's words look up.
  - Electron profile `moorage-next`, which also holds the single-instance lock: `DesktopUserData.ts`.
    It never copies from T3 Code's profiles, and `DesktopLegacyLocalStorage.ts` never imports their
    settings.
  - Link scheme `moorage-next://`, which the OS opens this app for: `getDesktopLinkScheme` and
    `fromDesktopLink` in `apps/desktop/src/electron/ElectronProtocol.ts`, used by
    `DesktopClerk.ts` (incoming links and Clerk's sign-in callback), `DesktopLinuxUrlHandler.ts`,
    `DesktopPreReadyPlatform.ts` and `DesktopLifecycle.ts`. The window still loads from
    `t3code://app`: that scheme lives only inside the app, and servers and Clerk expect that origin.
  - The name Clerk's device list shows for a sign-in: `RemoteRequestHeaders.ts`. It matters only in a
    build with a Clerk key, which our releases don't have.
  - App ID, Linux desktop entry and window class: `DesktopEnvironment.ts`,
    `DesktopEarlyElectronStartup.ts`.
  - The command the app puts on `PATH` is `moorage-next` (never `t3`): `DesktopCliShim.ts`,
    `DesktopCliCommand.ts`, and inside WSL in WSL-only mode `apps/desktop/src/wsl/wslCliCommand.ts`
    (which also reads `~/.moorage-next`).
  - Packaging: app ID, schemes, program name, home page, `.deb` package name, maintainer and paths in
    `scripts/build-desktop-artifact.ts`, and
    `apps/desktop/resources/linux/io.github.herki18.MoorageNext.metainfo.xml`.
  - The start-up recovery screen's releases link uses `RELEASE_REPOSITORY` from the same file:
    `RELEASES_URL` in `DesktopStartupRecovery.ts`. No check guards it, so on a conflict keep our
    line, and after a sync search `apps/desktop` for `pingdotgg/t3code`.
  - So does the link to the commit a phone app was built from: `packages/client-runtime/src/appCommit.ts`.
- The server's release source, background service and data folder:
  `scripts/lib/moorage-next-identity.ts` puts the names from `productName.ts` in when the server is
  built, so upstream's files and the tests that name T3 Code's merge unchanged. A build stops when
  upstream has changed one of those lines, also the desktop app's; fix the list there, never the check. A server run from
  source (`vp run dev`, `node src/bin.ts`) still has T3 Code's names.
- T3 Connect and the hosted app are T3's, and nothing of ours may use them. The server, `apps/web`
  and `apps/mobile` have T3 Connect off unless a build is given one (`docs/operations/02_connect-setup.md`;
  never build with T3 Code's `.env.example`). T3 Code writes its own values into `apps/mobile-nitro`:
  `src/cloud/config.ts` there now reads what `bundler/connectConfig.ts` puts in, and `HAS_CONNECT` hides
  the sign-in without it. On a conflict keep our `config.ts`, and after a sync look for a new use of it.
- Links never open `app.t3.codes`. Pairing links open the address itself (`hostedAppUrl: null`), and
  copied thread and prompt links open the page's own address (`copiedLinkAppUrl` in
  `apps/web/src/hostedPairing.ts`), on the phones the thread's server (`moorage/copiedLinkApp.ts`).
  `packages/shared/src/moorageThreadLinks.ts` makes them paste as chips. Links copied before still work.
- What Windows shows of the server and its resource monitor (Task Manager, firewall questions, file
  properties): `build-release.sh` puts our name, version and icon into both programs with
  `scripts/moorage-next/windows-details.ts`, as the server is Node's `node.exe` and would say Node.js.
  A release keeps the file `t3.exe`, because an installed version looks for that name in an update. The
  service runs it as `moorage-next.exe`, a second name of the same file that
  `apps/server/src/moorage/windowsProgram.ts` makes beside it, and its scheduled task names that one.
  After an update from a version without this, the server has the name once the service has started
  anew, and its launcher once more after that. The monitor
  has its name in the release. T3 Code's checks for `t3.exe` also know ours: `servicePreflight.ts`,
  `pinnedRuntime.ts`, `selfUpdate.ts`, `bootService.ts` and `serviceLauncher.ts`.
- The help for a refused update is `docs/user/update-refused.md`, as T3 Code's page has people stop
  T3 Code's service. The list above puts its address in, and `splitMoreInfoLink` in
  `packages/client-runtime/src/state/server.ts` lets both addresses become a link.
- Updates: `apps/server/src/moorage/ServerUpdateDrain.ts` looks for new versions, downloads them and
  installs them once no agent works. Its switch is in `apps/web/src/moorage/updates/`, and the
  `automaticServerUpdates` setting in `packages/contracts/src/settings.ts` (also listed in the
  managed-policy baseline, `apps/server/src/policy/fixtures/current.json`). T3 Code's own loop in
  `cloud/selfUpdate.ts` does not run in our server (`make(false)` in its `layer`), or each version
  would be fetched twice; its tests still run it. So what that loop learns in a merge, such as a new
  reason not to look, must be taken over by hand in `checkForNewRelease` and `ensureStaged`. Ours
  fills T3 Code's `RefusedUpdates` and calls its `pruneRuntimes`, which decides what may be removed.
- What an update's drain held starts by itself on the next server. `moorage/drainHeldRuns.ts` says
  which messages those are, and `ProviderRuntimeRecoveryService.ts` asks it in a few places. It
  takes their messages out of `retryableMessageIds`, the ones that wait for their sender after a
  restart: a merge that reads that set earlier would hold them back.
- Our own databases in an update that is undone: the launcher (`serviceLauncher.ts`) saves, puts back
  and drops each with T3 Code's functions for its own database, as an update of its own with the id
  `ID.moorage.sqlite` (`apps/server/src/moorage/companionDatabases.ts`). Never copy one by other
  means: another program can have it open, and its content then ends up in the restored file. The
  folder `ID.moorage` says that all are saved. With it nothing is saved again, since a trial has
  changed them; without it no trial has started, so all are saved anew. Releases before 29 December
  2026 kept the copies in that folder, and an update that one of them began can end under a newer
  launcher, so they are still read from there. The
  launcher also refreshes the Linux build service's stable runtime copy
  (`apps/server/src/moorage/buildServiceRuntime.ts`) without interrupting active builds (the running
  service restarts itself once idle when its executable has been replaced).
  GitHub does not list releases in version order (on 15 December 2026 it listed `.9` above `.24`),
  so `newestCliReleaseVersion` in `packages/shared/src/cliRelease.ts` takes the highest version
  rather than the first one listed, and `resolveNewestVersion` in `apps/server/src/cli/update.ts`
  reads only full pages of 100, without T3 Code's short first page. Its test in `update.test.ts`
  lists the pages it reads, and the test in `packages/shared/src/cliRelease.test.ts` keeps the
  out-of-order list. Both install scripts also take the highest version. They all read only the
  first page, so `moorage-release.yml` keeps the 50 newest nightly releases and deletes older ones
  (their tags stay).
- Linux build service and stand-in (`apps/build-service`, `native/build-shim`): `t3 build-service`
  runs as a lazy fast-path subcommand in `apps/server/src/binMain.ts` (avoiding a second Node
  single-executable), and `scripts/moorage-next/build-release.sh` compiles `native/build-shim` into
  `build-shim/t3-build-shim` in the Linux x64 archive. `scripts/smoke-cli-archive.ts` verifies both
  on Linux when passed `--expect-build-shim`. On Linux, `server.ts` (and `refreshPathFromLoginShell`
  in `os-jank.ts`) prepends `<data>/runtime/builds/bin` to `PATH` when that folder exists so
  provider processes inherit the stand-ins without a static systemd drop-in. The service's slice
  must stay directly under `app.slice`: a CPU weight only counts against siblings, so on a nested
  slice it would do nothing against other programs. Its memory limit is set at run time and moves
  with what other programs leave free, because a fixed share of the memory may already be in use.
  `t3-build-service` is the stand-in too (`cli.rs`): an agent must not wait seconds for the server
  program to start, so only `queue ...` goes on to it. The stand-in for `dotnet` is a file of its own
  in `<data>/runtime/builds/dotnet`, with links to the real install beside it, because build scripts
  follow the link and run or look around what they find. Snapshots name every other program `cargo`,
  since clients released before 22 December 2026 reject a list with an unknown one.
  Figures learned while file cache still counted are kept: they are only too high, and the next
  full build corrects them.
  After an update the service starts nothing new for up to 15 minutes in every 75, exits once nothing
  runs, and waiting stand-ins connect again; a `restarting` file beside the socket tells new ones to wait up to a minute for it.
  More than five starts in five minutes trip the unit's start limit and leave it down until
  `systemctl --user reset-failed moorage-next-builds.service` and a `start`. `systemd-run` needs
  `--expand-environment=no`, or it empties `${name}` in queued commands.
  To go back to an older queue, swap its `t3` and `t3-build-shim` into `<data>/runtime/builds` by
  rename, never by copying over them. Going back to before 22 December 2026 also needs the two things
  that version had in `bin`: its `t3-build-service` script, and `dotnet` as a link to
  `../t3-build-shim`.
  Text for agents has three places. What is true everywhere goes in `guide.txt`, without the name of
  any project or computer. Facts about one computer, or one project's heavy work on it, go in that
  computer's `notes.md`, which `guide` prints. The prompt only says that the guide exists, and only
  if the installed stand-in has one when the server starts: update the queue before the server.
- `turn` (`native/turn`): heavy commands wait until the computer has room, without a service. Its rules
  are at the top of `line.rs` and `os.rs`. `build-release.sh` puts it in both archives, and the
  server places it in `<data>/runtime/turn/bin` at its own start
  (`apps/server/src/moorage/turnRuntime.ts`, called in `serverStartup.ts`), because the launcher that
  installs an update may be too old to know it. Windows replaces no program that runs, so there the
  old one is moved to a folder beside it and removed at a later start. It must still be called
  `turn.exe`: that name is how the page and other commands know that a command lives. Its files are the interface: `ID.json`,
  `history.jsonl`, `settings.json` and `off` are read by servers of other versions, so fields are
  only added. A command whose caller was killed while it waited can't write its own line in the
  history, so the next one that looks, or one that runs, does. `history.jsonl` must hold no arguments, which may be
  secrets: `program.rs` looks behind `timeout` and the like only where it is sure what a word is.
  Agents get `T3CODE_PROJECT_ID` through the runtime policy, and `known` in `settings.json` has the
  folder for it, because only `turn` itself can hold a copy of a project to that project's limits. Cursor, OpenCode 2
  and external OpenCode servers don't take that environment.
  A `turn` under test must run in a systemd scope of its own and with a private
  `TURN_HOME`: an early one ended the agent that ran its tests.
- Worker limits (`apps/server/src/moorage/agentWorkers.ts`, the `agentWorkers` setting): variables
  that agents inherit from the server. Calls to it are in `process/agentScope.ts`, the Codex
  adapter, `AntigravityDriver.ts` and `terminal/Manager.ts`, which keeps them out of the owner's
  terminals.
- Settings of ours on both phone apps are saved with T3 Code's `saveEnvironmentSettings`, the one queue
  all its settings pages use. A save past it breaks no type, but can undo one made on another page.
- Storage on the Builds page (`apps/server/src/moorage/storage/`,
  `packages/contracts/src/moorageStorage.ts`, `packages/client-runtime/src/state/moorageStorage.ts`,
  a `StoragePart.tsx` per app). Worktrees go by upstream's `worktreesDirectory` alone, so that new
  parts of it need nothing of ours: `AgentFolder.choose` writes it together with our `agentFolder`,
  unless a person set another place, and the first start after an older version writes it once. Clones
  are different: `packages/shared/src/agentFolder.ts` gives them their default, because an empty
  `addProjectBaseDirectory` also decides their `<host>/<owner>/<name>` folders. The "No project" folder
  stays in the data folder, because it is a project whose threads know its path. Nothing can
  be removed on the page in this release: `CanRemove` in `Storage.ts` is the only switch for it, and
  the apps follow what the server says about each folder. The one thing that goes by itself is
  temporary files of finished threads, on Linux only; that has its own switch, `ClearsTemporaryFiles`,
  so turning either on or off says nothing about the other. A helper is settled by itself as soon as
  its result is there, so `storageThreads.ts` asks every thread above it as well, and `mayGoOn` keeps
  files without calling the thread open on the page. What an earlier version began is still
  settled at the start. Whether a checkout
  may go is decided by the checks of upstream's `storageCleanup.ts`, which it hands out as `checks`:
  add none beside them, and keep the functions there when merging. `remove` repeats the whole look
  under the workspace lease and compares it with the `proof` of what the owner agreed to. Everything
  goes through `withRemoval` and `removeLookedAt`, also what the server clears by itself. The
  folder's name is the state, since a server and its worker can each end at any time: with
  `.removing-` nothing is decided and it gets its name back, with `.deleting-` it is finished. Notes
  in `moorage-removals` tell the next start, which settles them in `AgentFolder.layer` before
  anything else looks for a folder. Git's record is locked meanwhile, and only whoever holds that
  lock (`isHeld`) may clear it: it becomes `moorage-removed-` in the repository once the folder is
  `.deleting-`, and one whose folder is missing for any other reason is left alone. Of a note only the
  folder counts, and only in the shape written here. Nothing measured earlier decides what may go. A thread's
  folder for temporary files has 8 characters of a hash as its name, since Chromium doesn't start
  with a path of 64. Folders made here hold the server's mark. Clearing them by itself needs that mark,
  because a copied database knows the same threads, and asks the files as well as the database. Agents get their variables through the runtime policy's `environment`; what
  several threads share gets them in `agentVariables.ts`, through `agentWorkers.ts`.
- The Builds page (`apps/server/src/moorage/turns/`, `packages/contracts/src/moorageTurns.ts`,
  `packages/client-runtime/src/state/moorageTurns.ts`; `BuildsPage.tsx` on web,
  `BuildsRouteScreen.tsx` and `BuildsScreen.tsx` on the phones). What a line of its lists says, their
  order and what is folded are in `moorageLines.ts`, once for all apps; a `PageLines.tsx` per app only
  draws them. The mark on Storage asks for a brief page, which looks at the disks and measures
  nothing. What only the system knows about a
  command, such as its memory, comes from `turnSystem.ts` for Linux and `windowsTurns.ts` for Windows.
  Whoever opens the job of a command there must close it at once: the command ends with the last
  handle to it. The server watches `turn`'s files and
  starts no program to look; it reads nothing while nobody has the page or the button's count open.
  The `turnLimits` setting and each project's `turnLimits` override are the authority, and the server
  writes them to `~/.config/turn/settings.json`. That file is one per computer and names its owner in
  `writtenBy`; only an installed server or desktop app, or one with a `TURN_HOME`, may own it, so a dev server or a
  test never takes it from the installed one. Its `seal` shows an edit by hand, which becomes the
  setting. `turnLimits` is null until limits were set once: a version that doesn't know the setting
  drops it, and coming back from one must take the file over instead of clearing it. Raise the
  file's `version` when adding a field to it: a server leaves a higher one alone, and would drop a
  field it doesn't know. Only a file that has the new field needs the higher version: `memory`, the
  limit for all commands together, makes it 2, so without that limit an older server still keeps it.
  Such a server drops `memory` from the setting; where it is absent, not null, the file has it.
  `known` needs no higher version: the server that knows it writes it again. Clones count as one project by
  `repositoryGroupingKeyOf`: `canonicalKey` alone gives a fork's clones T3 Code's address or the
  fork's, depending on `gh repo set-default`. The older queue's `builds.*` calls stay for older apps,
  and its content is in the `OlderBuildQueue.tsx` files, which go when that queue goes.
- Memory limits for agents (`apps/server/src/moorage/agentMemory/`, called from
  `process/agentScope.ts`; `server.ts` has a line for the notices and one for the page's part, whose
  clients are the `MemoryLimits.tsx` files). `agentMemoryLimits.ts` is the only place that knows
  defaults and range; the `agentMemory` setting changes them, and the server asks before a limit that
  would end something, because a phone may show old numbers. A changed limit must also reach an agent
  whose scope is still being made with the old one: `linuxAgentMemory.ts` follows those. Terminals and
  OpenCode's service outlive the server, so until the setting is known, and while its file can't be
  read, nothing that has a limit may get another: the defaults could end them. On Linux,
  T3 Code has one limit for all agents together and throttles them with `MemoryHigh` before it. With
  `OOMPolicy=continue` its agents outlive a command that runs out of memory, as ours do, but its
  terminals and preview browsers still end whole (`stop`). Ours are hard limits, for each agent and
  for all, and everything has `continue`, so only the command ends. If a merge brings T3 Code's
  version back, every test about an agent's end can still pass while one runaway command slows down
  all agents, or takes a terminal along. With `continue`, systemd no longer records that an agent
  died of memory: `agentMemoryKills.ts` works it
  out from the kernel's counters, and needs every adapter to call `AgentScope.stop` once its process
  has exited. T3 Code puts every copy's agents under one `app-t3code-agents.slice`, and any copy
  can set limits on it. Ours are in `app-t3code-agents_<hash>.slice`, one per copy: systemd reads
  `-` as nesting, so the `_` keeps it beside the shared slice, out of reach of those limits. It has
  the limit for all agents and holds the terminals and the OpenCode service, which outlive a
  restart; the agents are one level down, in `…_<hash>-run.slice`, so that a starting server can
  stop leftover agents alone. Older releases don't look there: before going back to one after a
  crash, stop the `-run` slice by hand (`systemctl --user stop`), or two copies of a session may
  run at once. The notice
  is a `system` notification marked `memoryKill`, which `NotificationMailbox.ts` and the
  `unread-steers` query in `ProjectionStore.ts` treat like a launch notice. The build stand-in knows these units by name and does not
  hold a queued build to them (`is_agent_cgroup` in `native/build-shim/src/main.rs`).
- Antigravity's threads can share one process on Linux and macOS (T3 Code's `SharedAcpProcess.ts`),
  those whose variables are alike. That is off unless `T3CODE_ANTIGRAVITY_SHARED_PROCESS=1` is set
  on the instance; the rest of this point is about it being on. Each thread's folder for temporary
  files would make them all differ, so `splitSessionEnvironment` treats it as the thread's own and
  hands it to the thread's commands; the process gets the shared folder. If a merge drops that, no
  test of T3 Code fails, but every thread has a process of its own again.
  `moorage/agentMemory/sharedAgentSessions.ts` tells the memory limits whom the process serves, so
  that every thread hears why its turn ended.
- The same limits on Windows (`windowsAgentScope.ts`, `windowsJobs.ts` and `windowsMemoryKills.ts` in
  `moorage/agentMemory/`; `process/agentScope.ts` calls the first in one line). They take the place of
  T3 Code's `process/windowsJob.ts`, which only passes ours on. When a merge conflicts there, keep
  ours and see whether T3 Code's change is needed in `windowsJobs.ts`. There is a job for all agents of
  the server and in it one for each agent, all ended by Windows with the server's handles. An agent
  must join the shared job before it starts anything: Node then puts itself in a
  job of its own and can't join any more, or, as the first one, would take every other agent into a
  job that ends with it. So the thread that starts it does that (`windowsLaunches.ts`,
  `spawn.raw.cjs`), and `hold`, which can come late on a busy server, only confirms it. `wrap`
  returns a variable that names the agent's unit, and each provider adds it to the environment of
  that one start (`launchEnvironment`), never to one that others share: the wrong job would end the
  wrong agent. If a merge drops it for a provider, its agents can miss the shared limit, and the
  server logs that they joined their jobs only after their start. Muse and GitHub Copilot are such
  providers: their SDKs start the program themselves, on the server's own thread.
  Windows reports a refusal once in a process's life, so each refused process is remembered until it
  exits. Limits alone don't keep the computer going: what other programs leave free varies by more
  than a type check needs, and a limit that followed it would refuse memory to innocent agents. So
  `windowsMemoryKills.ts` ends the largest command when little is free. Programs that Windows starts
  on an agent's behalf (Python from the Microsoft Store) are in a job of Windows' own and can't join
  the agent's. They keep the agent's process as their parent, are found by that, and get a job each.
  Windows reuses pids within a second, and joining a job means ending with the agent: a parent counts
  only while an open handle proves which process it was, or for a program of an installed package.
- Artifacts, the server's side. Ours alone: `apps/server/src/moorage/`,
  `packages/contracts/src/moorageArtifacts.ts` and
  `packages/client-runtime/src/state/moorageArtifacts.ts`. T3 Code's files hold a few lines each:
  - Where things are made or deleted, they tell `ArtifactCapture`: `htmlRender/HtmlRender.ts` (pages),
    `mcp/McpHttpServer.ts` (`saveScreenshot`), `mcp/toolkits/preview/handlers.ts`
    (`claimPreviewRecording`) and `orchestration-v2/EffectWorker.ts` (`attachment.cleanup`, before
    files are deleted). A merge that drops one of these lines breaks no type. It fails in
    `ArtifactHooks.test.ts` or `McpHttpServer.test.ts`.
  - T3 Code keeps what a running turn does as live progress and never stores it as events, so what
    must outlast a crash reads the thread's saved items too (`artifacts/savedItems.ts`).
  - Wiring: `server.ts` (the layer, and the share links' route beside the guest routes),
    `mcp/McpHttpServer.ts` (the artifact comment and Snap tools, a line each in `layerTools`),
    `ws.ts` (the handlers, and the new tag among the assets that need no workspace),
    `assets/AssetAccess.ts` (signed addresses), `auth/RpcAuthorization.ts`,
    `observability/RpcInstrumentation.ts`, `environment/ServerEnvironment.ts` (the capability) and
    `persistence/Sqlite.ts` (two functions exported).
  - Contracts: `rpc.ts`, `assets.ts`, `clientRpcPermissions.ts`, `environment.ts` and `index.ts` in
    `packages/contracts/src`.
  - Client: `rpc/client.ts` (the subscription's name) and `package.json` in `packages/client-runtime`.
  - `SECURITY.md` names the share link among the principals.
  - Tests: `auth/RpcAuthorization.test.ts` (the scopes of the new calls).
  - `package.json` in `apps/server`: `pngjs`, which shrinks a Snap's picture for a model.
- Drawn pages opened large, and page-size sketches. T3 Code's files changed:
  `apps/web/src/components/chat/HtmlRenderDialog.tsx` and `HtmlRenderFrame.tsx` (sizes, Fit; the
  frame's scaling is in `ScaledHtmlRenderDocument.tsx`, in the place of T3 Code's document),
  `apps/web/src/lib/assistantTextSelection.ts` (where Cite's comment box opens on a scaled page),
  `packages/shared/src/htmlRender.ts` and `htmlRender/bootstrap.js` (`pageWidth`, which the page also
  reports itself, since an artifact keeps only the file), `apps/server/src/htmlRender/HtmlRender.ts`
  (measured at that one width) and `mcp/toolkits/html/tools.ts` (the option, taken out of T3 Code's
  size budget by name in `moorage/agentTools.testkit.ts`).
- Versions, comments and share links of artifacts. An agent's file made again in its thread under
  the same series (`artifacts.series`: its full path where known, else its name) is the next
  version, also when the earlier ones are in the bin. Versions go by when each file was made, not
  when it was kept. Each version keeps its own number, its own comments and its own share link, and
  lists show only the newest (`newest`, in the bin too); Remove and Bring back take every version,
  but undoing a Remove brings back only what it binned (by its `removedAt`), not older versions.
  A person's files never become versions, since pasted pictures share one name, and neither do files
  found after a crash, whose names are made up. Agents read and write comments through their own
  tool group, `artifact_comments` and `artifact_comment`, and
  only on what their own thread made. A comment, resolve or share changes no list: it is published
  with the artifact's numbers, and only pages showing it read it again.
  A share link is `<share id>.<signature>` signed with a server secret of its own, so nothing that
  opens it is stored and no session, RPC or MCP route accepts it. Every request to
  `/api/moorage/shared/<link>` asks the share again: an ended, switched-off or binned one gets the
  same 404, and the file is served with T3 Code's sandbox for pages. Making one needs `access:write`
  and reading, as a guest link does. Unlike a guest link it needs neither T3 Connect nor the Labs
  switch: the link uses the address the app reaches the server at, so it opens wherever that address
  can be reached without signing in (the tailnet, the network, a public address), and not through a
  relay that wants a sign-in.
- Snaps for agents: `snap_list`, `snap_read`, `snap_take` and `snap_mark_fixed`
  (`artifacts/SnapTools.ts`), registered with plain `toolkitRegistration` like the Work tools
  (eval cases in `cases/snaps.ndjson`). Only agents in threads get
  them, and any thread reads every Snap, since one a person takes has no thread; one in the bin is
  not found. `snap_read` hands the model a copy no wider than `preview_snapshot`'s picture
  (`modelPicture.ts`): a PNG is shrunk, a JPEG or WebP goes only when it already fits, and the
  model gets the words and facts alone otherwise. People keep the full picture. A Snap an agent
  takes is proof, kept already fixed.
  Step 5 of `moorage.sqlite` (`5_SnapFixed`) keeps when a Snap was fixed and what fixed it.
- Artifacts, the app's side. Ours alone: `apps/web/src/moorage/artifacts/`. It shows only what the
  server keeps, and nothing where a server lacks the capability `moorageArtifacts`. An artifact put on
  a message travels as an ordinary T3 Code attachment, so it also reaches a thread on another server.
  T3 Code's files hold a few lines each. In `apps/web/src/components`: `ChatView.tsx`,
  `CommandPalette.tsx`, `RightPanelTabs.tsx`, `chat/ChatComposer.tsx`,
  `chat/ComposerAttachmentStrip.tsx`, `chat/ComposerCommandMenu.tsx`, `chat/ThreadDetailsPanel.tsx`,
  `chat/TimelineAssistantRows.tsx`, `chat/useComposerMenuItems.ts`, `files/AttachmentFilePreview.tsx`
  and `workflows/useWorkflowEnvironmentIds.ts`. Also `apps/web/src/lib/attachmentUploadQueue.ts`.
- Websites and prototypes are artifacts of the kind `website`. A finished reply of an agent that
  links an `index.html` inside its thread's workspace, as a Markdown link or a path in code, keeps
  that file's folder as one website: its pages, scripts, styles, pictures, fonts and data, up to 500
  files and 50 MB, without hidden files, `node_modules` or links that point out of the folder
  (`artifactSite.ts`). A folder with a `package.json` is a project's own app that needs its own dev
  server, and is not kept; neither is a folder outside the workspace. Each file is kept once, like
  every other (`artifact_site_files`, step 2 of `moorage.sqlite`); the artifact's `sha256` is a digest
  of the site's paths and their bytes and names no file. The same site linked again in its thread is
  the same artifact; a changed one is a new artifact. It runs from one signed address that ends in a
  path in the site, so links between its pages work, and every page carries T3 Code's sandbox
  policy without `allow-same-origin`, in the app's frame and in a new tab. A script in it runs in an
  origin of its own: it can't read the sign-in cookie or the app's storage, the server asks a
  session of every call that gives the app's data, and other artifacts need addresses of their own.
  It may still load from the web, as T3 Code's drawn pages do. An address lasts an hour, like T3 Code's own, so
  a link clicked in a site left open longer finds nothing until the site is opened again. A website
  can't be sent to a thread or saved as one file yet. `docs/internals/04_environment-auth.md` names
  this exception to "one file per address".
- Products and Projects, a part of their own. Ours alone: `apps/server/src/moorage/products/`,
  `packages/contracts/src/moorageProducts.ts`, `packages/client-runtime/src/moorageProducts.ts`,
  `packages/client-runtime/src/state/moorageProducts.ts`, `apps/web/src/moorage/products/`,
  `apps/mobile/src/moorage/` and `apps/mobile-nitro/src/moorage/products.ts`, which only reads the
  Projects to get their code. Nothing else reads its tables, so it can move to a program of its own.
  T3 Code's files hold a line or two each: `server.ts` (its layer, beside the artifacts' one and
  apart from it), `ws.ts`, `auth/RpcAuthorization.ts`, `environment/ServerEnvironment.ts` (the
  capabilities `moorageProducts` and `moorageExampleWork`), and in `packages/contracts/src` `rpc.ts`,
  `environment.ts`, `clientRpcPermissions.ts` and `index.ts`; `rpc/client.ts` and `package.json`
  in `packages/client-runtime`.
- Agents and Projects' code. `products/agent/` holds `project_checkouts` and `project_get_code`,
  registered in `mcp/McpHttpServer.ts` like the Work tools. A clone, the app's or an agent's, goes through
  `products/CheckoutClone.ts`, which `ws.ts` calls for `projectCloneStart` and Retry, so both get the
  same folder, branch and setup. Another computer is reached only through a peer link: the server
  that keeps Products asks the linked environment's own `project_get_code` with the Project's
  repository, branch and setup (`code`), since only it knows them, then keeps the default. A linked
  environment clones the `code` it is sent even when it keeps Products of its own, and refuses
  `code` from anyone but a peer link. Whether a folder is a Project's checkout is decided once,
  `isMoorageCheckoutOf` in contracts, for the apps and the server alike; the code folder's setting
  is read by `codeFolderSetting` there too, and the folders a clone goes in below it by
  `codeFolderBelow`. T3 Code's Projects folder is that same setting, and once it is set T3 Code puts
  new projects there too; until then they go by our one folder for agents (`resolveProjectsRoot`).
  Both phone apps use its row and form for it, named Code folder and next to the switch for host
  folders. Its apps save only the folder, so the server keeps the host folders that our default has
  (`keepHostFolders` in contracts). The switch is T3 Code's `SettingSwitch` with our reading of the
  setting and `writeHostFolders`, since computers on the default need another patch than the rest.
- A folder of its own for each thread in a Project is T3 Code's own worktree, and what turns it on is
  T3 Code's own Workspace setting (`defaultThreadEnvMode`), so every app, agent and schedule reads the
  same thing and nothing of ours decides it. A folder that becomes a Project's code gets New worktree
  saved on it, unless a workspace was chosen on it or for its whole computer: a clone in
  `products/CheckoutClone.ts`, any other folder in `adoptCheckout` (client-runtime's
  `moorageProjectStart.ts`), which every app's `watchFoundCheckouts` calls for the folders that were
  there before the Project was; a choice in their `t3.json` stays. Turning
  it off is choosing Current checkout there. Don't add a switch of ours beside it.
- A Project's setup command is saved on each of its folders as a T3 Code script, and the same watch
  keeps it as the Project has it (`refreshSetups`). The script's id is made from what it runs, so one a
  person changed is told apart without keeping what was given (`withMoorageWorktreeSetup` in
  contracts). An app does it, not the server: a setup is a command that runs on that computer, so it
  takes a session that may save scripts there, while changing a Project does not.
- What a thread's worktree needs that T3 Code does not do. Ours alone:
  `apps/server/src/moorage/threadFolders/`, `packages/contracts/src/moorageThreadFolders.ts`,
  `packages/client-runtime/src/state/moorageThreadFolders.ts` and `apps/web/src/moorage/threadFolders/`.
  What deleting the folder loses is read in one place, `threadFolderWork.ts`, with the clean-up's own
  checks (`StorageCleanup.checks`), so the question never says less than the clean-up knows. Branches
  and stashes stay in the Project's folder, but a submodule keeps a repository inside the worktree,
  and that goes. The app reads it once more after the agent has stopped, right before it deletes. When
  the fetch T3 Code asks for fails, `lastFetched` gives the launch the remote branch as it was last
  seen; don't fetch there, as a helper's worktree starts from its parent's commit.
- The branch a new thread starts from is the Project's, never the one its folder happens to be on: an
  agent that works in the folder itself can leave it on any branch. The composer and
  `defaultWorktreeStrategy` in `mcp/toolkits/project/handlers.ts` both take `origin/HEAD` first.
- An agent in a thread that starts another with `t3_thread_launch` and names no workspace gets what the
  Workspace setting says, like a person or an outside client; T3 Code gives it the project root. A rule
  of ours (`rules/agentRules.ts`) keeps agents from asking for that root by themselves. Helpers
  (`delegate_task`) and `create_threads` stay in their caller's folder, as T3 Code means them to.
- That folder's own branch (`threadFolders/mainFolder.ts`). The app compares it with the Project's
  delivery branch and offers to put it back. Putting back only switches and moves forward: it asks
  T3 Code's `assertCheckoutIdle`, refuses anything `threadFolderWork.ts` finds unsaved, and never lets
  Git replace an ignored file (`--no-overwrite-ignore`), which is also why submodules stay as they are. Nothing puts a folder back by itself.
  Nothing is said where threads work in the folder itself, for a worktree of another checkout, or for
  a branch the computer has never seen: those would be false alarms (`moorageMainFolder.ts`).
  The phone apps list such Projects per computer (`createMisplacedProjects`), not per Project, as they
  have no Project settings.
- A Project's folders take its name (`hasFolderName` and `renameCheckouts` in client-runtime's
  `moorageProjectStart.ts`) unless a person gave them one.
- Clones (`products/UnfinishedClones.ts`, used by `ProjectCloneTracker.ts`). Git clones into a hidden
  folder beside the destination, which is then moved into place whole. So whatever is in a Project's
  folder is somebody's, and no Retry, Remove or crashed Git may empty it: never call T3 Code's
  `discardClone` for one. A download Git finished gets a mark, and from then on only Cancel, Remove or
  its own success deletes it: on Windows a virus scanner can hold its files for longer than we wait,
  and the next try then only moves it (`whole`). Unfinished clones are kept over a restart, without passwords or tokens, and
  come back as failed, never by themselves, because a retry runs with the rights of whoever asks for
  it. A thread's Try again also retries the clone it waits for (`CheckoutClone.resumeForThread`).
- Getting a Project's code for a new thread is one piece of code for the web and both phone apps,
  `packages/client-runtime/src/moorageProjectStart.ts`: which Projects have no code, what the clone is
  started with, joining one that runs, the computer's default and why it was refused. The phones'
  picker adds `state/moorageProjectStart.ts`. The draft must start in a new worktree
  (`cloneBlocksSend`): the server keeps a first message during a clone for nothing else. T3 Code's files
  hold a few lines each: `NewTaskRouteScreen.tsx`, `NewTaskDraftScreen.tsx` and
  `new-task-flow-provider.tsx` in `apps/mobile`, and `NewChatProjectScreen.tsx`, `NewChatScreen.tsx`,
  `newChatContext.ts` and `preferences.logic.ts` in `apps/mobile-nitro`. A folder being cloned reads as
  no repository, which would turn the draft back to the current checkout, so both take it as one, and
  read its branches again when the clone is done or gone (`createCodeArrivedAtom`).
- Where a new thread starts under a Product or Project is decided in `products/firstStart.ts` alone
  (`startInProject`, `startInFolder`, `startThreadIn`). T3 Code's sidebar, palette and shortcuts ask
  it first and keep their own rules for All. The branch a Project names is made its clone's
  `origin/HEAD`, which is what T3 Code, the phones and agents take as the default branch, with
  `remote.origin.followRemoteHEAD` set to `never` so that T3 Code's refresh leaves it.
- Where Products live. Every app shows the list of one server, its home: the app's primary server
  when that one keeps Products (also while it restarts), else the main server the primary asks, else
  the one it used before while that is still in the app (or the one that took over from it), else,
  once no server is still connecting, the first that keeps them and is not a dev version. Only a main
  server keeps them (next point). So the web app the Linux server serves, the phone connected to it
  and a Windows desktop app that also connects to it show the same list.
  While the home is away, the last list read stays on screen and changes are refused; an app never
  takes another server's list instead. Settings > Products names the home, and the environments map and
  list, like the phones' Environments page, mark it as the main server.
- Which server is the main one is saved on every server (`main_server` in `moorage.sqlite`), and
  `mainServer/MainServerChoice.ts` is the one place that answers it. The operating system, or
  `T3CODE_MOORAGE_PRODUCTS`, only says what a server starts as that has saved nothing: a Linux server
  that runs on its own starts as its own main server.
  - It can change while the server runs, so ask `makeIsMainServer` or `makeOnMainServer` each time and
    never at start. Every server opens the lists' databases: that a store is there says nothing.
  - Main servers that were linked hear of each other in the copies they send (`claim`), and
    `settle.ts` decides for both alike. An empty one joins. For the same lists (`id`) the later
    `chosenAt` counts, which is when a person gave it the job, so one that was off gives way when it
    is back. Two servers with lists of their own each go on until a person chooses; the later choice
    wins (`over`). Nobody else's word counts for other lists.
  - Only a request is believed in full: a link with full access let it in, which may do anything here.
    What comes back over this server's own link is no more than an answer, from a server that may have
    no rights here. An empty server may join on it; one with lists asks the person. No session says
    which computer it belongs to, so this can't be looked up. Instead the server with the newer choice
    sends its own request at once when it hears from the other (`mustHear`).
  - Giving way only stops using the own lists. They stay in their databases, with the keys of their
    MCP servers, and can be chosen again. Nothing here may merge, send or delete them.
  - `take` and `follow` are on disk before they return (`synchronous = FULL` for that one write): a
    power cut that undid one could leave two main servers.
  - When the answer can't be read, the server is no main server: better no list for a while than two.
  - A change that began just before the choice still ends in the old lists.
  - A server from before this (no capability `moorageMainServerChoice`) can't give way. It keeps its
    own lists until it is updated, and nothing is asked until then.
- The main server, for the agents of every linked computer (`apps/server/src/moorage/mainServer/`).
  Only it saves, and nothing is synced between databases.
  An agent elsewhere has the same Work, instruction and skill tools. Each tool is in two halves: its
  `agent/handlers.ts` finds out what only the agent's own server knows (who calls, its thread's
  repositories and files, whether a person typed the words), and its `agent/served.ts` does the rest
  with that alone, wherever it is asked from. `askMainServer.ts` is the one way between them, so no
  tool knows where the store is. Never read a thread in a `served.ts`: it is on another computer.
  - Another server comes in through one tool, `moorage_main_server`, which only a link with full
    access may use. So no tool an agent sees has a hidden parameter that could be forged. A link is
    believed about its agents, as it could run anything here anyway.
  - The computers learn who the main server is from the copies it sends, and call it over their own
    link to it: each side needs one, both with full access. Its name stays when the link expires, so
    an agent is told whom to link again.
  - Its id is in `products_state` of the Products database, so that it goes where the job goes, and not
    in the descriptor, which belongs to the computer.
  - A change is noted under its request's id before it runs (`AnsweredRequests.ts`), so a retry after a
    lost reply gets the same answer, also after a restart. One that was cut off in between is never run
    again: the agent is told that it may have been saved. The notes are in `moorage.sqlite` and not in
    the store's own transaction, which would need them in three databases.
  - Hearing of a main server, or losing it, must not restart an agent: `agentSession.capabilities`, which
    a live session is checked against, leaves out what it adds (`offered`). A running thread gets the
    tools with its next session. `project-code` is a capability of its own because "here" means another
    computer for the tools about Projects' code.
  - `skill_decide` and `instructions_decide` ask the main server how long a suggestion has waited,
    never since when: two computers' clocks differ.
  - A version that doesn't fit is named by the capability `moorageMainServer` and the answer `unknown`.
    An error of a tool reaches another server as its text alone, so it can't carry a code.
- Instructions of a Product and a Project. People write them, every version stays
  (`apps/server/src/moorage/products/InstructionStore.ts`, in the Products database), and every
  provider's threads get them. They have nothing to do with `AGENTS.md` or `CLAUDE.md`, which each
  agent reads by itself. `RuntimePolicy.ts` asks `moorage/instructions/ThreadInstructions.ts` once a
  turn, by the repository of the thread's folders, and puts them on the policy as
  `productInstructions`; `provider-core`'s `moorageInstructions.ts` turns them into text.
  - The server remembers what each thread got (`thread_instructions` in `moorage.sqlite`). When a text
    ends, the conversation still holds it, so the thread is told that it ended, and stays told.
  - A removed Project's instructions stay for its repository. Its slug is what they hang on, so no
    other Project gets that slug (`removed_slugs`), and adding the repository again gives it back. A
    Product has nothing but its name to know it by, so its own go with it.
  - Settings > Products edits them (`InstructionsSection.tsx`), and a thread's details show what it was
    told (`ThreadInstructionsBlock.tsx`), both in `apps/web/src/moorage/products`. The Products list
    leaves them out and no app keeps them on its device, since people may write there what should not
    lie on every phone. T3 Code's files hold a line or two each: `threadDetailsItems.ts` and
    `ThreadDetailsPanel.tsx` (the row), `settingsSearch.ts`, and the same wiring files as Products.
  - `moorage.instructions.waiting` names the thread of every suggestion, never its text, so the notice
    in that thread (`InstructionsSuggestionBanner.tsx`) costs the chat one small read. Its window loads
    when somebody opens it (`InstructionsSuggestionDialog.tsx`). Its T3 Code
    lines are beside those of the skills notice, in `useSystemComposerBanners.tsx` and
    `ChatComposer.tsx`.
  - Agents read, suggest and decide on them with `instructions_read`, `instructions_suggest` and
    `instructions_decide` (`moorage/instructions/agent/`), offered with the Work tools and named in
    their rules text, also on a linked computer. A suggestion waits in the store until a person approves
    it, by a click (`moorage.instructions.decide`) or by a yes typed in the thread that suggested it,
    which `instructions_decide` passes on. That yes is checked as for skills (below), and counts only for
    the text that waited when it was typed. Hidden characters always need the click, as only the
    windows show them. An approved text becomes a version in the agent's name. An agent with a
    terminal, or with the preview browser while a person is signed in there, can still act as that
    person; the rule keeps out what an agent was talked into, not an agent that has the person's keys.
  - `buildRuntimeInstructions` carries the text to ACP, Cursor, Copilot, OpenCode and Muse Code, which need no
    lines of their own as long as they hand it their whole `runtimePolicy`. Codex gets entries of
    their own, each under its 4,000 bytes, which is where the limit people see comes from. Pi gets a
    command before a turn. Muse Code puts T3 Code's text into every prompt, which its recorded
    conversations check; ours goes in only when it changed or a compaction dropped it
    (`makeInstructionsOnce`). Only Claude and OpenCode 2 tell their own subagents too.
  - Claude Code records the system prompt with a conversation's first request and sends that record
    until it compacts, so a new process with another prompt changes nothing. Claude therefore gets
    the first text in its system prompt and each later one beside a message, each section tracked by
    itself with the app notes' digests (`moorage/instructions/claudeInstructions.ts`). A
    `SessionStart` hook for `compact` hands over what changed, as a compaction builds the prompt from
    what the process started with. `SubagentStart` does it for its subagents.
  - A turn that is only a slash command goes without a text that changed since the last message, on
    Claude and the ACP agents alike; the next message brings it.
  - A server that keeps no Products answers from a copy (below); `instructions/instructionCopy.ts` is
    both ends of it.
  - `isT3RuntimeBlock` in `orchestrationInstructions.ts` must know every section that
    `buildRuntimeInstructions` writes, or a replayed prompt shows it as the person's words. A new
    section of ours only needs its name in `ServerSection` in `moorageInstructions.ts`.
  - `ProviderSessionManager.ts` leaves them out of the key of a loaded thread. No test fails without
    that line; each edit then costs Codex a needless `thread/resume`.
- A Project's delivery branch travels with its instructions, as an entry of the kind `delivery` that
  `InstructionStore.ts` makes from the Project's settings. Nobody wrote it, so `instructions_read` and
  a thread's details leave it out. A linked computer from before this kind refuses the copy and keeps
  its last one until it is updated.
- Our own rules for agents: Work Items, `/delegate`, folders of new threads, visuals, `turn` and the skill tools
  (`apps/server/src/moorage/rules/`). `moorage/agentSession.ts` puts them on every turn, as sections
  of `productInstructions`, so they reach each provider the way described above and T3 Code's prompt
  texts hold none of ours.
  - An agent gets a rule only with the tools for it. Cursor and both of OpenCode find out by
    themselves whether T3 Code's tools arrived, so they ask `instructionsWithTools`.
  - A provider's own subagents get only the `turn` rule and the skills
    (`subagentInstructions`): a rule such as "asking you to build it is their yes" is for the agent
    a person talks to. Such a subagent calls tools as its thread, so the server can't tell them apart.
  - A captain, T3 Code's thread that only runs other threads, can call nothing but
    `mcp/captainTools.ts`. So it gets the rule for `/delegate` alone, no skills and neither the
    `work` nor the skill capabilities, while what people wrote for its Product still reaches it. The
    threads it runs get everything.
  - `agentRules.test.ts` tries every provider with the fakes of its own tests and fails when a rule
    is missing or comes twice, also when a new provider is not in it. `agentContext.json` beside it
    holds the size of our texts and tools; T3 Code's `provider/agentContextBudget.json` stays as it
    is, since its test leaves ours out with `withoutMoorage`.
- Copies on linked computers (`apps/server/src/moorage/copies/`). The server that keeps Products works
  out what a thread in each repository gets and posts that finished table over its links
  (`CopySender.ts`); the other server only looks a repository up (`ReceivedCopies.ts`) and never
  learns Products, so two versions can't resolve them differently. It pushes because only the linking
  side holds an address and a token. A kind of copy is a `CopySource` listed in `copies/layer.ts` and
  a reader in `copies/kinds.ts`, whose names the capability `moorageCopies` lists: a server that does
  not name a kind is never asked, and one whose reader fails on a text refuses it, so a changed format
  shows as "needs a newer version" instead of failing in its threads. A receiver takes copies from one home at a time and holds them only
  while that link is live. Digests decide what is sent, never version numbers, so a home restored
  from a backup is still right. No tool of an agent reaches any of it.
- The daily backup (`apps/server/src/moorage/backups/`). `BackupSets.ts` saves, checks and restores
  one set and knows nothing of a schedule or a link, so that moving the main server can use it.
  `Backups.ts` runs it once a day on the main server, asked anew each round, and sends the newest to one
  linked computer, where `ReceivedBackups.ts` keeps it. How a person puts one back is in
  `docs/user/restore-backup.md`.
  - A set is the three databases of the lists and a manifest, which is written last. All read
    transactions begin before the first copy, Products' last, so what an item or a skill names is in it.
    A new database of the lists goes into `MOORAGE_BACKUP_DATABASES`, and the manifest's `format` up.
  - `restore` takes a table with any row for somebody's data, except those in `OWN_ROWS`, which a new
    server fills itself. A step that seeds a table adds it there.
  - A restore is decided by `restoring/ready.json`, and then the next start finishes it, before each
    of the databases opens (`finishRestore`), whatever stopped. With nobody using the lists it moves
    the files. With a server using them (`replaceOpenLists.ts`) it holds the write lock of all three,
    replaces every row, decides, and commits; `user_version` tells which of them have it. It copies
    rows and not pages with SQLite's `backup()`, which can't hold a lock on all three meanwhile.
  - Nobody hears of such a restore from a store's own changes. A store that tells the apps or keeps
    something in memory registers with `onListsReplaced`.
  - Whoever restores over lists that are in use must keep others from starting a change meanwhile:
    one that waits for the lock is saved into the new lists.
  - A server can have had other lists before, so only backups of the ones it has now count as its own.
  - `t3 backup restore` also makes the server the main one (`restoreHere.ts`), unless it asks another:
    only a person takes the job from that one. `BackupSets.restore` leaves the choice alone, as a move
    makes its own.
  - The receiver checks only that all bytes are there. It may be older than the main server, and a
    backup it could not open itself is still one.
  - A received backup stays when the link ends, as that may be the day it is for. They lie in a folder
    of the main server's permanent id, so another server's never push them out.
  - One computer gets them and keeps that job while it is off, until it has had no new one for
    `MOORAGE_BACKUP_AWAY_MS`. Then the first other one that takes a backup has the job for good.
    `receiversOf` says in which order they are asked, and `sendIfDue` when to go on to the next.
- Work Items, Milestones and Goals, a part of their own, kept on the main server like Products and
  apart from them: a Work failure leaves Products and
  Artifacts on. Ours alone: `apps/server/src/moorage/work/`, `packages/contracts/src/moorageWork.ts`,
  `packages/client-runtime/src/moorageWork.ts` and `state/moorageWork.ts`. It holds everything
  Moorage keeps about an item (decisions, landings, notes, state history, links, holds, triggers,
  old numbers) so Moorage's items can be copied in later with `moorage.work.put`. It also keeps the
  threads each item is tied to (`moorage.work.tie`) by the thread's server and id, as a thread can
  be on another server than Work; a `put` leaves an item's ties as they are. Work on it ties its new
  thread once the first message is sent, so no app shows a thread that does not exist; until then
  the browser that holds the draft remembers the item. The kinds, states
  and moves are rows in its database that the server checks. Numbers are one sequence for items,
  Milestones and Goals; a new one takes the number after the highest, and at least 10000, so
  items copied from Moorage keep their lower numbers (`nextNumber` in `WorkStore.ts`). The server
  follows every pull request linked to an unfinished item through T3 Code's pull request reads
  (`WorkPullRequests.ts`); once one merges, its commits and merge commit count as merged
  (`moorage.work.recordMerged`), and a Story or Bug whose landings are all merged moves to Merged.
  The capability is `moorageWork`.
- Agents work with Work Items through tools of our own in T3 Code's MCP server
  (`apps/server/src/moorage/work/agent/`): list, read, file an Epic, Feature, Story or Bug (tied to
  the agent's thread as filed there), update (its parent too), note, record a landing, link a pull
  request, accept or reject, mark Done, and add an item to the thread. Agents file no Tasks. The
  work kinds decide what may sit under what, for agents and people alike, and a move drops what the
  item covered of its old parent's requirements. An accept needs no words, but for a helper (below).
  `put` and `remove` stay with the person: no tool does them, and `WorkStore` refuses them from an
  agent. Each change keeps the agent and its thread
  (`MoorageWorkActor.thread`); the name the history shows carries the thread's title, and an
  agent's update leaves a note that says what it changed. The tools and their rules reach only a
  thread whose session holds the MCP capability `work`, which a server gives where its Work storage
  opened, on the main server, or where it knows another one (`moorage/agentSession.ts`). T3 Code's files hold a line or a few each:
  `mcp/McpHttpServer.ts` (the tools in `layerTools`, registered with `toolkitRegistration`, so they
  need no work-log copy in `T3_MCP_TOOLS` and show as plain tool calls) and
  `mcp/McpInvocationContext.ts` (the capability).
  - A helper takes its task from the agent that started it, so nothing in the task is a person's yes.
    It accepts, rejects, marks Done or sends back only with a whole sentence that a person typed in a
    thread above it, and that each agent on the way wrote to the next (`work/agent/passedWords.ts`).
    The decision keeps the words, and a note says who passed them on. A person who writes to the
    helper is a person there. The check is for an honest agent that makes a mistake, not for one that
    cheats, and a full ban would be wrong: helpers finish long clean-ups that people ask for. Whether
    the words mean that item only the agent can judge, but for up to three words, such as "yes, do
    it": those count only in the newest message the person typed in that thread.
  - `moorage/startedByAgent.ts` says what a helper is: a delegated thread, and one that an agent
    opened or forked, until a person types in it. T3 Code's `hiddenFromSubagents` knows only the
    first. A fork has the conversation of its source, so nobody needs to pass on what is in there.
  - Words count from a stored message, not from one that was cancelled in the queue or taken back, nor
    from an answer to a question card, which holds the agent's own text. An agent can edit a message
    that waits, so a changed one also needs what `PersonWords` heard. One that an agent edits and then
    promotes looks new again; that is left open.
  - A helper started from a linked computer has its starter's thread there, so only what a person
    types in its own thread counts. Messages that came along with a thread moved from another computer
    count as typed there, as nothing marks who wrote them.
  - `evals/mcp-tool-use/run.ts` lists every tool of ours (`MOORAGE_TOOLS`) and sends the rules as a
    session gets them; the Work tools only for a case whose world sets `workAccess`. The cases are in
    `cases/work.ndjson`.
- MCP servers of Products and Projects (`apps/server/src/moorage/mcpServers/`). A linked computer learns
  them from a copy (`GivenServers.ts`) and applies them itself, the same way the server that keeps
  Products does.
  - They become servers of the matching T3 Code projects, in `projectSettingsOverrides` of T3 Code's own
    settings, so T3 Code starts them, keeps their keys and signs in to them. That needs no line in the
    files that start sessions. An overlay at the place where a session's servers are read would need one
    in each reader, and Settings > Tools would not show them.
  - `settle.ts` decides for one server in one project. What a person has, changed or removed there stays
    as they left it: `placed_mcp_servers` in `moorage.sqlite` holds a digest of what the settings held
    after the last write, and anything else is theirs.
  - A clone's project is there before its code, when its folder names no repository yet. So a clone
    gives it its servers when Git is done (`cloneHooks` in `products/CheckoutClone.ts`), before the
    thread that waits for it starts.
  - Products never hold a key, only its name (`withoutKeys` runs on every save). Each computer keeps its
    own in the secret store, and a server reaches no project before its keys are there. The app hands
    a key to every computer it is connected to; no server passes one on. When a link ends its projects
    lose the servers and the keys stay, so linking again asks for nothing.
  - T3 Code ends a sign-in when a person removes a server in its settings. A round that removes one or
    changes its address does that itself (`endSignIns`).
  - Saving one asks for the right to change settings, unlike the other Product calls, as a server is a
    program that starts on every computer that gets it. No tool of an agent reaches any of it.
- Managed skills (`apps/server/src/moorage/skills/`, `apps/web/src/moorage/skills/`,
  `packages/client-runtime/src/moorageSkills.ts`, the rules for a skill's files in
  `packages/shared/src/moorageSkillBundle.ts`, which the server and the editor both use).
  - `SkillSource` is where a server gets finished sets from: its own store, or the copy another server
    sent. `ThreadSkills` finds a thread's Projects the way the instructions do, so both always belong to
    the same Projects, and remembers what each turn was given in `moorage.sqlite`, which every server
    has. Clients ask the thread's own server (`moorage.skills.forThread`) and never match repositories.
    Only "Save as a skill" does, since a thread list can't ask that for every row's menu.
  - "For one project first" is one fact on the skill (`trial`), not a fixed version in every other
    place: those could not be told from the ones a person set, and ending it would remove them too.
    A server that leaves `trial` out of a skill does not know it and would publish for everybody, so
    clients offer it only where the field is there.
  - Claude gets the skills as a plugin and no list, since it keeps the prompt a conversation started
    with. It announces new skills by itself, but neither ended nor changed ones, so a note goes beside
    the next message. Other agents get a list with version numbers each turn, as one more entry in
    `productInstructions`.
  - The set is its own field on the MCP session, not part of `tools`: there, every published skill would
    look like changed settings and block threads whose background work still runs.
  - `worktreeStaging.ts` puts links into `.agents/skills` of linked worktrees. A branch can turn that
    folder into a link that leads anywhere, and people keep `moorage-*` folders of their own, so it
    removes only links into our `bundles` folder and checks the place again right before each step.
    Windows needs special rights for such links and copies could be taken for a person's folder, so
    nothing is put there.
  - Skills and Work Items know their owner by its short name (slug). A removed Project's goes only to
    its own repository again, and a Product added again under its old name has its own back.
  - The evals for the tools (`evals/mcp-tool-use/cases/skills.ndjson`) have only had dry runs.
  - What to do when a skill is wrong or misses a rule stands under the skill itself, on disk and in
    `skill_read` (`skillNote`). In the instructions agents passed over it: in a trial with two small
    models none of eight runs suggested a skill change, and with the note seven did.
  - `skill_decide` publishes for a person only where they typed the quoted sentence in that thread after
    the suggestion. `PersonWords` notes it as it arrives from an app and nothing else can: in the stored
    messages an agent can edit one that waits, promoting gives an old one a new time, and an answer
    holds the agent's own question. Whether they meant
    the suggestion only the agent can judge, and one that follows a stranger's text may judge wrongly on
    purpose. So what can run, download or install something still needs a click, and the history keeps
    the whole message, not the part the agent quoted. An agent whose shell is not limited could
    still sign in to the server as the person, here as with every approval.
  - A file that is not text goes to clients and into the copy's list as its digest and size (`binary`),
    and its content only when somebody asks for it. The server decides from the bytes what is text: a
    text passed off as a picture would reach agents without a person having seen it.
  - Hiding an agent's own skill (`replacesOwn`) is one fact on the managed one, and each adapter hides
    the names of the set its session has (`hiddenSkillNames`). In T3 Code's `disabledSkills` it would
    also hold in folders that get no managed skill, and leave agents there with neither. As a part of
    `tools` it would block Claude threads whose background work still runs. Codex then drops our link in
    a worktree too, as it has the same name, and gets the skill from the list and `skill_read`. Claude
    knows its own skills by their folder, so one whose folder has another name than its SKILL.md stays.
  - `LocalSkills` reads only folders it finds itself: a path from an app must be one of them. It follows
    links to a skill's folder, as people link one into each agent's, and none inside it.
  - A linked computer reads its skills from a copy (`skillCopy.ts`, its text in `skillCopyFormat.ts`),
    and asks the main server only for a version the copy lacks:
    each skill is in it once and repositories point to it, and one blob holds one version's files. It
    takes a copy only whole and with exactly the files the home published. It does not check the rules
    for a skill again: with other rules than the home's, one refused skill would hold back every later
    change, also switching a skill off. One from before skills held pictures refuses every copy with a
    picture or more than 2.5 MB of text in one skill, and goes on with what it has until it is updated.
- A thread's Work Items show in T3 Code's Linked items, drawn by
  `apps/web/src/moorage/panel/ThreadWorkItems.tsx`. T3 Code's files hold a line or two each:
  `ChatView.tsx` (Linked items is offered when the thread holds an item), `CommandPalette.tsx`
  (Show linked items likewise) and `pullRequest/ThreadPullRequestsPanel.tsx` (the items under the
  pull requests, and in its count) in `apps/web/src/components`.
- Items and artifacts a conversation's message names ("Bug 233", `[Lisbon plan]()`, the app's own
  `/products/...` address) show as chips that open them beside the thread, drawn by
  `apps/web/src/moorage/mentions/`. Work chips show in threads of the server that keeps Work
  and of those whose agents ask it (`moorageAsks` in the config an app gets as it connects, so a
  computer linked just now shows them after the next connect), and only once the message is written. T3 Code's files hold a line or two each, in `apps/web/src`:
  `markdown/wordsHast.ts` (the pass that marks the words, after sanitizing; `wordsHast.test.ts`
  tests the words and the addresses),
  `components/ChatMarkdown.tsx` (the link renderer asks for a chip first; its browser test shows a
  finished message's chips), and, in `components/chat`, `TimelineAssistantRows.tsx`,
  `TimelineUserMessageRow.tsx`, `ProposedPlanCard.tsx` and `ComposerPendingUserInputPanel.tsx` (the
  messages, plans and questions where chips may show; file previews and pull requests show none).
  `components/ui/shared-tooltip.tsx` can also open for a held touch.
- `/delegate` writes `5 × model:<account>/<model> effort:high` into the message: T3 Code's own model
  mention with the count before it and the effort after it, so a client that doesn't know the command
  still shows the model's chip. `packages/client-runtime/src/moorageDelegation.ts` reads and writes
  it, and `moorageDelegationRuns.ts` beside it matches it with the subagents that ran;
  `moorageDelegationText.ts` words it, all for every client. `apps/web/src/moorage/delegate/` draws
  the list, chip, card and line; the phone apps draw all but the card, in
  `apps/mobile/src/moorage/delegate/` and `apps/mobile-nitro/src/moorage/`. The first
  has been seen on an iPhone simulator; Android and the second have not been tried.
  - "Any account" is an account id the server makes up (`any-claudeAgent`), so an agent only copies
    it. `packages/shared/src/moorageAnyAccount.ts` holds the rule, and
    `apps/server/src/moorage/delegation/askedTarget.ts` applies it for `delegate_task` and
    `create_threads`. It also puts `effort` under the name the model's provider uses. A linked
    computer does not know these ids.
  - Agents learn it from `moorage/rules/agentRules.ts`. It has been tried with real agents, but has
    no evals.
  - T3 Code's files hold a few lines each: `composerEditor/mentions.ts` and
    `composerEditor/triggerContinuation.ts` in `client-runtime` (every app's menu stays open past the
    command's spaces), `OrchestratorMcpService.ts` in the server, and in `apps/web/src`:
    `composer-logic.ts` (the same for a menu that opens), `components/contextChipParts.tsx`,
    `ComposerPromptEditorTiptap.tsx`, and in `components/chat` `ChatComposer.tsx`,
    `ComposerCommandMenu.tsx`, `ModelMentionChip.tsx`, `QueuedRunsControl.tsx`,
    `SkillInlineText.tsx`, `TimelineUserMessageRow.tsx`, `composerSlashCommandSearch.ts`,
    `composerSubmission.ts` and `useComposerMenuItems.ts`.
- The new phone app's message box, model picker and `/` menu keep our parts in
  `apps/mobile-nitro/src/moorage/`, with single lines in T3 Code's `Composer.tsx`, `ModelPicker.tsx`
  and `ComposerCommandMenu.tsx`: `modelChipUsage.tsx` (the bar in the model button),
  `modelPickerUsage.tsx` (what's left on each account), `composerMenu.tsx` (our commands, a list to
  add to, and the ones a person turned off) and `threadSkills.ts`, which puts the managed skills among
  the agent's own where the composer reads them, so its chips and menus need no lines for them.
- Linked computers a phone has not added yet: `packages/client-runtime/src/state/moorageLinkedMachines.ts`
  finds them for both phone apps; each app's `state/peerLinks.ts` gives it that app's atoms. T3 Code's
  Linked environments page of a computer has our Add to this device and Browse threads under each link
  (`LinkedEnvironmentsList.tsx`, `LinkedEnvironmentsScreen.tsx`).
- Server updates on the phones. T3 Code's apps look for newer releases themselves, for the environment
  page and for Update all servers. They also connect to T3 Code's servers, whose versions look like ours
  with higher numbers, so `packages/client-runtime/src/moorageReleases.ts` tells from what a server can do
  whose releases it takes. Anything new that looks up a release for a server has to ask it. Once our
  server has downloaded an update, its own section (`moorage/ServerUpdateSection.tsx`) takes the place of
  T3 Code's offer there: it waits for running work instead of interrupting it.
- The `$` and `/` menus: `packages/client-runtime/src/moorageProviderSkills.ts` adds managed skills
  and takes out hidden commands. `client-runtime`'s `package.json` hands it out as `providerSkills`: it
  passes on all of T3 Code's `providerSkills.ts` and puts ours in place of those with the same name, so
  every app gets it without a line of its own. Inside `client-runtime` import it by its own name.
- On the phone the same names are pills through `apps/mobile/src/moorage/workMentions.ts`. T3 Code's
  files that hold them, in `apps/mobile/src`: `lib/enrichedLinkPresentation.ts`, the
  `native/EnrichedMarkdownText.tsx` family (the pill and what holding it shows),
  `features/threads/ThreadFeed.tsx` and `PendingUserInputCard.tsx` (where they show), and
  `lib/appState.ts` (whether a screen reader is on, which can't see the color of a status).
- Made-up Work, Milestones and Goals (`packages/client-runtime/src/moorageSample*.ts`) exist only
  on a dev version: `scripts/moorage-next/example-work.ts` puts them on its server through
  `moorage.work.put`. Every other server shows the empty states. Apps take the types and helpers from
  `moorageWorkShapes.ts`, never from these files. The one exception is `products/copyPlan.ts` in the
  web app, which hands the Products of an old browser to the server and leaves the made-up ones out;
  `oldBrowserProducts.ts` loads it only where there are such Products.
- Buttons that can't do their work yet (Start, Run, New Goal and a Goal's own) show only on a dev
  version: `IS_DEV_VERSION` in `apps/web/src/moorage/devVersion.ts` guards everything that calls
  `panel/pretend.ts`. The phone apps have none.
- The sidebar's card and row for linked machines this device lacks (`SidebarLinkedEnvironments.tsx`)
  ask `peerLinks.list` with `storedOnly`, so showing the window contacts no machine. T3 Code's files
  hold a line each: `rpc.ts` in contracts (the option), `ws.ts` in the server (which answers it from
  `apps/server/src/moorage/storedPeerLinks.ts`) and `state/peerLinks.ts` in client-runtime.
- New panels of ours that load late go through `latePanel` (`apps/web/src/moorage/shared/latePanel.tsx`),
  never T3 Code's `lazyPanel` directly: a file that can't be loaded then only takes the panel's place.
  The Goal page and the parts of an artifact's page are older and still use `lazy`, without that.
- The sidebar's footer keeps T3 Code's buttons on every page, where T3 Code shows only Back
  (`isOnUtilityPage` in `SidebarChrome.tsx`). Builds and Threads are in
  `apps/web/src/moorage/sidebar/FooterItems.tsx`.
- `knip.jsonc`: the script that fills the dev version.
- `apps/server/scripts/dev-replay-agent.ts`: our example conversations, turns that stay at work or
  fail, and real calls of T3 Code's own tools.
- Agent feedback is off by default, since its reports go to the T3 team, who can't act on
  Moorage Next's own code: the default in `packages/contracts/src/settings.ts`, the order in
  `apps/server/src/mcp/McpHttpServer.test.ts` and `SettingInheritance.test.ts`, and
  `docs/user/telemetry.md`. On a conflict keep our default.
- `apps/web/src/components/DiffPanel.browser.test.tsx`: the test that reopens a sheet waits until the
  viewer has heard of the last scroll, since it failed on GitHub's busy machines. Take T3 Code's
  version once it waits for that too.
- `README.md`, `MOORAGE.md`, `FEATURES.md`, the second copyright line in `LICENSE`, `.local/` in `.gitignore`, and
  `scripts/moorage-next/`.

Internal names stay upstream's: package scopes (`@t3tools/*`), the server's `t3` command (the
service runs `t3 serve`), `T3CODE_*` environment variables and ids.

## The fork's own storage

Moorage Next keeps its own data beside T3 Code's, in the same state folder (`userdata`):

- `moorage-products.sqlite`, the Products and Projects and their instructions, with numbered steps of its own in
  `apps/server/src/moorage/products/migrations`. Every server has it, and only the main one uses it.
- `moorage-work.sqlite`, the Work Items, Milestones and Goals, with numbered steps of its own in
  `apps/server/src/moorage/work/migrations`. Every server has it, and only the main one uses it.
- `moorage-skills.sqlite`, the managed skill bundles (file blobs stored inline so update backups
  cover them atomically), revisions, bindings, and AI proposals, with numbered steps in
  `apps/server/src/moorage/skills/migrations`. Every server has it, and only the main one uses it.

- `moorage.sqlite`, with numbered steps of its own in `apps/server/src/moorage/migrations`. T3 Code
  skips its migrator once its own newest step is reached, so a step of ours in its list would not run
  after a merge. Never change a step that was released; add the next one to `MoorageDatabase.ts`.
- `moorage/artifacts`, one copy of every kept file, named by its SHA-256. T3 Code deletes from its own
  folders, so a record never points there. A file goes only when the bin is emptied and nothing else
  uses it.

- `moorage/backups`, the daily backups of a main server's lists, and `moorage/backups-received`, those
  another main server left here (The daily backup, below).

Back up all of them together, with the server stopped. The backup an update makes holds every
`moorage*.sqlite` beside `statev2.sqlite`, but not `moorage/artifacts`, which no update changes. The
dev seed (`vp run migrate-dev-db`) copies only `statev2.sqlite`. If `moorage.sqlite` is lost, the files in
`moorage/artifacts` stay but nothing names them. If `moorage-products.sqlite` is lost, the
Products and Projects have to be added again; nothing else is lost with them. If
`moorage-work.sqlite` is lost, every Work Item, Milestone and Goal and its history is gone.

An older release that finds steps it does not know leaves the storage alone: the server runs, the
artifact calls answer that the storage did not open, and the log says why. The next release that knows
the steps reads the events it missed and keeps what T3 Code still holds. A file T3 Code deleted in
between is gone. Going back by hand to a release from before the copies on linked computers (step 8)
does this on every server, linked or not: artifacts, their comments, snaps and what threads were told
are off until the server is updated again. An update that is undone by itself puts the old file back.
The same holds for a release from before the main server's tools (step 11 there, step 9 of
`moorage-products.sqlite`), where the server that keeps Products also has no Products until then.

## GitHub Actions

The repository is public, so GitHub's standard Linux, Windows and Mac machines cost nothing. T3
Code's workflows need paid runners and their secrets, so each one is disabled on this repository.
Only ours run, all named `moorage-*.yml`:

- `moorage-checks.yml`: the checks for a pull request's changed files, T3 Code's limit on how many
  files the web app loads at its start, and that none of them holds the made-up Work
  (`scripts/moorage-next/check-start-files.ts`). When the limit fails, an `import()` of ours is most likely within
  reach of `ChatMarkdown.tsx`, which T3 Code's EPUB preview also loads: move it to a file that only the
  main app reaches, as `moorage/panel/openWorkItem.ts` does. Never raise the limit for it.
- `moorage-nightly-tests.yml`: the full test suites, for every change that lands on `main`, every
  night, by hand, or on a pull request given the label `full tests`. Give every merge from upstream
  that label.
- `moorage-release.yml`: publishes `main` once those tests pass (Releases, below).
- `moorage-iphone-pictures.yml`: pictures of the phone app on an iPhone and an iPad simulator, showing
  Work, a waiting server update and `/delegate`. `scripts/moorage-next/iphone-server.ts` gives it the example data
  and an update that is never installed. It runs only by hand, from the Actions page or by giving a
  pull request the label `iphone pictures`.

A workflow that arrives with an upstream merge starts out enabled. After each merge, list them with
`gh workflow list` and turn off any that is not ours with `gh workflow disable <name>`.

Never use a runner label outside GitHub's standard ones: larger runners are billed for public
repositories too.

## Releases

When the full tests pass for the newest commit on `main`, `moorage-release.yml` builds the server for
Linux and Windows x64, starts the Windows one on a Windows machine, and publishes both with their
checksums as a GitHub prerelease. The Linux x64 archive also includes `build-shim/t3-build-shim` and
the `t3 build-service` subcommand, and `scripts/smoke-cli-archive.ts --expect-build-shim` verifies
both alongside `t3 serve`.
Versions follow T3 Code's nightly numbering, for example
`0.1.17-nightly.20261215.3`: the version after the one in `package.json`, so a release counts as newer
than a server built from source.

A server started by its service launcher (`t3 service install`) looks for a newer release every ten
minutes and installs it once no agent is working. The launcher backs the database up, tries the new
version, and goes back to the old version and data if it does not start; that release is then not
tried again. **Settings > Maintenance > Update Moorage Next automatically** turns this off. Only a
server installed from a release updates itself: one built from source has `package.json`'s version,
which belongs to T3 Code's stable track, and no release is published on that track here.

- To withdraw a bad release, delete it on GitHub. Servers that already run it stay on it until a newer
  one is published, so publish a fix.
- Never push T3 Code's tags or reuse its version numbers here.
- A release made by hand uses the workflow's numbering. A wrongly numbered one (a later date, a higher
  base version) is taken ahead of every correct release, so delete it at once.
- `scripts/moorage-next/build-release.sh <version> <folder>` builds the same files by hand, in a
  checkout made for it. It needs `cargo-xwin` and Rust's `x86_64-pc-windows-msvc` target beside the
  toolchain below.

## The installation on a computer

The Linux server is the central one; a Windows PC runs its own server and is linked to it under
**Settings > Environments**, so agents on Linux can start and follow work there. Each runs beside an
official T3 Code (`t3code.service`, `~/.t3`) and shares nothing with it.

| What               | Linux                                                           | Windows                                    |
| ------------------ | --------------------------------------------------------------- | ------------------------------------------ |
| Set up or repair   | `scripts/moorage-next/install.sh`                               | `scripts/moorage-next/install-windows.ps1` |
| Remove builds      | `scripts/moorage-next/install.sh --uninstall-builds`            | —                                          |
| Services           | `moorage-next.service`, `moorage-next-builds.service` (systemd) | task `moorage-next-<domain>-<user>`        |
| Server             | `http://127.0.0.1:3790`                                         | the same                                   |
| Tailnet address    | `https://<machine>.<tailnet>.ts.net:9450`                       | the same                                   |
| Data (T3CODE_HOME) | `~/.local/share/moorage-next/home`                              | `%LOCALAPPDATA%\MoorageNext\home`          |
| Versions           | `<data>/runtime/versions`                                       | the same                                   |
| Build service copy | `<data>/runtime/builds` (shims in `<data>/runtime/builds/bin`)  | —                                          |
| Service variables  | `<data>/service.env`                                            | the same                                   |
| Service logs       | `<data>/userdata/logs/boot-service.log`, `build-service.log`    | `<data>/userdata/logs/boot-service.log`    |

Both scripts install the newest release, and the server updates itself from then on (Releases).
On Linux, `install.sh` also installs `moorage-next-builds.service` as an independent systemd user unit
running from a stable copy under `<data>/runtime/builds` (outside `runtime/versions`, so server
restarts, updates, and version pruning never interrupt active builds). It writes `cargo`, `dotnet`,
and `t3-build-service` into `<data>/runtime/builds/bin` and places a marked
`# >>> moorage-next-builds >>>` `PATH` block at the end of shell startup files (`~/.profile`,
`~/.bashrc`, plus `~/.bash_profile`/`~/.bash_login`, and `~/.zshrc`/`~/.zprofile` when present or
when zsh is the login shell). The server itself prepends `<data>/runtime/builds/bin` to its `PATH`
at startup whenever that folder exists, so provider processes inherit the shims without a static
systemd drop-in. Re-running `install.sh` repairs units, shims, and `PATH` blocks without
duplicating them (moving the block back to the end and removing any legacy drop-in); binary updates
refresh `<data>/runtime/builds` atomically and the running build service restarts itself once idle
to pick up the new version.
`service.env` sets `DO_NOT_TRACK=1`, so the fork sends no usage data to T3's servers. On Windows the
server runs while the person is signed in, so lock the PC instead of signing out.

Never run T3 Code's own install scripts or `npx t3` for it: they install the official T3 Code.

The Linux server's tailnet route was added once with
`tailscale serve --bg --https=9450 http://127.0.0.1:3790`. Never use port 443 for it: a serve route
on 443 turns off public Funnel for the machine's other apps.

### Signing in from a browser

A new browser needs a one-time pairing link. On this machine run:

```sh
scripts/moorage-next/pair.sh
```

and open the link it prints in the browser. The browser then stays signed in while it is used.

## The dev version on this machine

A second service, `moorage-next-dev.service`, always runs the newest work in T3 Code's dev mode, at
`https://<machine>.<tailnet>.ts.net:9452`. Its code and data are in `~/.local/share/moorage-next-dev`,
apart from the installed version and from `~/.t3`.

```sh
scripts/moorage-next/dev.sh              # puts this checkout's last commit on it
scripts/moorage-next/dev.sh <branch>     # or another branch or commit
scripts/moorage-next/dev.sh pair         # a sign-in link for a new browser
scripts/moorage-next/dev.sh examples     # makes the example projects, threads and artifacts again
scripts/moorage-next/dev.sh stop
```

The examples are threads in each state: one at work, two that ask something, one that waits for a
permission, one that failed, and finished, pinned, snoozed and settled ones. T3 Code's Replay agent
plays them from `apps/server/scripts/dev-replay/moorageConversations.ts`, so they cost nothing. The
script ties the example Work Items to them through `moorage.work.tie`, as the app does. The example artifacts are in
`example-artifacts.ts` and `example-files/` beside the script, which adds them the way the app does.

`examples` deletes only projects inside the dev version's own `examples` folder and the artifacts,
Products and Work it made itself, which it lists in `examples/made.json`. It makes the example Products
through the server's own calls, and leaves out one whose name or repository a person already has. The server can only empty the whole bin, so the
script takes those out of `moorage.sqlite` directly; this is for the dev version's data alone. A
restart ends the thread that is at work; `examples` brings it back.

### Toolchain

`build-release.sh` and `dev.sh` need `vp` (Vite+, which brings the Node and pnpm versions `package.json` pins), Rust's
`cargo` and `patchelf`, found in `~/.local/share/moorage-next/toolchain/bin` or on `PATH`. The
toolchain folder holds the `vp` binary from the npm package `@voidzero-dev/vite-plus-cli-linux-x64-gnu`
(the `vite-plus` version in `pnpm-workspace.yaml`) with `VP_HOME` set to
`~/.local/share/moorage-next/toolchain/vite-plus`, and `patchelf` from the NixOS/patchelf releases.
Run `vp` with `VP_SELF_SETUP_NO_MODIFY_PATH=1`, or its first run adds itself to your shell profile.
