import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { CheckoutSetupRequest } from "@t3tools/contracts/moorageCheckout";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  type ProjectCloneSnapshot,
  type ProjectCloneStage,
  type ProjectCloneStartInput,
  type ProjectCloneStartResult,
  PROJECT_CLONE_DETAIL_MAX_LENGTH,
  PROJECT_CLONE_ERROR_MAX_LENGTH,
} from "@t3tools/contracts/projectClone";
import {
  SourceControlProviderKind,
  type SourceControlCloneProtocol,
  type SourceControlRepositoryInfo,
  SourceControlRepositoryError,
} from "@t3tools/contracts/sourceControl";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import { type CheckoutSetupHook, runCheckoutSetup } from "../moorage/products/CheckoutSetup.ts";
import * as UnfinishedClones from "../moorage/products/UnfinishedClones.ts";
import type { ProjectConflictError } from "./ProjectService.ts";
import { graphemePrefix } from "@t3tools/shared/graphemes";

export class ProjectCloneTracker extends Context.Service<
  ProjectCloneTracker,
  {
    readonly start: (
      input: ProjectCloneStartInput,
      hooks: ProjectCloneHooks,
    ) => Effect.Effect<
      ProjectCloneStartResult,
      SourceControlRepositoryError | OrchestrationDispatchCommandError
    >;
    /** Interrupts a running clone and deletes the partial checkout. */
    readonly cancel: (projectId: ProjectId) => Effect.Effect<boolean>;
    /**
     * `bind` gives the retrying session's own hooks for the setup the clone asked for, so setup
     * runs and is saved only as that session may; its failure refuses the retry.
     */
    readonly retry: <E>(
      projectId: ProjectId,
      bind: (setup: CheckoutSetupRequest | undefined) => Effect.Effect<RetryHooks, E>,
    ) => Effect.Effect<boolean, SourceControlRepositoryError | E>;
    /** Stops tracking, interrupts any running clone and removes unfinished checkouts. */
    readonly discard: (projectId: ProjectId) => Effect.Effect<void>;
    readonly get: (projectId: ProjectId) => Effect.Effect<ProjectCloneSnapshot | null>;
    /**
     * Ends "done" once the project's code is there, or at once when no clone of it is known, and
     * "removed" when the clone it waited on went away unfinished. A failed or cancelled clone
     * keeps it waiting, for Retry or Remove.
     */
    readonly awaitCloned: (projectId: ProjectId) => Effect.Effect<"done" | "removed">;
    readonly stream: Stream.Stream<ReadonlyArray<ProjectCloneSnapshot>>;
  }
>()("t3/project/ProjectCloneTracker") {}

export interface ProjectCloneHooks {
  /** Fails with `ProjectConflictError` when another project already owns the destination. */
  readonly createProject: (input: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly createdAt: string;
  }) => Effect.Effect<void, OrchestrationDispatchCommandError | ProjectConflictError>;
  readonly onCloned: (input: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly subdirectory: string | null;
  }) => Effect.Effect<void>;
  /** Runs the setup the clone asked for once it is done; the clone stays done whatever it does. */
  readonly runSetup: CheckoutSetupHook;
}

export type RetryHooks = Pick<ProjectCloneHooks, "onCloned" | "runSetup">;

const DONE_RETENTION = "30 seconds";
// Git prints nothing while a transfer waits on the network, and the kernel can
// take 15+ minutes to give up on a dead connection. Without this the banner
// keeps showing the last transfer speed as if data were still arriving.
const STALL_AFTER = "20 seconds";

