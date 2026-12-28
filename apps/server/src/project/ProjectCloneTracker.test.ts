import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import {
  type SourceControlCloneProtocol,
  SourceControlProviderKind,
  SourceControlRepositoryError,
} from "@t3tools/contracts/sourceControl";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as UnfinishedClones from "../moorage/products/UnfinishedClones.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import { ProjectConflictError } from "./ProjectService.ts";

const projectId = ProjectId.make("project-1");
const startInput = {
  projectId,
  title: "t3code",
  createdAt: "2026-01-01T00:00:00.000Z",
  remoteUrl: "git@github.com:octocat/t3code.git",
  destinationPath: "/workspace/t3code",
};

function makeRepositoryService(
  overrides: Partial<SourceControlRepositoryService.SourceControlRepositoryService["Service"]> = {},
) {
  return Layer.succeed(
    SourceControlRepositoryService.SourceControlRepositoryService,
    SourceControlRepositoryService.SourceControlRepositoryService.of({
      lookupRepository: () => Effect.die("unused in ProjectCloneTracker tests"),
      prepareClone: (input) =>
        Effect.succeed({
          destinationPath: input.destinationPath,
          remoteUrl: input.remoteUrl ?? "",
          cloneUrl: input.remoteUrl ?? "",
          repository: null,
        }),
      cloneRepository: (input) =>
        Effect.succeed({
          cwd: input.destinationPath,
          remoteUrl: input.remoteUrl ?? "",
          repository: null,
        }),
      discardClone: () => Effect.void,
      publishRepository: () => Effect.die("unused in ProjectCloneTracker tests"),
      publishHost: () => Effect.die("unused in ProjectCloneTracker tests"),
      ...overrides,
    }),
  );
}

function makeHarness(options?: {
  readonly prepare?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["prepareClone"];
  readonly clone?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["cloneRepository"];
}) {
  const created: Array<{ projectId: ProjectId; workspaceRoot: string }> = [];
  const cloned: Array<ProjectId> = [];
  const discarded: Array<string> = [];
  const hooks: ProjectCloneTracker.ProjectCloneHooks = {
    createProject: (input) =>
      Effect.sync(() => {
        created.push({ projectId: input.projectId, workspaceRoot: input.workspaceRoot });
      }),
    onCloned: (input) => Effect.sync(() => void cloned.push(input.projectId)),
    runSetup: () => Effect.succeed(null),
  };
  const layer = ProjectCloneTracker.layer.pipe(
    Layer.provide(
      makeRepositoryService({
        ...(options?.prepare === undefined ? {} : { prepareClone: options.prepare }),
        ...(options?.clone === undefined ? {} : { cloneRepository: options.clone }),
        discardClone: (destination) => Effect.sync(() => void discarded.push(destination)),
      }),
    ),
  );
  return { layer, hooks, created, cloned, discarded };
}

