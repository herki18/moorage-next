// oxlint-disable effecttsgo/node-builtin-import -- a getter in one test has to look at the disk at once
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type {
  ServerSettings as ServerSettingsData,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StorageEntry, StorageRemovePart } from "@t3tools/contracts/moorageStorage";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { RPC_REQUIRED_SCOPES } from "../../auth/RpcAuthorization.ts";
import * as ServerConfig from "../../config.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "../../orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { ServerActivation } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as StorageCleanup from "../../storageCleanup.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { managedWorktreesDirectories } from "../../worktreesDirectory.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { withTurnStartLease } from "../../workspace/workspaceLease.ts";
import * as AgentFolder from "./AgentFolder.ts";
import { agentFolderVariables } from "./agentVariables.ts";
import { inspect, layerSettled } from "./lookThrough.ts";
import {
  beginRemoval,
  endRemoval,
  giveNameBack,
  holdWorktree,
  readAsides,
  readDamagedNotes,
  renameKept,
} from "./removalNotes.ts";
import * as Storage from "./Storage.ts";
import { makeStorageRpcHandlers } from "./storageRpc.ts";

const DAY_MS = 86_400_000;
const PROJECT = ProjectId.make("project-1");
const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55\n";

const shell = (overrides: Partial<OrchestrationV2ThreadShell>) =>
  ({
    id: ThreadId.make("thread-1"),
    projectId: PROJECT,
    title: "A thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    worktreePath: null,
    branch: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    status: "idle",
    activeRunId: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    createdAt: DateTime.makeUnsafe(-30 * DAY_MS),
    updatedAt: DateTime.makeUnsafe(-10 * DAY_MS),
    latestUserMessageAt: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    pinnedAt: null,
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const threadIn = (id: ThreadId, folder: string) => ({
  id,
  projectId: PROJECT,
  folder,
  startsLoginShells: false,
});

const fixtureWith = Effect.fnUntraced(function* (switches: Layer.Layer<never>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const environment = yield* HostProcess.Environment;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "mst-" }));
  const config = { ...(yield* ServerConfig.ServerConfig), baseDir: `${root}/data` };
  const place = {
    ...config,
    stateDir: `${config.baseDir}/state`,
    worktreesDir: `${config.baseDir}/worktrees`,
  };
  yield* fs.makeDirectory(place.stateDir, { recursive: true });
  const run = (cwd: string, ...args: string[]) =>
    git.execute({ operation: "storage-test", cwd, args });
  /** Pushes to the server of the test, and lets Git know as a push would. */
  const save = Effect.fnUntraced(function* (clone: string, name: string, branch: string) {
    yield* run(clone, "push", `${root}/origin-${name}.git`, `HEAD:refs/heads/${branch}`);
    yield* run(clone, "update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  });
  const makeClone = Effect.fnUntraced(function* (name: string) {
    const origin = `${root}/origin-${name}.git`;
    const clone = `${root}/code/${name}`;
    yield* fs.makeDirectory(clone, { recursive: true });
    yield* run(root, "init", "--bare", "-b", "main", origin);
    yield* run(clone, "init", "-b", "main");
    yield* run(clone, "config", "user.email", "storage@example.test");
    yield* run(clone, "config", "user.name", "Storage test");
    // As from a server: what is only on this computer counts as saved nowhere.
    yield* run(clone, "remote", "add", "origin", `https://example.test/${name}.git`);
    yield* fs.writeFileString(`${clone}/code.txt`, "code\n");
    yield* fs.writeFileString(`${clone}/.gitignore`, ".env\ntarget/\n");
    yield* run(clone, "add", ".");
    yield* run(clone, "commit", "-m", "first");
    yield* save(clone, name, "main");
    return clone;
  });
  const repo = yield* makeClone("project");
  const addWorktree = Effect.fnUntraced(function* (name: string) {
    const folder = path.join(place.worktreesDir, "project", name);
    yield* run(repo, "worktree", "add", "-b", `b-${name.replace(/\W/g, "-")}`, folder);
    return folder;
  });
  const addBuilds = Effect.fnUntraced(function* (folder: string) {
    yield* fs.makeDirectory(`${folder}/target/debug`, { recursive: true });
    yield* fs.writeFileString(`${folder}/target/CACHEDIR.TAG`, CACHE_TAG);
    yield* fs.writeFileString(`${folder}/target/debug/big`, "x".repeat(200_000));
  });

  const state = {
    settings: DEFAULT_SERVER_SETTINGS as ServerSettingsData,
    threads: [] as OrchestrationV2ThreadShell[],
    projects: [{ projectId: PROJECT, title: "Project", workspaceRoot: repo, deletedAt: null }] as {
      projectId: ProjectId;
      title: string;
      workspaceRoot: string;
      deletedAt: string | null;
    }[],
    terminals: [] as TerminalSummary[],
    /** Threads whose agent waits for the next message. */
    live: [] as string[],
    /** Threads that a task still runs in. */
    scheduled: [] as string[],
    /** As the database has them: their lineage is all that is left of them. */
    deleted: [] as {
      readonly id: string;
      readonly deletedAt: string;
      readonly parentThreadId: string | null;
      readonly relationship: "fork" | "subagent" | null;
    }[],
  };
  const idsOf = (threads: ReadonlyArray<{ readonly id: string }>) =>
    threads.map(({ id }) => ({ id }));
  const rowsFor = (query: string, id: string | undefined) => {
    if (query.includes("projection_provider_threads")) return [{ id }];
    if (query.includes("scheduled_tasks")) return state.scheduled.map((one) => ({ id: one }));
    if (query.includes("deleted_at IS NOT NULL"))
      return state.deleted
        .filter((one) => id === undefined || one.id === id)
        .map((one) => ({
          projectId: PROJECT,
          title: "",
          folder: null,
          isReadable: 1,
          isElsewhere: 0,
          sideChat: null,
          ...one,
        }));
    if (query.includes("FROM orchestration_v2_projection_threads"))
      return [...idsOf(state.threads), ...idsOf(state.deleted)];
    return [];
  };
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const [value] = values as [string | { readonly id?: string } | undefined];
    const id = typeof value === "object" ? value.id : value;
    return Object.assign(
      Effect.sync(() => rowsFor(strings.join(""), id)),
      { id },
    );
  };
  /** How far the clock of the disk is ahead: a file can't be given an older time than it has. */
  let daysLater = 0;
  /** What happens while a folder is looked through: its files are read when the clock is asked. */
  let meanwhile = () => {};
  /** A name that another thread has as well. */
  let sharedName: { readonly id: string; readonly name: string } | null = null;
  const activated = yield* Deferred.make<void>();
  const fakes = Layer.mergeAll(
    switches,
    Layer.succeed(ServerConfig.ServerConfig, place),
    Layer.succeed(HostProcess.HomeDirectory, `${root}/home`),
    Layer.succeed(HostProcess.Environment, {
      PATH: environment.PATH,
      CARGO_TARGET_DIR: "/shared",
    }),
    Layer.succeed(AgentFolder.IsInMemory, () => Effect.succeed(false)),
    Layer.succeed(AgentFolder.DiskClock, () =>
      Effect.map(DateTime.now, (now) => {
        meanwhile();
        return DateTime.toEpochMillis(now) + daysLater * DAY_MS;
      }),
    ),
    Layer.succeed(ServerActivation, Deferred.await(activated)),
    Layer.succeed(ServerSettings.ServerSettingsService, {
      getSettings: Effect.sync(() => state.settings),
      updateSettings: (
        patch: ServerSettingsPatch,
        guard: (current: ServerSettingsData) => boolean = () => true,
      ) =>
        Effect.sync(() => {
          if (guard(state.settings))
            state.settings = applyServerSettingsPatch(state.settings, patch);
          return state.settings;
        }),
      subscribeChanges: Effect.succeed(Stream.empty),
    } as unknown as ServerSettings.ServerSettingsService["Service"]),
    Layer.succeed(ProjectStore.ProjectStoreV2, {
      list: () => Effect.sync(() => state.projects),
      listShells: () =>
        Effect.sync(() =>
          state.projects
            .filter(({ deletedAt }) => deletedAt === null)
            .map(({ projectId, ...project }) => ({ id: projectId, ...project })),
        ),
    } as unknown as ProjectStore.ProjectStoreV2["Service"]),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getShellSnapshot: () =>
        Effect.sync(() => ({
          threads: state.threads.filter(({ archivedAt }) => archivedAt === null),
          archivedThreads: state.threads.filter(({ archivedAt }) => archivedAt !== null),
        })),
      getThreadWorktreePaths: () =>
        Effect.sync(() =>
          state.threads.flatMap(({ id, worktreePath }) =>
            worktreePath === null ? [] : [{ threadId: id, worktreePath }],
          ),
        ),
      getThreadShell: (id: ThreadId) =>
        Effect.sync(() => state.threads.find((thread) => thread.id === id) ?? null),
    } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
    Layer.succeed(ThreadManagement.ThreadManagementService, {} as never),
    Layer.succeed(EventSink.EventSinkV2, {} as never),
    Layer.succeed(IdAllocator.IdAllocatorV2, {} as never),
    Layer.succeed(GitWorkflowService.GitWorkflowService, {} as never),
    Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
      // Each thread has one session, which goes by its name here.
      isLive: (id: string) => Effect.sync(() => state.live.includes(id)),
    } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
    Layer.succeed(Orchestrator.OrchestratorV2, {
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2["Service"]),
    Layer.succeed(SqlClient.SqlClient, sql as unknown as SqlClient.SqlClient),
    Layer.succeed(GitManager.GitManager, {
      invalidateStatus: () => Effect.void,
    } as unknown as GitManager.GitManager["Service"]),
    Layer.succeed(TerminalManager.TerminalManager, {
      listMetadata: Effect.sync(() => state.terminals),
    } as unknown as TerminalManager.TerminalManager["Service"]),
    Layer.succeed(PendingSettleScripts.PendingSettleScripts, {
      has: () => false,
    } as unknown as PendingSettleScripts.PendingSettleScripts["Service"]),
    Layer.effect(ThreadCommandExecutor.ThreadCommandExecutor, ThreadCommandExecutor.make),
    Layer.succeed(TaskFolders.TaskFolders, {
      find: () => Effect.succeed(null),
    } as unknown as TaskFolders.TaskFolders["Service"]),
    Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
      resolve: (cwd: string) =>
        run(cwd, "remote", "get-url", "origin").pipe(
          Effect.map(({ stdout }) => ({ canonicalKey: stdout.trim() })),
          Effect.orElseSucceed(() => null),
        ),
    } as unknown as RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]),
  );
  const context = yield* Layer.build(
    Storage.layer.pipe(
      Layer.provideMerge(StorageCleanup.layer),
      Layer.provideMerge(
        Layer.effect(
          AgentFolder.AgentFolder,
          Effect.map(AgentFolder.AgentFolder, (own) => ({
            ...own,
            nameOf: (id: string) => (id === sharedName?.id ? sharedName.name : own.nameOf(id)),
          })),
        ).pipe(Layer.provide(AgentFolder.layer)),
      ),
      Layer.provide(ProcessRunner.layer),
      Layer.provideMerge(fakes),
    ),
  );
  const storage = Context.get(context, Storage.Storage);
  const agentFolder = Context.get(context, AgentFolder.AgentFolder);

  /** The list once everything in it was measured. */
  const list = (showsFolders = true) =>
    storage.page({ showsFolders }).pipe(
      Stream.scan(
        () => new Map<string, StorageEntry>(),
        (entries, update) => {
          const next = new Map(entries);
          for (const entry of update.entries) next.set(entry.id, entry);
          for (const id of update.gone) next.delete(id);
          return next;
        },
      ),
      Stream.map((entries) => [...entries.values()]),
      Stream.filter(
        (entries) =>
          entries.length > 0 && entries.every(({ measured, now }) => measured !== null && !now),
      ),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
  const entryOf = (folder: string) =>
    list().pipe(
      Effect.map((entries) => entries.find((entry) => entry.path === folder)),
      Effect.flatMap(Effect.fromNullishOr),
    );
  /** What a person does: opens the page, is asked, and agrees to what the question says. */
  const removeAs = Effect.fnUntraced(function* (folder: string, part: StorageRemovePart = "all") {
    const { id } = yield* entryOf(folder);
    const { proof, refusals } = yield* storage.ask({ id, part });
    expect(refusals).toEqual([]);
    yield* storage.remove({ id, part, proof });
  });
  /** The question a person gets, and what agreeing to it does. */
  const question = Effect.fnUntraced(function* (folder: string) {
    const { id } = yield* entryOf(folder);
    const answer = yield* storage.ask({ id, part: "all" });
    return { answer, agree: storage.remove({ id, part: "all", proof: answer.proof }) };
  });
  const temporaryOf = (name: string) =>
    agentFolder
      .environmentFor(threadIn(ThreadId.make(name), repo))
      .pipe(Effect.map((values) => Redacted.value(values.TMPDIR ?? values.TEMP!)));
  const finish = (daysAgo: number, ...names: string[]) =>
    Effect.map(DateTime.now, (now) => {
      const settledAt = DateTime.makeUnsafe(DateTime.toEpochMillis(now) - daysAgo * DAY_MS);
      state.threads.push(...names.map((name) => shell({ id: ThreadId.make(name), settledAt })));
    });
  const reasonsFor = Effect.fnUntraced(function* (folder: string, part: StorageRemovePart = "all") {
    const { id } = yield* entryOf(folder);
    const { proof, refusals } = yield* storage.ask({ id, part });
    // Asking is only for the person: removing has to refuse by itself.
    const outcome = yield* Effect.flip(storage.remove({ id, part, proof }));
    expect(outcome.reason).toBe("refused");
    return refusals.map(({ reason }) => reason);
  });
  return {
    fs,
    path,
    root,
    place,
    run,
    repo,
    makeClone,
    save,
    addWorktree,
    addBuilds,
    state,
    storage,
    agentFolder,
    context,
    list,
    entryOf,
    removeAs,
    question,
    setDaysLater: (days: number) => {
      daysLater = days;
    },
    setMeanwhile: (change: () => void) => {
      meanwhile = change;
    },
    shareName: (id: string, name: string) => {
      sharedName = { id, name };
    },
    temporaryOf,
    finish,
    reasonsFor,
  };
});