function clampText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${graphemePrefix(text, maxLength - 1)}…`;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

interface TrackedClone {
  readonly snapshot: ProjectCloneSnapshot;
  readonly fiber: Fiber.Fiber<unknown, unknown> | null;
  readonly setupFiber?: Fiber.Fiber<unknown, unknown>;
  readonly hooks: ProjectCloneHooks;
  readonly input: {
    /** What git is given; may carry credentials and never leaves the server. */
    readonly cloneUrl: string;
    readonly destinationPath: string;
    readonly repository: SourceControlRepositoryInfo | null;
    readonly protocol: SourceControlCloneProtocol;
    readonly subdirectory: string | null;
    readonly branch?: string;
    readonly setup?: CheckoutSetupRequest;
  };
}

/** A clone a restart cut off, as one that failed: whoever tries it again gives it its hooks. */
const cutOffClone = (clone: UnfinishedClones.UnfinishedClone): TrackedClone => ({
  snapshot: {
    projectId: clone.projectId,
    remoteUrl: clone.remoteUrl,
    destinationPath: clone.destinationPath,
    repository: clone.repository,
    phase: "failed",
    stage: "connecting",
    percent: null,
    detail: null,
    stalled: false,
    error: "The server stopped before the repository was cloned.",
    startedAt: clone.startedAt,
    endedAt: clone.startedAt,
    sequence: 0,
  },
  fiber: null,
  hooks: {
    createProject: () => Effect.void,
    onCloned: () => Effect.void,
    runSetup: () => Effect.succeed(null),
  },
  input: {
    cloneUrl: clone.remoteUrl,
    destinationPath: clone.destinationPath,
    repository: clone.repository,
    protocol: clone.protocol,
    subdirectory: clone.subdirectory,
    ...(clone.branch === undefined ? {} : { branch: clone.branch }),
    ...(clone.setup === undefined ? {} : { setup: clone.setup }),
  },
});

/** @public */
export const make = Effect.gen(function* () {
  const repositories = yield* SourceControlRepositoryService.SourceControlRepositoryService;
  // Moorage Next: absent where only T3 Code's services are built, such as tests.
  const unfinished = Option.getOrNull(
    yield* Effect.serviceOption(UnfinishedClones.UnfinishedClones),
  );
  const left = unfinished === null ? [] : yield* unfinished.left;
  const clones = yield* Ref.make(
    new Map(left.map((clone) => [clone.projectId, cutOffClone(clone)] as const)),
  );
  const changes = yield* PubSub.unbounded<ReadonlyArray<ProjectCloneSnapshot>>();
  const retentionFibers = new Map<ProjectId, Fiber.Fiber<unknown, never>>();
  let sequence = 0;
  const cloneScope = yield* Scope.make("parallel");
  yield* Effect.addFinalizer(() => Scope.close(cloneScope, Exit.void));
  // Serialize actions on the shared entry and directory so retries cannot race clones.
  const actionLock = yield* Semaphore.make(1);
  const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) => actionLock.withPermits(1)(effect);

  const forget = (projectId: ProjectId) => unfinished?.forget(projectId) ?? Effect.void;
  const keep = Effect.fn("ProjectCloneTracker.keep")(function* (projectId: ProjectId) {
    const tracked = (yield* Ref.get(clones)).get(projectId);
    if (tracked === undefined || unfinished === null) return;
    const { remoteUrl, startedAt } = tracked.snapshot;
    const { cloneUrl: _mayHoldToken, ...input } = tracked.input;
    yield* unfinished.keep({ ...input, projectId, remoteUrl, startedAt });
  });

  const list = Ref.get(clones).pipe(
    Effect.map((current) => Array.from(current.values(), (tracked) => tracked.snapshot)),
  );
  const publish = list.pipe(Effect.flatMap((snapshots) => PubSub.publish(changes, snapshots)));

  const modify = (
    projectId: ProjectId,
    mutate: (tracked: TrackedClone) => TrackedClone,
  ): Effect.Effect<ProjectCloneSnapshot | null> =>
    Ref.modify(clones, (current) => {
      const existing = current.get(projectId);
      if (!existing) return [null, current] as const;
      const nextTracked = mutate(existing);
      const nextSnapshot = { ...nextTracked.snapshot, sequence: ++sequence };
      const next = new Map(current);
      next.set(projectId, { ...nextTracked, snapshot: nextSnapshot });
      return [nextSnapshot, next] as const;
    }).pipe(Effect.tap((snapshot) => (snapshot ? publish : Effect.void)));

  const clearRetention = (projectId: ProjectId) => {
    const fiber = retentionFibers.get(projectId);
    retentionFibers.delete(projectId);
    return fiber ? Fiber.interrupt(fiber).pipe(Effect.ignore) : Effect.void;
  };

  const remove = (projectId: ProjectId) =>
    Ref.update(clones, (current) => {
      if (!current.has(projectId)) return current;
      const next = new Map(current);
      next.delete(projectId);
      return next;
    }).pipe(Effect.andThen(publish));

  const scheduleRemoval = Effect.fn("ProjectCloneTracker.scheduleRemoval")(function* (
    projectId: ProjectId,
  ) {
    yield* clearRetention(projectId);
    const fiber = yield* remove(projectId).pipe(
      Effect.delay(DONE_RETENTION),
      Effect.ensuring(
        Effect.sync(() => {
          if (retentionFibers.get(projectId) === fiber) retentionFibers.delete(projectId);
        }),
      ),
      Effect.forkDetach,
    );
    retentionFibers.set(projectId, fiber);
  });

  const progress = (
    projectId: ProjectId,
    update: {
      readonly stage: ProjectCloneStage;
      readonly percent: number | null;
      readonly detail: string | null;
    },
  ) =>
    modify(projectId, (tracked) => ({
      ...tracked,
      snapshot: {
        ...tracked.snapshot,
        stage: update.stage,
        percent: update.percent,
        detail:
          update.detail === null ? null : clampText(update.detail, PROJECT_CLONE_DETAIL_MAX_LENGTH),
        stalled: false,
      },
    })).pipe(Effect.asVoid);

  const markStalled = (projectId: ProjectId) =>
    modify(projectId, (tracked) => ({
      ...tracked,
      snapshot: { ...tracked.snapshot, stalled: true },
    })).pipe(Effect.asVoid);

  /** Marks the clone stalled once, then waits for git to speak again. */
  const watchForStall = (projectId: ProjectId, pulses: Queue.Dequeue<void>) =>
    Queue.take(pulses).pipe(
      Effect.timeoutOption(STALL_AFTER),
      Effect.flatMap((pulse) =>
        Option.isSome(pulse)
          ? Effect.void
          : markStalled(projectId).pipe(Effect.andThen(Queue.take(pulses))),
      ),
      Effect.forever,
    );

  const finish = Effect.fn("ProjectCloneTracker.finish")(function* (
    projectId: ProjectId,
    phase: "done" | "failed" | "cancelled",
    error: string | null,
    failure?: SourceControlRepositoryError["reason"],
  ) {
    const endedAt = yield* nowIso;
    yield* modify(projectId, (tracked) => ({
      ...tracked,
      fiber: null,
      snapshot: {
        ...tracked.snapshot,
        phase,
        endedAt,
        percent: phase === "done" ? 100 : tracked.snapshot.percent,
        stalled: false,
        error: error === null ? null : clampText(error, PROJECT_CLONE_ERROR_MAX_LENGTH),
        ...(failure === undefined ? {} : { failure }),
      },
    }));
  });

  const cloneWatchingForStall = Effect.fn("ProjectCloneTracker.cloneWatchingForStall")(function* (
    projectId: ProjectId,
    tracked: TrackedClone,
  ) {
    const { destinationPath } = tracked.input;
    const pulses = yield* Queue.sliding<void>(1);
    yield* watchForStall(projectId, pulses).pipe(Effect.forkScoped);
    // Moorage Next: never into the folder itself, see UnfinishedClones.
    if (unfinished !== null)
      yield* Effect.addFinalizer((exit) =>
        unfinished.clear(destinationPath, { keepsWhole: Exit.isFailure(exit) }),
      );
    const { branch } = tracked.input;
    const wanted = { remoteUrl: tracked.snapshot.remoteUrl, ...(branch ? { branch } : {}) };
    const whole = unfinished === null ? null : yield* unfinished.whole(destinationPath, wanted);
    const clonePath =
      unfinished === null ? destinationPath : (whole ?? (yield* unfinished.begin(destinationPath)));
    const download = repositories.cloneRepository(
      {
        remoteUrl: tracked.input.cloneUrl,
        destinationPath: clonePath,
        protocol: tracked.input.protocol,
      },
      {
        onProgress: (update) =>
          Queue.offer(pulses, undefined).pipe(Effect.andThen(progress(projectId, update))),
        timeoutMs: null,
        ...(tracked.input.branch ? { branch: tracked.input.branch } : {}),
      },
    );
    if (whole === null) yield* download;
    if (unfinished !== null) yield* unfinished.finish(clonePath, destinationPath, wanted);
  }, Effect.scoped);

  const discardClone = (destinationPath: string) =>
    unfinished?.clear(destinationPath) ?? repositories.discardClone(destinationPath);

  const showSetup = (projectId: ProjectId, setup: NonNullable<ProjectCloneSnapshot["setup"]>) =>
    modify(projectId, (tracked) => ({ ...tracked, snapshot: { ...tracked.snapshot, setup } })).pipe(
      Effect.asVoid,
    );

  const forgetSetupFiber = (projectId: ProjectId) =>
    Ref.update(clones, (map) => {
      const existing = map.get(projectId);
      if (!existing?.setupFiber) return map;
      const { setupFiber: _ended, ...rest } = existing;
      return new Map(map).set(projectId, rest);
    });

  /** Setup runs on its own fiber, so Cancel can stop it while the checkout stays. */
  const afterDone = Effect.fn("ProjectCloneTracker.afterDone")(function* (
    projectId: ProjectId,
    tracked: TrackedClone,
  ) {
    const request = tracked.input.setup;
    // A thread waits to start in a worktree of this checkout, and setup runs there instead.
    if (!request || request.inCheckout === false) return yield* scheduleRemoval(projectId);
    const hook = tracked.hooks.runSetup;
    // Recorded before it runs, so a quick setup cannot end before Cancel can find it.
    const recorded = yield* Deferred.make<void>();
    const setupFiber = yield* Deferred.await(recorded).pipe(
      Effect.andThen(
        runCheckoutSetup(
          (onOutputLine) =>
            hook({
              projectId,
              workspaceRoot: tracked.input.destinationPath,
              command: request.command ?? null,
              onOutputLine,
            }),
          (setup) => showSetup(projectId, setup),
        ),
      ),
      Effect.ensuring(forgetSetupFiber(projectId).pipe(Effect.andThen(scheduleRemoval(projectId)))),
      Effect.interruptible,
      Effect.forkIn(cloneScope),
    );
    yield* Ref.update(clones, (map) => {
      const existing = map.get(projectId);
      return existing ? new Map(map).set(projectId, { ...existing, setupFiber }) : map;
    });
    yield* Deferred.succeed(recorded, undefined);
  });

  /**
   * `onExit` records outcomes even on interruption; `matchCause` would be skipped.
   * After git succeeds the rest is uninterruptible: the post-clone hook settles the
   * project's folder before "done" is published, and a late Cancel waits, sees
   * "done" and keeps the checkout.
   */
  const runClone = (projectId: ProjectId, tracked: TrackedClone, isThere: boolean) =>
    Effect.uninterruptibleMask((restore) =>
      restore(isThere ? Effect.void : cloneWatchingForStall(projectId, tracked)).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : Cause.hasInterruptsOnly(exit.cause)
              ? finish(projectId, "cancelled", null)
              : finish(projectId, "failed", ...describeCloneFailure(exit.cause)),
        ),
        Effect.flatMap(() =>
          tracked.hooks
            .onCloned({
              projectId,
              workspaceRoot: tracked.input.destinationPath,
              subdirectory: tracked.input.subdirectory,
            })
            .pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.andThen(forget(projectId)),
        Effect.andThen(finish(projectId, "done", null)),
        Effect.andThen(afterDone(projectId, tracked)),
      ),
    ).pipe(Effect.ignoreCause());

  const launch = Effect.fn("ProjectCloneTracker.launch")(function* (
    projectId: ProjectId,
    /** The code is in its folder already, so only what follows a clone is left to do. */
    isThere = false,
  ) {
    const current = yield* Ref.get(clones);
    const tracked = current.get(projectId);
    if (!tracked) return;
    const fiber = yield* runClone(projectId, tracked, isThere).pipe(Effect.forkIn(cloneScope));
    yield* Ref.update(clones, (map) => {
      const existing = map.get(projectId);
      if (!existing) return map;
      const next = new Map(map);
      next.set(projectId, { ...existing, fiber });
      return next;
    });
  });

  const moveClaim = (from: ProjectId, to: ProjectId) =>
    Ref.modify(clones, (current) => {
      const claim = current.get(from);
      if (!claim || current.has(to)) return [false, current] as const;
      const next = new Map(current);
      next.delete(from);
      next.set(to, { ...claim, snapshot: { ...claim.snapshot, projectId: to } });
      return [true, next] as const;
    });

  const start: ProjectCloneTracker["Service"]["start"] = Effect.fn("ProjectCloneTracker.start")(
    function* (input, hooks) {
      const prepared = yield* repositories.prepareClone(input);
      const startedAt = yield* nowIso;
      const snapshot: ProjectCloneSnapshot = {
        projectId: input.projectId,
        remoteUrl: prepared.remoteUrl,
        destinationPath: prepared.destinationPath,
        repository: prepared.repository,
        phase: "running",
        stage: "connecting",
        percent: null,
        detail: null,
        stalled: false,
        error: null,
        startedAt,
        endedAt: null,
        sequence: ++sequence,
      };
      const claim = yield* Ref.modify(clones, (current) => {
        const overlapping = Array.from(current.values()).filter(
          (tracked) =>
            tracked.snapshot.projectId === input.projectId ||
            tracked.input.destinationPath === prepared.destinationPath,
        );
        // Only a running clone owns its destination; a failed or cancelled one
        // left nothing behind, so a fresh start supersedes it.
        if (overlapping.some((tracked) => tracked.snapshot.phase === "running")) {
          return [null, current] as const;
        }
        const next = new Map(current);
        for (const stale of overlapping) next.delete(stale.snapshot.projectId);
        next.set(input.projectId, {
          snapshot,
          fiber: null,
          hooks,
          input: {
            cloneUrl: prepared.cloneUrl,
            destinationPath: prepared.destinationPath,
            repository: prepared.repository,
            protocol: input.protocol ?? "auto",
            subdirectory: input.subdirectory ?? null,
            ...(input.branch ? { branch: input.branch } : {}),
            ...(input.setup ? { setup: input.setup } : {}),
          },
        });
        return [overlapping.map((stale) => stale.snapshot.projectId), next] as const;
      });
      const alreadyInProgress = new SourceControlRepositoryError({
        operation: "cloneRepository",
        provider: input.provider ?? SourceControlProviderKind.make("unknown"),
        detail: "A clone into this destination is already in progress.",
      });
      if (claim === null) return yield* alreadyInProgress;
      // A superseded done entry's pending removal would otherwise delete the new claim.
      yield* Effect.forEach(claim, clearRetention, { discard: true });
      // Finish or release the claim despite disconnects; a claim without a fiber cannot be cancelled or retried.
      const projectId = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* clearRetention(input.projectId);
          // Register before creation so racing thread.create and project.delete see the clone.
          const projectId = yield* hooks
            .createProject({
              projectId: input.projectId,
              title: input.title,
              workspaceRoot: prepared.destinationPath,
              createdAt: input.createdAt,
            })
            .pipe(
              Effect.as(input.projectId),
              // A failed clone's project still owns its empty folder after a restart
              // forgets the clone; clone for that project instead.
              Effect.catchTags({
                ProjectConflictError: (conflict) =>
                  moveClaim(input.projectId, conflict.conflictingProjectId).pipe(
                    Effect.flatMap((moved) =>
                      moved ? Effect.succeed(conflict.conflictingProjectId) : alreadyInProgress,
                    ),
                  ),
              }),
            );
          yield* publish;
          yield* keep(projectId);
          yield* launch(projectId);
          return projectId;
        }).pipe(Effect.tapError(() => remove(input.projectId))),
      );
      return {
        projectId,
        cwd: prepared.destinationPath,
        remoteUrl: prepared.remoteUrl,
        repository: prepared.repository,
      };
    },
  );

  const interruptSetup = (projectId: ProjectId) =>
    Ref.get(clones).pipe(
      Effect.flatMap((current) => {
        const setupFiber = current.get(projectId)?.setupFiber;
        return setupFiber ? Fiber.interrupt(setupFiber) : Effect.void;
      }),
    );

  const get: ProjectCloneTracker["Service"]["get"] = (projectId) =>
    Ref.get(clones).pipe(Effect.map((current) => current.get(projectId)?.snapshot ?? null));

  const cancel: ProjectCloneTracker["Service"]["cancel"] = Effect.fn("ProjectCloneTracker.cancel")(
    function* (projectId) {
      const current = yield* Ref.get(clones);
      const tracked = current.get(projectId);
      if (tracked?.setupFiber) {
        yield* Fiber.interrupt(tracked.setupFiber);
        return true;
      }
      if (!tracked || tracked.snapshot.phase !== "running" || !tracked.fiber) return false;
      // Finish cancellation despite disconnects to avoid dead fibers behind running snapshots.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* Fiber.interrupt(tracked.fiber!);
          const after = yield* get(projectId);
          // Git finished as Cancel landed: the checkout stays, but the setup it started stops.
          if (after?.phase === "done") return yield* interruptSetup(projectId);
          if (after?.phase === "running") yield* finish(projectId, "cancelled", null);
          yield* discardClone(tracked.input.destinationPath).pipe(Effect.ignore);
        }),
      );
      return true;
    },
  );

  const retry: ProjectCloneTracker["Service"]["retry"] = Effect.fn("ProjectCloneTracker.retry")(
    function* (projectId, bind) {
      const current = yield* Ref.get(clones);
      const tracked = current.get(projectId);
      if (
        !tracked ||
        (tracked.snapshot.phase !== "failed" && tracked.snapshot.phase !== "cancelled")
      ) {
        return false;
      }
      const hooks = yield* bind(tracked.input.setup);
      const isThere =
        unfinished !== null &&
        (yield* unfinished.isThere(tracked.input.destinationPath, tracked.input.cloneUrl));
      // Moorage Next: a whole download is what this try is for.
      if (unfinished === null || isThere) yield* discardClone(tracked.input.destinationPath);
      const startedAt = yield* nowIso;
      const restarted = modify(projectId, (entry) => {
        const { failure: _failure, setup: _setup, ...snapshot } = entry.snapshot;
        return {
          ...entry,
          hooks: { ...entry.hooks, ...hooks },
          snapshot: {
            ...snapshot,
            phase: "running",
            stage: "connecting",
            percent: null,
            detail: null,
            stalled: false,
            error: null,
            startedAt,
            endedAt: null,
          },
        };
      });
      // As in `start`: cut off in between, it would run for ever with nothing behind it.
      yield* Effect.uninterruptible(
        restarted.pipe(Effect.andThen(keep(projectId)), Effect.andThen(launch(projectId, isThere))),
      );
      return true;
    },
  );

  const discard: ProjectCloneTracker["Service"]["discard"] = Effect.fn(
    "ProjectCloneTracker.discard",
  )(function* (projectId) {
    const current = yield* Ref.get(clones);
    const tracked = current.get(projectId);
    if (!tracked) return;
    if (tracked.fiber) yield* Fiber.interrupt(tracked.fiber);
    // Read again: git may have finished as the interrupt landed, and its tail starts setup.
    yield* interruptSetup(projectId);
    // Git may have finished while the interrupt was landing; the project
    // is going away either way, but a complete checkout is the user's.
    const after = yield* get(projectId);
    if (after?.phase !== "done") {
      yield* discardClone(tracked.input.destinationPath).pipe(Effect.ignore);
    }
    yield* clearRetention(projectId);
    yield* forget(projectId);
    yield* remove(projectId);
  });

  const stream: ProjectCloneTracker["Service"]["stream"] = Stream.callback<
    ReadonlyArray<ProjectCloneSnapshot>
  >(
    (mailbox) =>
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        Queue.offerUnsafe(mailbox, yield* list);
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runForEach((snapshots) =>
            Effect.sync(() => Queue.offerUnsafe(mailbox, snapshots)),
          ),
          Effect.forkScoped,
        );
      }),
    { bufferSize: 1, strategy: "sliding" },
  );

  const awaitCloned: ProjectCloneTracker["Service"]["awaitCloned"] = (projectId) =>
    stream.pipe(
      Stream.map((snapshots) => snapshots.find((snapshot) => snapshot.projectId === projectId)),
      Stream.mapAccum(
        () => false,
        (seen, snapshot) =>
          [
            seen || snapshot !== undefined,
            snapshot === undefined
              ? [seen ? ("removed" as const) : ("done" as const)]
              : snapshot.phase === "done"
                ? ["done" as const]
                : [],
          ] as const,
      ),
      Stream.runHead,
      Effect.map(Option.getOrElse(() => "removed" as const)),
      Effect.withSpan("ProjectCloneTracker.awaitCloned"),
    );

  // Forwarders retain the underlying operation spans.
  return ProjectCloneTracker.of({
    start: Effect.fnUntraced(function* (input, hooks) {
      return yield* locked(start(input, hooks));
    }),
    cancel: Effect.fnUntraced(function* (projectId) {
      return yield* locked(cancel(projectId));
    }),
    retry: Effect.fnUntraced(function* (projectId, bind) {
      return yield* locked(retry(projectId, bind));
    }),
    discard: Effect.fnUntraced(function* (projectId) {
      return yield* locked(discard(projectId));
    }),
    get,
    awaitCloned,
    stream,
  });
});

const isSourceControlRepositoryError = Schema.is(SourceControlRepositoryError);

/**
 * Every dispatch transport (WebSocket, HTTP) runs this before normalizing so no
 * client can start a thread on an empty tree, and no attachment copies are made
 * for a command that is about to be refused.
 */
export const rejectCommandsDuringClone = Effect.fn("ProjectCloneTracker.rejectCommandsDuringClone")(
  function* (
    tracker: ProjectCloneTracker["Service"],
    command: {
      readonly type: string;
      readonly projectId?: ProjectId;
      readonly bootstrap?: unknown;
    },
  ): Effect.fn.Return<void, OrchestrationDispatchCommandError> {
    const projectId =
      command.type === "thread.create"
        ? (command.projectId ?? null)
        : command.type === "thread.turn.start"
          ? bootstrapProjectId(command.bootstrap)
          : null;
    if (projectId === null) return;
    const clone = yield* tracker.get(projectId);
    if (clone === null || clone.phase === "done") return;
    return yield* new OrchestrationDispatchCommandError({
      message:
        clone.phase === "running"
          ? "The repository is still being cloned."
          : "The repository was not cloned. Retry the clone first.",
    });
  },
);

function bootstrapProjectId(bootstrap: unknown): ProjectId | null {
  if (typeof bootstrap !== "object" || bootstrap === null) return null;
  const createThread = (bootstrap as { createThread?: { projectId?: ProjectId } }).createThread;
  return createThread?.projectId ?? null;
}

function describeCloneFailure(
  cause: Cause.Cause<unknown>,
): readonly [string, SourceControlRepositoryError["reason"]] {
  const error = Cause.squash(cause);
  if (isSourceControlRepositoryError(error)) return [error.detail, error.reason];
  return [
    error instanceof Error && error.message.trim().length > 0
      ? error.message
      : "The repository could not be cloned.",
    undefined,
  ];
}

export const layer = Layer.effect(ProjectCloneTracker, make);