const awaitPhase = (
  tracker: ProjectCloneTracker.ProjectCloneTracker["Service"],
  id: ProjectId,
  phase: ProjectCloneSnapshot["phase"],
) =>
  tracker.stream.pipe(
    Stream.map((clones) => clones.find((clone) => clone.projectId === id)),
    Stream.filter((clone): clone is ProjectCloneSnapshot => clone?.phase === phase),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const hangingClone = () => {
  const started = Deferred.makeUnsafe<void>();
  return {
    started,
    clone: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
  };
};

/** The tracker as the server has it, which keeps its unfinished clones below `root`. */
const keepingClones = (harness: ReturnType<typeof makeHarness>, root: string) =>
  harness.layer.pipe(
    Layer.provide(UnfinishedClones.layer),
    Layer.provide(GitVcsDriver.layer),
    Layer.provide(ServerConfig.layerTest(root, root)),
  );

describe("ProjectCloneTracker", () => {
  it.effect("a clone the server did not finish can be tried again after a restart", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "unfinished-clones-" });
      const code = `${root}/code`;
      const destinationPath = `${code}/app`;
      yield* fileSystem.makeDirectory(destinationPath, { recursive: true });
      const waiting = hangingClone();
      const first = makeHarness({
        clone: waiting.clone,
        prepare: (input) =>
          Effect.succeed({
            destinationPath: input.destinationPath,
            remoteUrl: "https://example.test/o/app.git",
            cloneUrl: input.remoteUrl ?? "",
            repository: null,
          }),
      });
      const second = makeHarness({
        clone: (input) =>
          fileSystem
            .makeDirectory(`${input.destinationPath}/.git`, { recursive: true })
            .pipe(
              Effect.orDie,
              Effect.as({ cwd: input.destinationPath, remoteUrl: "", repository: null }),
            ),
      });
      const setup = { command: "pnpm install", inCheckout: false };
      const remoteUrl = "https://me:secret@example.test/o/app.git";
      yield* Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(
          { ...startInput, remoteUrl, destinationPath, branch: "main", setup },
          first.hooks,
        );
        yield* Deferred.await(waiting.started);
        // Git works beside the project's folder, never in it.
        expect(yield* fileSystem.readDirectory(destinationPath)).toEqual([]);
        expect(yield* fileSystem.readDirectory(code)).toHaveLength(2);
        const files = yield* fileSystem.readDirectory(root, { recursive: true });
        const record = files.find((name) => name.endsWith("moorage-unfinished-clones.json"));
        expect(yield* fileSystem.readFileString(`${root}/${record}`)).not.toContain("secret");
      }).pipe(Effect.provide(keepingClones(first, root)));

      yield* Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        expect(yield* tracker.get(projectId)).toMatchObject({ phase: "failed", destinationPath });
        const waitingThread = yield* tracker
          .awaitCloned(projectId)
          .pipe(Effect.forkChild({ startImmediately: true }));
        const asked: Array<unknown> = [];
        const retried = yield* tracker.retry(projectId, (request) => {
          asked.push(request);
          return Effect.succeed(second.hooks);
        });
        expect(retried).toBe(true);
        expect(yield* Fiber.join(waitingThread)).toBe("done");
        expect(asked).toEqual([setup]);
        expect(second.cloned).toEqual([projectId]);
        expect(yield* fileSystem.readDirectory(destinationPath)).toEqual([".git"]);
        expect(yield* fileSystem.readDirectory(code)).toEqual(["app"]);
      }).pipe(Effect.provide(keepingClones(second, root)));

      // Once it is done, the next start of the server has nothing left to finish.
      yield* Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        expect(yield* tracker.get(projectId)).toBeNull();
      }).pipe(Effect.provide(keepingClones(second, root)));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("what somebody put into the folder of a failed clone is never removed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "unfinished-clones-" });
      const destinationPath = `${root}/code/app`;
      yield* fileSystem.makeDirectory(destinationPath, { recursive: true });
      const harness = makeHarness({
        clone: () =>
          Effect.fail(
            new SourceControlRepositoryError({
              operation: "cloneRepository",
              provider: SourceControlProviderKind.make("unknown"),
              detail: "refused",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const git = (...args: ReadonlyArray<string>) =>
          driver.execute({ operation: "ProjectCloneTracker.test", cwd: destinationPath, args });
        yield* tracker.start({ ...startInput, destinationPath }, harness.hooks);
        yield* awaitPhase(tracker, projectId, "failed");
        const retry = tracker.retry(projectId, () => Effect.succeed(harness.hooks));

        yield* git("init", "--initial-branch=main");
        yield* fileSystem.writeFileString(`${destinationPath}/mine.txt`, "work\n");
        yield* git("add", ".");
        expect((yield* Effect.flip(retry)).detail).toContain("not from the clone");
        expect(yield* tracker.get(projectId)).toMatchObject({ phase: "failed" });

        // The same code, cloned or fetched by hand, is what the clone was for.
        yield* git("-c", "user.email=a@b.c", "-c", "user.name=T", "commit", "-m", "mine");
        yield* git("remote", "add", "origin", "https://github.com/octocat/t3code");
        yield* fileSystem.writeFileString(`${destinationPath}/.git/index.lock`, "");
        expect(yield* retry).toBe(true);
        yield* awaitPhase(tracker, projectId, "done");
        expect(harness.cloned).toEqual([projectId]);

        yield* tracker.discard(projectId);
        expect(yield* fileSystem.exists(`${destinationPath}/mine.txt`)).toBe(true);
      }).pipe(
        Effect.provide(
          Layer.merge(
            keepingClones(harness, root),
            GitVcsDriver.layer.pipe(Layer.provide(ServerConfig.layerTest(root, root))),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("a finished clone that Windows won't move yet is kept, and used by the next try", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "unfinished-clones-" });
      const code = `${root}/code`;
      const destinationPath = `${code}/app`;
      yield* fileSystem.makeDirectory(destinationPath, { recursive: true });
      let downloads = 0;
      const harness = makeHarness({
        clone: (input) =>
          fileSystem.makeDirectory(`${input.destinationPath}/.git`, { recursive: true }).pipe(
            Effect.andThen(() =>
              fileSystem.writeFileString(`${input.destinationPath}/number`, `${++downloads}`),
            ),
            Effect.orDie,
            Effect.as({ cwd: input.destinationPath, remoteUrl: "", repository: null }),
          ),
      });
      let refusals = 0;
      /** Written by somebody right after the folder was seen to be empty. */
      let late: string | null = null;
      const refused = yield* Queue.sliding<void>(1);
      const isHeld = (folder: string) => folder === destinationPath && refusals > 0;
      // It answers for the held folder without the disk, which the clock of a test doesn't wait for.
      const holding = Layer.succeed(FileSystem.FileSystem, {
        ...fileSystem,
        readDirectory: (folder, options) =>
          folder === destinationPath && late !== null
            ? fileSystem.writeFileString(late, "mine").pipe(Effect.as([]))
            : isHeld(folder)
              ? Effect.succeed([])
              : fileSystem.readDirectory(folder, options),
        makeDirectory: (folder, options) =>
          isHeld(folder) ? Effect.void : fileSystem.makeDirectory(folder, options),
        remove: (folder, options) =>
          isHeld(folder) ? Effect.void : fileSystem.remove(folder, options),
        rename: (from, to) =>
          Effect.suspend(() => {
            if (!isHeld(to)) return fileSystem.rename(from, to);
            refusals -= 1;
            const error = PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "rename",
              cause: Object.assign(new Error("held"), { code: "EPERM" }),
            });
            return Queue.offer(refused, undefined).pipe(Effect.andThen(Effect.fail(error)));
          }),
      });
      yield* Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        const ended = tracker.stream.pipe(
          Stream.map((clones) => clones.find((clone) => clone.projectId === projectId)),
          Stream.filter(
            (clone): clone is ProjectCloneSnapshot =>
              clone !== undefined && clone.phase !== "running",
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        const start = tracker.start({ ...startInput, destinationPath }, harness.hooks);
        const downloaded = fileSystem.readFileString(`${destinationPath}/number`);

        // Odd: two for each try, so that the last one goes on with the disk and needs no clock.
        refusals = 19;
        yield* start;
        yield* Queue.take(refused);
        yield* TestClock.adjust("15 seconds");
        expect(yield* ended).toMatchObject({ phase: "done" });
        expect(yield* downloaded).toBe("1");
        expect(yield* fileSystem.readDirectory(code)).toEqual(["app"]);
        yield* tracker.discard(projectId);
        yield* fileSystem.remove(destinationPath, { recursive: true });

        refusals = Infinity;
        yield* Queue.clear(refused);
        yield* start;
        yield* Queue.take(refused);
        yield* TestClock.adjust("5 minutes");
        const failed = yield* ended;
        expect(failed).toMatchObject({ phase: "failed" });
        expect(failed.failure).toBeUndefined();
        expect(failed.error).toContain("Another program");

        refusals = 0;
        yield* tracker.retry(projectId, () => Effect.succeed(harness.hooks));
        expect(yield* ended).toMatchObject({ phase: "done" });
        expect(yield* downloaded).toBe("2");
        expect(downloads).toBe(2);
        expect(yield* fileSystem.readDirectory(code)).toEqual(["app"]);
        yield* tracker.discard(projectId);

        // Somebody's files stay, and Remove takes the download along that found no place.
        yield* start;
        expect(yield* ended).toMatchObject({ phase: "failed", failure: "destination-taken" });
        expect(yield* fileSystem.readDirectory(code)).toHaveLength(2);
        yield* tracker.discard(projectId);
        expect(yield* downloaded).toBe("2");
        expect(yield* fileSystem.readDirectory(code)).toEqual(["app"]);

        yield* fileSystem.remove(destinationPath, { recursive: true });
        yield* fileSystem.makeDirectory(destinationPath);
        late = `${destinationPath}/late`;
        refusals = 1;
        yield* start;
        expect(yield* ended).toMatchObject({ phase: "failed", failure: "destination-taken" });
        expect(yield* fileSystem.readFileString(late)).toBe("mine");
        yield* tracker.discard(projectId);

        // A file in its place is no folder that anybody holds, so nothing is tried again.
        late = null;
        yield* fileSystem.remove(destinationPath, { recursive: true });
        yield* fileSystem.writeFileString(destinationPath, "a file");
        yield* start;
        expect(yield* ended).toMatchObject({ phase: "failed", failure: "destination-taken" });
        expect(yield* fileSystem.readFileString(destinationPath)).toBe("a file");
      }).pipe(
        Effect.provide(
          keepingClones(harness, root).pipe(
            Layer.provide(Layer.merge(holding, Layer.succeed(HostProcess.Platform, "win32"))),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("creates the project first and reports the clone through the stream", () => {
    const progressed = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      clone: (input, options) =>
        Effect.gen(function* () {
          yield* (
            options?.onProgress?.({ stage: "receiving", percent: 40, detail: "1 MiB" }) ??
            Effect.void
          );
          yield* Deferred.succeed(progressed, undefined);
          yield* Deferred.await(release);
          return { cwd: input.destinationPath, remoteUrl: input.remoteUrl ?? "", repository: null };
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const collected = yield* tracker.stream.pipe(
        Stream.takeUntil((clones) => clones[0]?.phase === "done"),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );

      const result = yield* tracker.start(startInput, harness.hooks);
      expect(result.cwd).toBe("/workspace/t3code");
      expect(harness.created).toEqual([{ projectId, workspaceRoot: "/workspace/t3code" }]);

      yield* Deferred.await(progressed);
      const running = yield* tracker.get(projectId);
      expect(running).toMatchObject({ phase: "running", stage: "receiving", percent: 40 });

      yield* Deferred.succeed(release, undefined);
      const lists = yield* Fiber.join(collected);
      const final = lists.at(-1)?.[0];
      expect(final).toMatchObject({ phase: "done", percent: 100 });
      expect(harness.cloned).toEqual([projectId]);

      yield* TestClock.adjust("31 seconds");
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps a failed clone with git's own explanation and retries it", () => {
    const protocols: Array<SourceControlCloneProtocol | undefined> = [];
    const harness = makeHarness({
      clone: (input) =>
        Effect.suspend(() => {
          protocols.push(input.protocol);
          return protocols.length === 1
            ? Effect.fail(
                new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "fatal: repository not found",
                }),
              )
            : Effect.succeed({
                cwd: input.destinationPath,
                remoteUrl: input.remoteUrl ?? "",
                repository: null,
              });
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, protocol: "ssh" }, harness.hooks);
      const failed = yield* awaitPhase(tracker, projectId, "failed");
      expect(failed).toMatchObject({ phase: "failed", error: "fatal: repository not found" });

      expect(yield* tracker.retry(projectId, () => Effect.succeed(harness.hooks))).toBe(true);
      expect(harness.discarded).toEqual(["/workspace/t3code"]);
      expect((yield* awaitPhase(tracker, projectId, "done")).phase).toBe("done");
      expect(protocols).toEqual(["ssh", "ssh"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("clamps a long failure without splitting an emoji", () => {
    const detail = `${"a".repeat(997)}👍🏽b`;
    const harness = makeHarness({
      clone: () =>
        Effect.fail(
          new SourceControlRepositoryError({
            operation: "cloneRepository",
            provider: SourceControlProviderKind.make("unknown"),
            detail,
          }),
        ),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      expect((yield* awaitPhase(tracker, projectId, "failed")).error).toBe(`${"a".repeat(997)}…`);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("cancel interrupts the clone and removes the partial checkout", () => {
    const hanging = hangingClone();
    const harness = makeHarness({ clone: hanging.clone });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Deferred.await(hanging.started);

      expect(yield* tracker.cancel(projectId)).toBe(true);
      expect((yield* tracker.get(projectId))?.phase).toBe("cancelled");
      expect(harness.discarded).toEqual(["/workspace/t3code"]);
      expect(yield* tracker.cancel(projectId)).toBe(false);
      expect(yield* tracker.retry(projectId, () => Effect.succeed(harness.hooks))).toBe(true);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "a launch waits through Cancel until a retry is done, and ends when it is removed",
    () => {
      // The first clone and any later one hang.
      const first = hangingClone();
      const release = Deferred.makeUnsafe<void>();
      let attempts = 0;
      const harness = makeHarness({
        // Only the retry gets through.
        clone: (input) =>
          ++attempts !== 2
            ? first.clone()
            : Deferred.await(release).pipe(
                Effect.as({
                  cwd: input.destinationPath,
                  remoteUrl: input.remoteUrl ?? "",
                  repository: null,
                }),
              ),
      });
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        expect(yield* tracker.awaitCloned(projectId)).toBe("done");
        yield* tracker.start(startInput, harness.hooks);
        yield* Deferred.await(first.started);
        const waiting = yield* tracker
          .awaitCloned(projectId)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* tracker.cancel(projectId);
        yield* tracker.retry(projectId, () => Effect.succeed(harness.hooks));
        yield* Effect.yieldNow;
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(waiting)).toBe("done");

        const other = ProjectId.make("project-2");
        yield* tracker.start(
          { ...startInput, projectId: other, destinationPath: "/workspace/other" },
          harness.hooks,
        );
        const gone = yield* tracker
          .awaitCloned(other)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* tracker.discard(other);
        expect(yield* Fiber.join(gone)).toBe("removed");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("reports done only after the project settles, and a late cancel keeps it", () => {
    const settling = Deferred.makeUnsafe<void>();
    const settled = Deferred.makeUnsafe<void>();
    const subdirectories: Array<string | null> = [];
    const harness = makeHarness();
    const hooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      onCloned: (input) =>
        Effect.gen(function* () {
          subdirectories.push(input.subdirectory);
          yield* Deferred.succeed(settling, undefined);
          yield* Deferred.await(settled);
        }),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, subdirectory: "apps/web" }, hooks);
      yield* Deferred.await(settling);
      expect(subdirectories).toEqual(["apps/web"]);
      expect((yield* tracker.get(projectId))?.phase).toBe("running");

      const cancelled = yield* tracker
        .cancel(projectId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(settled, undefined);
      expect(yield* Fiber.join(cancelled)).toBe(true);
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
      expect(harness.discarded).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("hands git the credential-bearing URL while snapshots carry the redacted one", () => {
    const cloneUrls: Array<string> = [];
    const harness = makeHarness({
      prepare: (input) =>
        Effect.succeed({
          destinationPath: input.destinationPath,
          remoteUrl: "https://github.com/octocat/t3code.git",
          cloneUrl: "https://user:s3cret@github.com/octocat/t3code.git",
          repository: null,
        }),
      clone: (input) =>
        Effect.sync(() => {
          cloneUrls.push(input.remoteUrl ?? "");
          return { cwd: input.destinationPath, remoteUrl: "", repository: null };
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const result = yield* tracker.start(startInput, harness.hooks);
      yield* awaitPhase(tracker, projectId, "done");
      expect(result.remoteUrl).toBe("https://github.com/octocat/t3code.git");
      expect(cloneUrls).toEqual(["https://user:s3cret@github.com/octocat/t3code.git"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("discard forgets a project's clone when the project is deleted", () => {
    const hanging = hangingClone();
    const harness = makeHarness({ clone: hanging.clone });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Deferred.await(hanging.started);
      yield* tracker.discard(projectId);
      expect(yield* tracker.get(projectId)).toBeNull();
      expect(harness.discarded).toEqual(["/workspace/t3code"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a fresh clone into a failed clone's destination supersedes it", () => {
    let attempts = 0;
    const harness = makeHarness({
      clone: (input) =>
        Effect.suspend(() =>
          ++attempts === 1
            ? Effect.fail(
                new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "fatal: repository not found",
                }),
              )
            : Effect.succeed({
                cwd: input.destinationPath,
                remoteUrl: input.remoteUrl ?? "",
                repository: null,
              }),
        ),
    });
    // The failed clone's project still owns the destination.
    const conflictingHooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      createProject: (input) =>
        Effect.fail(
          new ProjectConflictError({
            projectId: input.projectId,
            workspaceRoot: input.workspaceRoot,
            conflictingProjectId: projectId,
          }),
        ),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      expect((yield* awaitPhase(tracker, projectId, "failed")).phase).toBe("failed");

      const second = ProjectId.make("project-2");
      const result = yield* tracker.start({ ...startInput, projectId: second }, conflictingHooks);
      expect(result.projectId).toBe(projectId);
      expect((yield* awaitPhase(tracker, projectId, "done")).phase).toBe("done");
      expect(yield* tracker.get(second)).toBeNull();
      expect(harness.cloned).toEqual([projectId]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("refuses a second clone into a destination that is still cloning", () => {
    const hanging = hangingClone();
    const harness = makeHarness({ clone: hanging.clone });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Deferred.await(hanging.started);
      const error = yield* Effect.flip(
        tracker.start({ ...startInput, projectId: ProjectId.make("project-2") }, harness.hooks),
      );
      expect(error.message).toContain("already in progress");
      expect((yield* tracker.get(projectId))?.phase).toBe("running");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not create a project when the clone cannot be prepared", () => {
    const harness = makeHarness({
      prepare: () =>
        Effect.fail(
          new SourceControlRepositoryError({
            operation: "cloneRepository",
            provider: SourceControlProviderKind.make("unknown"),
            detail: "Destination path already exists and is not empty.",
          }),
        ),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const error = yield* Effect.flip(tracker.start(startInput, harness.hooks));
      expect(error.message).toContain("not empty");
      expect(harness.created).toEqual([]);
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("records why a clone failed in plain terms", () => {
    const harness = makeHarness({
      clone: () =>
        Effect.fail(
          new SourceControlRepositoryError({
            operation: "cloneRepository",
            provider: SourceControlProviderKind.make("unknown"),
            detail: "remote: Repository not found.",
            reason: "no-access",
          }),
        ),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      const failed = yield* awaitPhase(tracker, projectId, "failed");
      expect(failed).toMatchObject({
        failure: "no-access",
        error: "remote: Repository not found.",
      });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("runs setup after the clone, shows its output and stops it on Cancel", () => {
    const harness = makeHarness();
    const printed = Deferred.makeUnsafe<void>();
    const asked: Array<{ workspaceRoot: string; command: string | null }> = [];
    const hooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      runSetup: (input) =>
        // PowerShell prints before the terminal call returns; that line must not be lost.
        input.onOutputLine("resolving").pipe(
          Effect.as({
            command: "vp i",
            close: Effect.void,
            completion: input
              .onOutputLine("installing")
              .pipe(
                Effect.andThen(Deferred.succeed(printed, undefined)),
                Effect.andThen(Effect.never),
              ),
          }),
          Effect.tap(() =>
            Effect.sync(() =>
              asked.push({ workspaceRoot: input.workspaceRoot, command: input.command }),
            ),
          ),
        ),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, setup: { command: "vp i" } }, hooks);
      yield* Deferred.await(printed);
      yield* TestClock.adjust("200 millis");
      expect(yield* tracker.get(projectId)).toMatchObject({
        phase: "done",
        setup: { phase: "running", command: "vp i", output: ["resolving", "installing"] },
      });

      expect(yield* tracker.cancel(projectId)).toBe(true);
      expect(yield* tracker.get(projectId)).toMatchObject({
        phase: "done",
        setup: { phase: "cancelled" },
      });
      expect(asked).toEqual([{ workspaceRoot: "/workspace/t3code", command: "vp i" }]);
      expect(harness.discarded).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("deleting the project as git finishes still stops the setup it starts", () => {
    const harness = makeHarness();
    const inTail = Deferred.makeUnsafe<void>();
    const gate = Deferred.makeUnsafe<void>();
    let opened = 0;
    let closed = 0;
    const hooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      onCloned: () =>
        Deferred.succeed(inTail, undefined).pipe(Effect.andThen(Deferred.await(gate))),
      runSetup: () =>
        Effect.sync(() => {
          opened += 1;
          return {
            command: "vp i",
            close: Effect.sync(() => void (closed += 1)),
            completion: Effect.never,
          };
        }),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, setup: { command: "vp i" } }, hooks);
      yield* Deferred.await(inTail);
      const discarding = yield* tracker
        .discard(projectId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(discarding);
      yield* TestClock.adjust("1 second");
      expect(yield* tracker.get(projectId)).toBeNull();
      // A setup that opened its terminal closed it again.
      expect(opened).toBe(closed);
    }).pipe(Effect.provide(harness.layer));
  });
});