const fixture = fixtureWith(Layer.succeed(Storage.CanRemove, true));

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "mst-config-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

describe("Storage", () => {
  it.live("lists what the app knows, and marks work that is nowhere else", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const worktree = yield* t.addWorktree("one");
      yield* t.addBuilds(worktree);
      yield* t.fs.writeFileString(`${worktree}/new.txt`, "not committed");
      // A person's own, though its name begins like the links to managed skills.
      yield* t.fs.makeDirectory(`${worktree}/.agents/skills/moorage-own`, { recursive: true });
      yield* t.fs.writeFileString(`${worktree}/.agents/skills/moorage-own/SKILL.md`, "mine");
      yield* t.run(worktree, "commit", "--allow-empty", "-m", "not pushed");
      const beside = yield* t.makeClone("other");
      yield* t.run(beside, "remote", "set-url", "origin", "https://example.test/project.git");
      yield* t.makeClone("stranger");
      yield* t.fs.makeDirectory(`${t.place.worktreesDir}/unknown/folder`, { recursive: true });
      t.state.threads = [shell({ worktreePath: worktree, branch: "b-one" })];

      const entries = yield* t.list();
      const byPath = new Map(entries.map((entry) => [entry.path, entry]));
      expect(byPath.get(worktree)).toMatchObject({
        kind: "worktree",
        project: "Project",
        threadState: "open",
        thread: { title: "A thread" },
        branch: "b-one",
        canRemove: true,
        measured: { uncommitted: 2, unpushed: 1 },
      });
      expect(byPath.get(worktree)!.measured!.builds).toBeGreaterThan(200_000);
      expect(byPath.get(t.repo)).toMatchObject({ isProject: true, canRemove: false });
      expect(byPath.get(beside)).toMatchObject({ kind: "clone", project: "Project" });
      expect(byPath.has(`${t.root}/code/stranger`)).toBe(false);
      expect(byPath.get(`${t.place.worktreesDir}/unknown`)).toMatchObject({
        kind: "folder",
        canRemove: false,
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("people who may only look get no folders, threads or branches", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const worktree = yield* t.addWorktree("one");
      t.state.threads = [shell({ worktreePath: worktree, branch: "b-one" })];
      const handlers = (...scopes: Parameters<typeof makeStorageRpcHandlers>[0]) =>
        makeStorageRpcHandlers(scopes).pipe(Effect.provideContext(t.context));
      const first = (scope: typeof AuthOrchestrationReadScope | typeof AuthSettingsWriteScope) =>
        handlers(scope).pipe(
          Effect.flatMap((all) =>
            all[WS_METHODS.moorageStoragePage]({}).pipe(
              Stream.takeUntil(({ entries }) => entries.length > 0),
              Stream.runCollect,
            ),
          ),
          Effect.map((updates) => JSON.stringify(updates)),
        );
      const owner = yield* first(AuthSettingsWriteScope);
      const viewer = yield* first(AuthOrchestrationReadScope);
      for (const secret of [t.root, "b-one", "A thread"]) {
        expect(owner).toContain(secret);
        expect(viewer).not.toContain(secret);
      }
      expect(viewer).toContain("Project");
      expect(viewer).not.toContain('"canRemove":true');
      for (const method of [
        WS_METHODS.moorageStorageAsk,
        WS_METHODS.moorageStorageRemove,
        WS_METHODS.moorageStorageSetFolder,
      ])
        expect(RPC_REQUIRED_SCOPES[method]).toBe(AuthSettingsWriteScope);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("only temporary files go by themselves, and nothing can be removed on the page", () =>
    Effect.gen(function* () {
      const t = yield* fixtureWith(Layer.empty);
      const worktree = yield* t.addWorktree("one");
      yield* t.addBuilds(worktree);
      yield* t.finish(8, "done");
      t.state.threads = t.state.threads.map((one) => ({ ...one, worktreePath: worktree }));
      const temporary = yield* t.temporaryOf("done");
      yield* t.fs.writeFileString(`${temporary}/file`, "x");
      const { overview } = yield* t.storage
        .page({ showsFolders: true })
        .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
      expect(overview?.temporary.clearsItself).toBe(true);
      const entries = yield* t.list();
      expect(entries.filter((one) => one.canRemove || one.canRemoveBuilds)).toEqual([]);
      const { id, measured } = entries.find(({ path }) => path === worktree)!;
      expect(measured?.builds).toBeGreaterThan(0);
      for (const part of ["all", "builds"] as const) {
        const { refusals, proof } = yield* t.storage.ask({ id, part });
        expect(refusals).toEqual([{ reason: "switched-off" }]);
        const outcome = yield* Effect.flip(t.storage.remove({ id, part, proof }));
        expect(outcome).toMatchObject({ reason: "refused", refusals });
      }
      t.setDaysLater(9);
      t.state.settings = { ...t.state.settings, temporaryFilesAfterDays: null };
      yield* t.storage.clearTemporaryFiles;
      expect(yield* t.fs.exists(`${temporary}/file`)).toBe(true);
      t.state.settings = { ...t.state.settings, temporaryFilesAfterDays: 7 };
      yield* t.storage.clearTemporaryFiles;
      expect(yield* t.fs.exists(temporary)).toBe(false);
      expect(yield* t.fs.exists(`${worktree}/target/debug/big`)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("clears nothing by itself on other systems than Linux", () =>
    Effect.gen(function* () {
      const t = yield* fixtureWith(Layer.succeed(HostProcess.Platform, "darwin"));
      yield* t.finish(8, "done");
      const temporary = yield* t.temporaryOf("done");
      yield* t.fs.writeFileString(`${temporary}/file`, "x");
      const { overview } = yield* t.storage
        .page({ showsFolders: true, isBrief: true })
        .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
      expect(overview?.temporary.clearsItself).toBe(false);
      t.setDaysLater(9);
      yield* t.storage.clearTemporaryFiles;
      expect(yield* t.fs.exists(`${temporary}/file`)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("removes a worktree with its builds, through Git, and keeps its commits", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const worktree = yield* t.addWorktree("with space\nand line");
      yield* t.addBuilds(worktree);
      yield* t.run(worktree, "commit", "--allow-empty", "-m", "not pushed");
      const commit = (yield* t.run(worktree, "rev-parse", "HEAD")).stdout.trim();
      yield* t.fs.writeFileString(`${worktree}/code.txt`, "stashed");
      yield* t.run(worktree, "stash");
      yield* t.fs.makeDirectory(`${t.root}/elsewhere`);
      yield* t.fs.writeFileString(`${t.root}/elsewhere/keep.txt`, "keep");
      yield* t.fs.symlink(`${t.root}/elsewhere`, `${worktree}/link`);

      const { id } = yield* t.entryOf(worktree);
      const { loses, keptCommits } = yield* t.storage.ask({ id, part: "all" });
      expect(loses).toMatchObject({ uncommitted: ["link"], builds: [{ folder: "target" }] });
      expect(keptCommits).toBe(1);
      yield* t.removeAs(worktree);

      expect(yield* t.fs.exists(worktree)).toBe(false);
      expect(yield* t.fs.readDirectory(t.path.dirname(worktree))).toEqual([]);
      expect((yield* t.run(t.repo, "worktree", "list")).stdout.trim().split("\n")).toHaveLength(1);
      expect((yield* t.run(t.repo, "branch", "--contains", commit)).stdout).toContain("b-with");
      expect((yield* t.run(t.repo, "stash", "list")).stdout).toContain("stash@{0}");
      expect(yield* t.fs.readFileString(`${t.root}/elsewhere/keep.txt`)).toBe("keep");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("removes only builds, and never tracked, linked or unmarked folders", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const worktree = yield* t.addWorktree("one");
      yield* t.addBuilds(worktree);
      for (const name of ["kept", "sub"])
        yield* t.fs.makeDirectory(`${worktree}/${name}`, { recursive: true });
      // Marked like builds, but part of the code.
      yield* t.fs.writeFileString(`${worktree}/kept/CACHEDIR.TAG`, CACHE_TAG);
      yield* t.run(worktree, "add", "kept");
      yield* t.run(worktree, "commit", "-m", "kept");
      yield* t.addBuilds(`${t.root}/elsewhere`);
      yield* t.fs.symlink(`${t.root}/elsewhere/target`, `${worktree}/sub/target`);
      // The page is open on a project of the app, too: its code stays.
      yield* t.removeAs(worktree, "builds");
      expect(yield* t.fs.exists(`${worktree}/target`)).toBe(false);
      expect(yield* t.fs.exists(`${worktree}/kept/CACHEDIR.TAG`)).toBe(true);
      expect(yield* t.fs.exists(`${t.root}/elsewhere/target/debug/big`)).toBe(true);
      expect((yield* t.run(worktree, "status", "--porcelain")).stdout).toBe("?? sub/\n");
      expect(yield* t.reasonsFor(worktree, "builds")).toEqual(["not-ignored"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("removes no builds with a repository in them, nor what only was one", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const holding = yield* t.addWorktree("holding");
      const around = yield* t.addWorktree("around");
      const former = yield* t.addWorktree("former");
      yield* t.addBuilds(holding);
      yield* t.entryOf(holding);
      // Made once the size was known. Without a `HEAD` it can still be repaired.
      yield* t.run(`${holding}/target`, "init", "--bare", "debug/saved");
      yield* t.fs.remove(`${holding}/target/debug/saved/HEAD`);
      for (const part of ["builds", "all"] as const) {
        const { id } = yield* t.entryOf(holding);
        const { proof, refusals } = yield* t.storage.ask({ id, part });
        expect(refusals).toEqual([
          { reason: "repository-inside", count: 1, names: ["target/debug/saved"] },
        ]);
        yield* Effect.flip(t.storage.remove({ id, part, proof }));
      }
      expect(yield* t.fs.exists(`${holding}/target/debug/saved/refs`)).toBe(true);

      const vendor = `${around}/target/lib`;
      yield* t.addBuilds(vendor);
      yield* t.run(vendor, "init");
      yield* t.run(vendor, "add", "-f", "target");
      expect(yield* t.reasonsFor(around, "builds")).toEqual(["not-ignored"]);

      yield* t.addBuilds(former);
      yield* t.entryOf(former);
      yield* t.fs.remove(`${former}/target/CACHEDIR.TAG`);
      const { answer, agree } = yield* t.question(former);
      expect(answer.loses).toMatchObject({ ignored: ["target/"], builds: [] });
      yield* t.fs.writeFileString(`${former}/target/thesis.md`, "years");
      expect(yield* Effect.flip(agree)).toMatchObject({ reason: "changed" });
      expect(yield* t.fs.exists(`${former}/target/thesis.md`)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("refuses what is in use or holds the only copy of something", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const detached = yield* t.addWorktree("detached");
      yield* t.run(detached, "checkout", "--detach");
      yield* t.run(detached, "commit", "--allow-empty", "-m", "on no branch");
      const busy = yield* t.addWorktree("busy");
      const terminal = yield* t.addWorktree("terminal");
      const nested = yield* t.addWorktree("nested");
      yield* t.run(nested, "init", `${nested}/target/inner`);
      const locked = yield* t.addWorktree("locked");
      yield* t.run(t.repo, "worktree", "lock", locked);
      const merging = yield* t.addWorktree("merging");
      const admin = (yield* t.run(merging, "rev-parse", "--absolute-git-dir")).stdout.trim();
      yield* t.fs.writeFileString(`${admin}/MERGE_HEAD`, "");
      const submodule = yield* t.addWorktree("submodule");
      yield* t.run(
        submodule,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        `${t.root}/origin-project.git`,
        "part",
      );
      yield* t.run(submodule, "commit", "-m", "part");
      yield* t.run(
        `${submodule}/part`,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "only here",
      );
      yield* t.run(submodule, "add", "part");
      yield* t.run(submodule, "commit", "-m", "newer part");
      t.state.threads = [
        shell({ worktreePath: busy, status: "running" }),
        shell({ id: ThreadId.make("thread-2"), worktreePath: terminal }),
      ];
      t.state.terminals = [
        { status: "running", cwd: `${terminal}/sub`, worktreePath: terminal } as TerminalSummary,
      ];
      const open = yield* t.addWorktree("open");
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* spawner.spawn(ChildProcess.make("sleep", ["60"], { cwd: open }));
      expect(yield* t.reasonsFor(open)).toEqual(["program"]);
      expect(yield* t.reasonsFor(detached)).toEqual(["commits"]);
      expect(yield* t.reasonsFor(busy)).toEqual(["agent"]);
      expect(yield* t.reasonsFor(terminal)).toEqual(["terminal"]);
      expect(yield* t.reasonsFor(locked)).toEqual(["locked"]);
      expect(yield* t.reasonsFor(merging)).toEqual(["half-done"]);
      expect((yield* t.entryOf(detached)).measured?.unfinished).toBe("no-branch");
      expect((yield* t.entryOf(merging)).measured?.unfinished).toBe("half-done");
      expect(yield* t.reasonsFor(submodule)).toEqual(["submodule"]);
      expect(yield* t.reasonsFor(nested)).toEqual(["repository-inside"]);
      for (const folder of [detached, busy, terminal, nested, locked, merging, submodule])
        expect(yield* t.fs.exists(`${folder}/code.txt`)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("removes a clone only when all of it is somewhere else", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const clone = yield* t.makeClone("old");
      t.state.projects.push({
        projectId: ProjectId.make("project-2"),
        title: "Old",
        workspaceRoot: clone,
        deletedAt: null,
      });
      expect(yield* t.reasonsFor(clone)).toEqual(["project"]);
      t.state.projects[1]!.deletedAt = "2026-01-01T00:00:00.000Z";

      const away = `${t.root}/unmounted/worktree`;
      yield* t.run(clone, "worktree", "add", away);
      yield* t.fs.rename(`${t.root}/unmounted`, `${t.root}/away`);
      expect(yield* t.reasonsFor(clone)).toEqual(["worktrees"]);
      yield* t.fs.rename(`${t.root}/away`, `${t.root}/unmounted`);
      yield* t.run(clone, "worktree", "remove", away);

      yield* t.fs.writeFileString(`${clone}/code.txt`, "stashed");
      yield* t.run(clone, "stash");
      expect(yield* t.reasonsFor(clone)).toEqual(["stash"]);
      yield* t.run(clone, "stash", "drop");

      // What a worktree of it was at, on no branch, when T3 Code removed it.
      const made = yield* t.run(clone, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "saved");
      const saved = "refs/t3/removed-worktrees/one/detached";
      yield* t.run(clone, "update-ref", saved, made.stdout.trim());
      expect(yield* t.reasonsFor(clone)).toEqual(["commits"]);
      yield* t.run(clone, "update-ref", "-d", saved);

      yield* t.run(clone, "commit", "--allow-empty", "-m", "only here");
      expect(yield* t.reasonsFor(clone)).toEqual(["commits"]);
      yield* t.save(clone, "old", "saved");
      yield* t.removeAs(clone);
      expect(yield* t.fs.exists(clone)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("removes nothing when it changed since the question", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const worktree = yield* t.addWorktree("one");
      const { id } = yield* t.entryOf(worktree);
      const { proof } = yield* t.storage.ask({ id, part: "all" });
      yield* t.fs.writeFileString(`${worktree}/late.txt`, "late");
      const late = yield* Effect.flip(t.storage.remove({ id, part: "all", proof }));
      expect(late.reason).toBe("changed");

      // A thread starts first: it runs by the time the folder could go.
      const agreed = yield* t.storage.ask({ id, part: "all" });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const start = yield* withTurnStartLease(
        worktree,
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(
            Effect.sync(() => {
              t.state.threads = [shell({ worktreePath: worktree, status: "running" })];
            }),
          ),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const removal = yield* t.storage
        .remove({ id, part: "all", proof: agreed.proof })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(start);
      expect(yield* Fiber.join(removal)).toMatchObject({
        reason: "refused",
        refusals: [{ reason: "agent" }],
      });
      expect(yield* t.fs.exists(`${worktree}/late.txt`)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("clears temporary files of threads that are finished for long enough", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const at = (name: string) => ThreadId.make(name);
      const longAgo = DateTime.toEpochMillis(yield* DateTime.now);
      const since = (days: number) => ({
        settledAt: DateTime.makeUnsafe(longAgo - days * DAY_MS),
      });
      t.state.threads = [
        shell({ id: at("open") }),
        shell({ id: at("done"), ...since(8) }),
        shell({ id: at("recent"), ...since(2) }),
      ];
      const folders = new Map<string, string>();
      for (const name of ["open", "done", "recent", "nobody"]) {
        const values = yield* t.agentFolder.environmentFor(threadIn(at(name), t.repo));
        const folder = Redacted.value(Object.values(values)[0]!);
        expect(folder.length).toBeLessThanOrEqual(62);
        yield* t.fs.writeFileString(`${folder}/left.bin`, name);
        folders.set(name, folder);
      }
      const isThere = (name: string) => t.fs.exists(`${folders.get(name)!}/left.bin`);
      const elsewhere = `${t.root}/elsewhere`;
      yield* t.fs.makeDirectory(elsewhere);
      yield* t.fs.writeFileString(`${elsewhere}/keep.txt`, "keep");
      yield* t.fs.symlink(elsewhere, `${folders.get("done")!}/folder`);
      yield* t.fs.symlink(`${elsewhere}/keep.txt`, `${folders.get("done")!}/file`);
      t.setDaysLater(9);
      t.state.live = ["done"];
      yield* t.storage.clearTemporaryFiles;
      expect(yield* isThere("done")).toBe(true);
      t.state.live = [];
      yield* t.storage.clearTemporaryFiles;
      expect(yield* isThere("done")).toBe(false);
      expect(yield* t.fs.readFileString(`${elsewhere}/keep.txt`)).toBe("keep");
      for (const name of ["open", "recent", "nobody"]) expect(yield* isThere(name)).toBe(true);
      const kinds = (yield* t.list()).map(({ kind, path }) => [path, kind] as const);
      expect(new Map(kinds).get(folders.get("nobody")!)).toBe("folder");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("keeps the files of a helper while a thread above it can want them", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const ago = (days: number) => DateTime.makeUnsafe(now - days * DAY_MS);
      const done = { settledAt: ago(8) };
      const below = (parent: string | null, of: "subagent" | "sideChat" = "subagent") => ({
        lineage: {
          rootThreadId: ThreadId.make("root"),
          parentThreadId: parent === null ? null : ThreadId.make(parent),
          ...(of === "subagent"
            ? { relationshipToParent: "subagent" as const }
            : { relationshipToParent: "fork" as const, sideChat: true }),
        },
      });
      const removed = (id: string, parentThreadId: string) => ({
        id,
        deletedAt: DateTime.formatIso(ago(8)),
        parentThreadId,
        relationship: "subagent" as const,
      });
      const threads: Record<string, Partial<OrchestrationV2ThreadShell>> = {
        open: {},
        finished: done,
        recent: { settledAt: ago(2) },
        archived: { archivedAt: ago(8) },
        busy: { ...done, status: "running" },
        scheduled: done,
        aiming: { ...done, goal: { objective: "Ship it", status: "paused" } },
        // A helper is settled by itself once its result is there.
        "below-open": { ...done, ...below("open") },
        "archived-below-open": { archivedAt: ago(8), ...below("open") },
        "chat-below-open": { ...done, ...below("open", "sideChat") },
        "below-busy": { ...done, ...below("busy") },
        "below-recent": { ...done, ...below("recent") },
        "below-unknown": { ...done, ...below("nobody") },
        "below-scheduled": { ...done, ...below("scheduled") },
        "below-below-open": { ...done, ...below("below-open") },
        "from-elsewhere": {
          ...done,
          delegatedFrom: {
            environmentId: EnvironmentId.make("elsewhere"),
            threadId: ThreadId.make("theirs"),
            title: "Theirs",
          },
        },
        "open-chat": below("finished", "sideChat"),
        "below-finished": { ...done, ...below("finished") },
        "unsettled-below-finished": below("finished"),
        "below-archived": below("archived"),
        "below-deleted": { ...done, ...below("deleted") },
        reached: { ...done, goal: { objective: "Ship it", status: "complete" } },
      };
      t.state.threads = Object.entries(threads).map(([id, one]) =>
        shell({ id: ThreadId.make(id), ...one }),
      );
      t.state.deleted = [removed("deleted", "finished"), removed("deleted-below-open", "open")];
      t.state.scheduled = ["scheduled"];
      const names = [...Object.keys(threads), "deleted", "deleted-below-open"];
      const folders = new Map<string, string>();
      for (const name of names) folders.set(name, yield* t.temporaryOf(name));
      t.setDaysLater(9);
      yield* t.storage.clearTemporaryFiles;
      const gone = yield* Effect.filter(names, (name) =>
        Effect.map(t.fs.exists(folders.get(name)!), (isThere) => !isThere),
      );
      expect(gone).toEqual([
        "finished",
        "archived",
        "below-finished",
        "unsettled-below-finished",
        "below-archived",
        "below-deleted",
        "reached",
        "deleted",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("clears nothing when something changed while it was looked through", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      t.setDaysLater(9);
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const { settings } = t.state;
      /** Changes the one thread there is, and settles its files in the end. */
      const change = (patch: Partial<OrchestrationV2ThreadShell>) => () => {
        t.state.threads = t.state.threads.map((one) => ({ ...one, ...patch }));
      };
      const changes: Record<string, () => void> = {
        "other days": () => {
          t.state.settings = { ...settings, temporaryFilesAfterDays: 30 };
        },
        "switched off": () => {
          t.state.settings = { ...settings, temporaryFilesAfterDays: null };
        },
        "opened again": change({ settledAt: null }),
        "came back from the archive": change({ archivedAt: null }),
        gone: () => {
          t.state.threads = [];
        },
        "a task was set": () => {
          t.state.scheduled = ["a task was set"];
        },
        "its agent runs": () => {
          t.state.live = ["its agent runs"];
        },
        "same name": () => {
          t.state.threads.push(shell({ id: ThreadId.make("double") }));
        },
        nothing: () => {},
      };
      const gone: string[] = [];
      for (const [name, happens] of Object.entries(changes)) {
        t.state.settings = settings;
        t.state.threads = [
          shell({
            id: ThreadId.make(name),
            settledAt: DateTime.makeUnsafe(now - 8 * DAY_MS),
            archivedAt:
              name === "came back from the archive" ? DateTime.makeUnsafe(now - 8 * DAY_MS) : null,
          }),
        ];
        const folder = yield* t.temporaryOf(name);
        t.shareName("double", t.path.basename(folder));
        t.setMeanwhile(happens);
        yield* t.storage.clearTemporaryFiles;
        if (!(yield* t.fs.exists(folder))) gone.push(name);
      }
      expect(gone).toEqual(["nothing"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("gives a folder its name back when its thread goes on at the last moment", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      t.setDaysLater(9);
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      t.state.threads = [
        shell({ id: ThreadId.make("late"), settledAt: DateTime.makeUnsafe(now - 8 * DAY_MS) }),
      ];
      const folder = yield* t.temporaryOf("late");
      const names = yield* t.fs.readDirectory(folder);
      let wasAside = false;
      // Its agent starts once the folder has its other name, just before it would be deleted.
      Object.defineProperty(t.state, "live", {
        get: () => {
          if (NodeFS.existsSync(folder)) return [];
          wasAside = true;
          return ["late"];
        },
      });
      yield* t.storage.clearTemporaryFiles;
      expect(wasAside).toBe(true);
      expect(yield* t.fs.readDirectory(folder)).toEqual(names);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("never takes a repository along with temporary files", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      yield* t.finish(8, "worktree", "deep");
      const withWorktree = yield* t.temporaryOf("worktree");
      yield* t.run(t.repo, "worktree", "add", "--detach", `${withWorktree}/wt`);
      yield* t.run(`${withWorktree}/wt`, "commit", "--allow-empty", "-m", "on no branch");
      const deep = yield* t.temporaryOf("deep");
      yield* t.fs.makeDirectory(`${deep}/a/b/c`, { recursive: true });
      yield* t.run(deep, "clone", "--bare", `${t.root}/origin-project.git`, "a/b/c/mirror");
      t.setDaysLater(9);
      yield* t.storage.clearTemporaryFiles;
      expect(yield* t.fs.exists(`${withWorktree}/wt/code.txt`)).toBe(true);
      expect(yield* t.fs.exists(`${deep}/a/b/c/mirror/HEAD`)).toBe(true);
      expect((yield* t.question(withWorktree)).answer.refusals).toEqual([
        { reason: "repository-inside", count: 1, names: ["wt"] },
      ]);
      expect((yield* t.question(deep)).answer.refusals).toEqual([
        { reason: "repository-inside", count: 1, names: ["a/b/c/mirror"] },
      ]);
      expect(yield* t.reasonsFor(`${withWorktree}/wt`)).toEqual(["commits"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("clears nothing by itself that it can't be sure of", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const names = ["fresh", "unmarked", "another", "linked", "running", "inside", "protected"];
      yield* t.finish(8, ...names);
      const folders = new Map<string, string>();
      for (const name of names) folders.set(name, yield* t.temporaryOf(name));
      const unmarked = folders.get("unmarked")!;
      yield* t.fs.remove(unmarked, { recursive: true });
      yield* t.fs.makeDirectory(unmarked);
      const another = folders.get("another")!;
      for (const name of yield* t.fs.readDirectory(another))
        yield* t.fs.writeFileString(`${another}/${name}`, "another server");
      const linked = folders.get("linked")!;
      yield* t.fs.rename(linked, `${t.root}/moved`);
      yield* t.fs.symlink(`${t.root}/moved`, linked);
      const locked = `${folders.get("protected")!}/module`;
      yield* t.fs.makeDirectory(locked);
      yield* t.fs.writeFileString(`${locked}/file`, "x");
      yield* t.fs.chmod(locked, 0o555);
      yield* Effect.addFinalizer(() => Effect.ignore(t.fs.chmod(locked, 0o755)));
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* spawner.spawn(
        ChildProcess.make("sleep", ["60"], { env: { TMPDIR: folders.get("running")! } }),
      );
      yield* spawner.spawn(ChildProcess.make("sleep", ["60"], { cwd: folders.get("inside")! }));
      for (const folder of folders.values()) yield* t.fs.writeFileString(`${folder}/result`, "x");
      const left = Effect.filter(names, (name) => t.fs.exists(`${folders.get(name)!}/result`));
      yield* t.storage.clearTemporaryFiles;
      expect(yield* left).toEqual(names);
      t.setDaysLater(-1);
      yield* t.storage.clearTemporaryFiles;
      expect(yield* left).toEqual(names);
      t.setDaysLater(9);
      yield* t.storage.clearTemporaryFiles;
      expect(yield* left).toEqual(names.filter((name) => name !== "fresh"));
      expect(yield* t.fs.exists(`${locked}/file`)).toBe(true);

      yield* t.finish(8, "foreign");
      const foreign = yield* t.temporaryOf("foreign");
      const userId = (yield* HostProcess.UserId)!;
      // For somebody else, our files are what a container leaves here for us.
      yield* t.storage.clearTemporaryFiles.pipe(
        Effect.provideService(HostProcess.UserId, userId + 1),
      );
      expect(yield* t.fs.exists(foreign)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("leaves no folder with another name when a removal is cut off", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const { stateDir } = t.place;
      const begin = Effect.fnUntraced(function* (name: string) {
        const folder = yield* t.addWorktree(name);
        const admin = (yield* t.run(folder, "rev-parse", "--absolute-git-dir")).stdout.trim();
        const removal = beginRemoval(stateDir, folder, admin);
        expect(holdWorktree(removal)).toBe(true);
        renameKept(folder, removal.aside);
        endRemoval(removal);
        return { folder, admin, removal };
      });
      const listed = Effect.map(t.run(t.repo, "worktree", "list", "--porcelain"), (list) =>
        list.stdout.split("\n\n"),
      );

      // One that leaves no room for an ending gets a shorter one for that time.
      const undecided = yield* begin("n".repeat(240));
      const taken = yield* begin("taken");
      const decided = yield* begin("decided");
      const fullDisk = yield* begin("full-disk");
      const rest = `${fullDisk.removal.deleting}.removing-6f1d2c3b-0a4e-4c55-9d21-7be0c1a2d3e4`;
      renameKept(fullDisk.removal.aside, rest);
      yield* t.fs.makeDirectory(taken.folder);
      yield* t.fs.writeFileString(`${taken.folder}/somebody`, "else");
      renameKept(decided.removal.aside, decided.removal.deleting);
      yield* t.run(t.repo, "worktree", "prune", "--expire", "now");

      expect(giveNameBack(stateDir, undecided.folder)).toBeNull();
      expect(yield* t.fs.exists(`${undecided.folder}/code.txt`)).toBe(true);
      expect(giveNameBack(stateDir, taken.folder)).toMatchObject({ aside: taken.removal.aside });
      expect(yield* t.fs.readFileString(`${taken.folder}/somebody`)).toBe("else");
      expect(readAsides(stateDir)).toContainEqual({
        folder: taken.folder,
        now: taken.removal.aside,
        isPartlyDeleted: false,
      });
      expect(readAsides(stateDir)).toContainEqual({
        folder: fullDisk.folder,
        now: rest,
        isPartlyDeleted: true,
      });
      expect(giveNameBack(stateDir, decided.folder)).toBeNull();
      expect(yield* t.fs.exists(decided.admin)).toBe(false);

      yield* t.fs.remove(taken.folder, { recursive: true });
      yield* Layer.build(layerSettled).pipe(
        Effect.provideService(ServerConfig.ServerConfig, {
          ...(yield* ServerConfig.ServerConfig),
          stateDir,
        }),
      );
      expect(yield* t.fs.exists(`${taken.folder}/code.txt`)).toBe(true);
      const trees = yield* listed;
      for (const { folder } of [undecided, taken]) {
        const own = trees.find((tree) => tree.startsWith(`worktree ${folder}\n`));
        expect(own).toContain("branch ");
        expect(own).not.toMatch(/locked|prunable/);
      }
      expect(trees.some((tree) => tree.includes(decided.folder))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("forgets what Git knows only of a worktree it deleted itself", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const { stateDir } = t.place;
      const begin = Effect.fnUntraced(function* (name: string) {
        const folder = yield* t.addWorktree(name);
        const admin = (yield* t.run(folder, "rev-parse", "--absolute-git-dir")).stdout.trim();
        const removal = beginRemoval(stateDir, folder, admin);
        holdWorktree(removal);
        endRemoval(removal);
        return { folder, admin, removal };
      });
      const isLocked = ({ admin }: { readonly admin: string }) => t.fs.exists(`${admin}/locked`);

      const saved = yield* begin("saved");
      renameKept(saved.folder, saved.removal.aside);
      yield* t.fs.rename(saved.removal.aside, `${saved.folder}-by-hand`);
      const twoLines = yield* begin("two-lines");
      const gitFile = `${twoLines.folder}/.git`;
      yield* t.fs.writeFileString(gitFile, `${yield* t.fs.readFileString(gitFile)}\n`);
      for (const one of [saved, twoLines]) {
        giveNameBack(stateDir, one.folder);
        expect(yield* t.fs.exists(`${one.admin}/HEAD`)).toBe(true);
        expect(yield* isLocked(one)).toBe(false);
      }
      yield* t.run(`${saved.folder}-by-hand`, "status");

      // Its repository isn't there, so the lock can't be taken off yet.
      const away = yield* begin("away");
      renameKept(away.folder, away.removal.aside);
      yield* t.fs.rename(t.repo, `${t.repo}-away`);
      giveNameBack(stateDir, away.folder);
      expect(yield* t.fs.exists(`${away.folder}/code.txt`)).toBe(true);
      yield* t.fs.rename(`${t.repo}-away`, t.repo);
      giveNameBack(stateDir, away.folder);
      expect(yield* isLocked(away)).toBe(false);
      yield* t.run(away.folder, "status");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("starts with notes it can't trust, and touches nothing they name", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const { stateDir } = t.place;
      const precious = `${t.root}/mine/precious`;
      yield* t.fs.makeDirectory(precious, { recursive: true });
      const worktree = yield* t.addWorktree("edited");
      const removal = beginRemoval(stateDir, worktree, null);
      endRemoval(removal);
      const notes = `${stateDir}/moorage-removals`;
      const texts = ["", "null", "{}", "[]", "7", '{"id":"000006","folder":"/x/y"}'];
      for (const [index, text] of texts.entries())
        yield* t.fs.writeFileString(`${notes}/00000${index + 1}.json`, text);
      const other = { ...removal, id: "00000a", folder: `${t.root}/mine/../mine/x` };
      yield* t.fs.writeFileString(`${notes}/00000a.json`, JSON.stringify(other));
      const edited = { ...removal, aside: precious, deleting: precious };
      yield* t.fs.writeFileString(`${notes}/${removal.id}.json`, JSON.stringify(edited));

      yield* Layer.build(layerSettled).pipe(
        Effect.provideService(ServerConfig.ServerConfig, {
          ...(yield* ServerConfig.ServerConfig),
          stateDir,
        }),
      );
      expect(yield* t.fs.exists(precious)).toBe(true);
      expect(yield* t.fs.exists(`${worktree}/code.txt`)).toBe(true);
      expect(yield* t.fs.readDirectory(notes)).toHaveLength(texts.length + 1);
      expect(readDamagedNotes(stateDir)).toHaveLength(texts.length + 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("notices what was only written into Git since the question", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const clone = yield* t.makeClone("old");
      yield* t.run(clone, "remote", "set-url", "origin", "https://example.test/project.git");
      yield* t.fs.writeFileString(`${clone}/code.txt`, "stashed");
      const worktree = yield* t.addWorktree("one");
      yield* t.run(worktree, "checkout", "--detach");
      for (const [folder, ...command] of [
        [clone, "commit", "--allow-empty", "-m", "since"],
        [clone, "tag", "-a", "since", "-m", "since"],
        [clone, "stash"],
        [clone, "worktree", "add", "-b", "since", `${t.root}/since`],
        [worktree, "commit", "--allow-empty", "-m", "on no branch"],
      ] as const) {
        const admin = (yield* t.run(folder, "rev-parse", "--absolute-git-dir")).stdout.trim();
        const look = Effect.map(inspect(folder, [""], admin), ({ digest }) => digest);
        const agreed = yield* look;
        yield* t.run(folder, "status");
        expect(yield* look).toBe(agreed);
        yield* t.run(folder, ...command);
        expect(yield* look, command.join(" ")).not.toBe(agreed);
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("names commits that only a folder remembers, unless their change is elsewhere", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const worktree = yield* t.addWorktree("one");
      const clone = yield* t.makeClone("old");
      yield* t.run(clone, "remote", "set-url", "origin", "https://example.test/project.git");
      yield* t.fs.writeFileString(`${clone}/code.txt`, "first try");
      yield* t.run(clone, "commit", "-am", "first try");
      yield* t.fs.writeFileString(`${clone}/code.txt`, "second try");
      yield* t.run(clone, "commit", "-a", "--amend", "-m", "second try");
      yield* t.run(clone, "commit", "--amend", "-m", "better words");
      yield* t.save(clone, "old", "main");
      const amended = (yield* t.question(clone)).answer;
      expect(amended.refusals).toEqual([]);
      expect(amended.loses).toMatchObject({ commits: ["first try"], commitsCount: 1 });

      yield* t.run(worktree, "checkout", "--detach");
      yield* t.run(worktree, "commit", "--allow-empty", "-m", "an idea");
      yield* t.run(worktree, "checkout", "b-one");
      const { answer } = yield* t.question(worktree);
      expect(answer.refusals).toEqual([]);
      expect(answer.loses).toMatchObject({ commits: ["an idea"], commitsCount: 1 });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("names what a clone holds besides its code, and trusts no other folder here", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const old = yield* t.makeClone("old");
      yield* t.run(old, "remote", "set-url", "origin", "https://example.test/project.git");
      yield* t.run(old, "tag", "-a", "v1", "-m", "written by hand");
      yield* t.fs.makeDirectory(`${old}/.git/hooks`, { recursive: true });
      yield* t.fs.writeFileString(`${old}/.git/hooks/pre-commit`, "#!/bin/sh\n");
      yield* t.fs.writeFileString(`${old}/.git/hooks/pre-push.sample`, "#!/bin/sh\n");
      yield* t.fs.writeFileString(`${old}/.git/info/exclude`, "# comment\nprivate/\n");
      const { loses, refusals } = (yield* t.question(old)).answer;
      expect(refusals).toEqual([]);
      expect(loses).toMatchObject({
        tags: ["v1"],
        gitFiles: [".git/hooks/pre-commit", ".git/info/exclude"],
      });

      // Two folders that vouch for each other are still only this computer.
      yield* t.run(old, "commit", "--allow-empty", "-m", "only on this disk");
      yield* t.run(old, "remote", "add", "beside", t.repo);
      yield* t.run(old, "update-ref", "refs/remotes/beside/main", "HEAD");
      expect(yield* t.reasonsFor(old)).toEqual(["commits"]);
      yield* t.save(old, "old", "main");
      expect((yield* t.question(old)).answer.refusals).toEqual([]);

      yield* t.run(t.root, "clone", "--shared", old, `${t.root}/code/borrower`);
      expect(yield* t.reasonsFor(old)).toEqual(["worktrees"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("removes nothing when a file changed that the question already named", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      yield* t.finish(1, "done");
      const temporary = yield* t.temporaryOf("done");
      yield* t.fs.writeFileString(`${temporary}/old`, "old");
      const worktree = yield* t.addWorktree("one");
      yield* t.fs.makeDirectory(`${worktree}/notes`);
      yield* t.fs.writeFileString(`${worktree}/notes/old.txt`, "old");
      yield* t.fs.writeFileString(`${worktree}/code.txt`, "one line");
      yield* t.fs.writeFileString(`${worktree}/.env`, "KEY=1");
      for (const [folder, file] of [
        [worktree, "notes/new.txt"],
        [worktree, "code.txt"],
        [worktree, ".env"],
        [temporary, "new"],
      ] as const) {
        const { agree } = yield* t.question(folder);
        yield* t.fs.writeFileString(`${folder}/${file}`, "a day of work");
        expect(yield* Effect.flip(agree)).toMatchObject({ reason: "changed" });
        expect(yield* t.fs.readFileString(`${folder}/${file}`)).toBe("a day of work");
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("the one folder", () => {
  it.live("follows the owner's choice, and says when it can't", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const temporaryOf = Effect.map(t.agentFolder.place, ({ problem, temporaryFolder }) => [
        problem,
        temporaryFolder,
      ]);
      expect(yield* temporaryOf).toEqual([null, `${t.place.baseDir}/tmp`]);
      const refusalOf = (folder: string) =>
        Effect.map(Effect.flip(t.storage.setFolder({ folder })), ({ reason }) => reason);
      expect(yield* refusalOf("relative")).toBe("not-absolute");
      expect(yield* refusalOf("/")).toBe("whole-disk");
      expect(yield* refusalOf(`${t.repo}/inside`)).toBe("in-repository");
      yield* t.storage.setFolder({ folder: `${t.root}/one` });
      expect(yield* temporaryOf).toEqual([null, `${t.root}/one/tmp`]);
      // One that is there already, and nobody of us made, is left as it is.
      yield* t.fs.makeDirectory(`${t.root}/two/tmp`, { recursive: true });
      yield* t.fs.chmod(`${t.root}/two/tmp`, 0o775);
      yield* t.storage.setFolder({ folder: `${t.root}/two` });
      expect(yield* temporaryOf).toEqual([null, `${t.root}/two/moorage-tmp`]);
      yield* t.temporaryOf("thread-1");
      expect((yield* t.fs.stat(`${t.root}/two/tmp`)).mode & 0o777).toBe(0o775);
      const problems = yield* Queue.unbounded<string | null>();
      yield* t.storage.page({ showsFolders: false, isBrief: true }).pipe(
        Stream.runForEach(({ overview }) =>
          Queue.offer(problems, overview?.temporary.problem ?? null),
        ),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(problems)).toBe(null);
      const long = `${t.root}/${"long".repeat(12)}`;
      yield* t.storage.setFolder({ folder: long });
      // Who only sees the mark hears of it at once.
      expect(yield* Queue.take(problems)).toBe("too-long");
      expect(yield* temporaryOf).toEqual(["too-long", null]);
      const values = yield* t.agentFolder.environmentFor(
        threadIn(ThreadId.make("thread-1"), t.repo),
      );
      expect(Object.keys(values)).not.toContain("TMPDIR");
      // Its disk is not there: nothing is made in its place.
      yield* t.fs.rename(long, `${t.root}/away`);
      expect((yield* temporaryOf)[0]).toBe("not-there");
      yield* t.agentFolder.environmentFor(threadIn(ThreadId.make("thread-1"), t.repo));
      expect(yield* t.fs.exists(long)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("T3 Code's setting for worktrees follows it, until somebody sets another place", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const [one, two] = [`${t.root}/one`, `${t.root}/two`];
      const managed = () =>
        managedWorktreesDirectories(t.state.settings, t.place.worktreesDir, t.path, t.root);
      yield* t.storage.setFolder({ folder: `${one}/` });
      expect(t.state.settings.worktreesDirectory).toBe(`${one}/worktrees`);
      yield* t.storage.setFolder({ folder: two });
      expect(t.state.settings.worktreesDirectory).toBe(`${two}/worktrees`);
      yield* t.storage.setFolder({ folder: "" });
      expect(t.state.settings.worktreesDirectory).toBe("");
      // Worktrees that were made before are still the app's own.
      expect(managed()).toEqual([t.place.worktreesDir, `${one}/worktrees`, `${two}/worktrees`]);
      t.state.settings = { ...t.state.settings, worktreesDirectory: "/mine" };
      for (const folder of [one, ""]) {
        yield* t.storage.setFolder({ folder });
        expect(t.state.settings.worktreesDirectory).toBe("/mine");
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("an earlier choice is written into T3 Code's setting for worktrees once", () =>
    Effect.gen(function* () {
      const start = Effect.fnUntraced(function* (before: Partial<ServerSettingsData>) {
        const context = yield* Layer.build(
          AgentFolder.layer.pipe(Layer.provideMerge(ServerSettings.layerTest(before))),
        );
        yield* TestClock.adjust("1 second");
        return Context.get(context, ServerSettings.ServerSettingsService);
      });
      const updated = yield* start({
        agentFolder: "/disk",
        previousWorktreesDirectories: ["/old/worktrees"],
      });
      expect(yield* updated.getSettings).toMatchObject({
        worktreesDirectory: "/disk/worktrees",
        previousWorktreesDirectories: ["/old/worktrees"],
      });
      // Who empties it afterwards wants T3 Code's own place.
      const emptied = yield* updated.updateSettings({ worktreesDirectory: "" });
      const { agentFolder, previousWorktreesDirectories } = emptied;
      const restarted = yield* start({ agentFolder, previousWorktreesDirectories });
      expect((yield* restarted.getSettings).worktreesDirectory).toBe("");
      const home = yield* HostProcess.HomeDirectory;
      const written = yield* start({
        agentFolder: `${home}/disk`,
        previousWorktreesDirectories: ["~/disk/worktrees"],
      });
      expect((yield* written.getSettings).worktreesDirectory).toBe("");
      const own = yield* start({ agentFolder: "/disk", worktreesDirectory: "/mine" });
      expect((yield* own.getSettings).worktreesDirectory).toBe("/mine");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("keeps Rust builds with their code unless the project chose otherwise", () =>
    Effect.gen(function* () {
      const t = yield* fixture;
      const server = { CARGO_TARGET_DIR: "/shared", TMPDIR: "/tmp" };
      yield* t.fs.writeFileString(`${t.repo}/Cargo.toml`, "[package]");
      const inLoginShells = Effect.map(
        t.agentFolder.environmentFor({
          ...threadIn(ThreadId.make("thread-1"), t.repo),
          startsLoginShells: true,
        }),
        ({ CARGO_TARGET_DIR }) => CARGO_TARGET_DIR && Redacted.value(CARGO_TARGET_DIR),
      );
      expect(yield* inLoginShells).toBe(`${t.repo}/target`);
      yield* t.fs.makeDirectory(`${t.root}/code/.cargo`);
      yield* t.fs.writeFileString(
        `${t.root}/code/.cargo/config.toml`,
        '[build]\ntarget-dir = "own"\n',
      );
      expect(yield* inLoginShells).toBeUndefined();
      // Another choice counts from the next start, and ends nothing that runs.
      const environment = yield* t.agentFolder.environmentFor(
        threadIn(ThreadId.make("thread-1"), t.repo),
      );
      expect(Object.keys(environment)).not.toEqual([]);
      for (const keyOf of [
        ProviderAdapter.runtimePolicyEnvironmentKey,
        ProviderAdapter.runtimePolicyEnvironmentAccountKey,
      ])
        expect(keyOf({ environment })).toBe(keyOf({ environment: {} }));
      const changed = (env: NodeJS.ProcessEnv) =>
        Object.fromEntries(agentFolderVariables(server, { ...server, ...env }));
      expect(changed({})).toEqual({
        CARGO_TARGET_DIR: undefined,
        TMPDIR: `${t.place.baseDir}/tmp/shared`,
      });
      expect(changed({ TMPDIR: "/own", MOORAGE_RUST_BUILDS: "computer" })).toEqual({});
      expect(changed({ TMPDIR: "/own", CARGO_TARGET_DIR: "/chosen" })).toEqual({});
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
