import { CommandId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type CheckoutSetupRequest,
  codeFolderBelow,
  codeFolderSetting,
} from "@t3tools/contracts/moorageCheckout";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import type { Project } from "@t3tools/contracts/project";
import type { ProjectCloneSnapshot, ProjectCloneStartInput } from "@t3tools/contracts/projectClone";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { cloneUrlRepositoryPath } from "@t3tools/shared/cloneUrl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isAbsolutePath, isExplicitRelativePath } from "@t3tools/shared/path";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import * as ProjectMcpServers from "../mcpServers/ProjectMcpServers.ts";
import * as CheckoutSetup from "./CheckoutSetup.ts";
import { repositoryKey, repositoryRemote } from "./repository.ts";

/**
 * Who a clone's setup runs and is saved as: the app session or agent that started or retried it.
 * The Get the code button and agents both clone through here, so a clone is the same either way.
 */
export interface CloneStarter {
  /** May run the setup command in the checkout, for a clone that asks for that. */
  readonly runsCommands: boolean;
  /** May save the setup as the checkout's script for new worktrees. */
  readonly savesSetup: boolean;
  /** Asked again right before setup is run or saved, since that comes after the clone. */
  readonly stillAllowed: Effect.Effect<boolean>;
}

/** What a clone does once git is done, as `starter` may. */
export const cloneHooks = Effect.fn("CheckoutClone.hooks")(function* (
  setup: CheckoutSetupRequest | undefined,
  starter: CloneStarter,
) {
  const projects = yield* ProjectService.ProjectService;
  const checkoutSetup = yield* CheckoutSetup.CheckoutSetup;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const vcsStatus = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const random = yield* SecureRandom.SecureRandom;
  const mcpServers = yield* Effect.serviceOption(ProjectMcpServers.ProjectMcpServers);

  const giveWorktreeSetup = Effect.fn("CheckoutClone.giveWorktreeSetup")(function* (
    project: Project,
    command: string | null,
  ) {
    if (!starter.savesSetup) return;
    const scripts = yield* checkoutSetup.worktreeScripts({
      checkoutPath: project.workspaceRoot,
      scripts: resolveProjectScripts(yield* serverSettings.getSettings, project),
      command,
    });
    if (scripts === null || !(yield* starter.stillAllowed)) return;
    yield* projects.update({
      commandId: CommandId.make(`moorage-worktree-setup:${yield* random.uuidV4()}`),
      projectId: project.id,
      scripts,
    });
  });

  return {
    onCloned: (clone) =>
      projects.finishClone(clone).pipe(
        // Only a Moorage Project's clone asks for setup; its worktrees then run it.
        Effect.tap((project) =>
          setup
            ? giveWorktreeSetup(project, setup.command ?? null).pipe(
                Effect.ignoreCause({ log: true }),
              )
            : Effect.void,
        ),
        // The folder had no repository until now, and a thread that waits for it starts right after.
        Effect.tap(() =>
          Option.isSome(mcpServers)
            ? mcpServers.value.here.pipe(Effect.ignoreCause({ log: true }))
            : Effect.void,
        ),
        Effect.flatMap((project) =>
          vcsStatus
            .refreshStatus(project.workspaceRoot)
            .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid),
        ),
        Effect.ignoreCause({ log: true }),
      ),
    // A clone's setup is the repository's own code: it runs only for a starter that may run
    // commands, asked again right before the command is written.
    runSetup: (checkout) =>
      checkoutSetup.start({
        projectId: checkout.projectId,
        checkoutPath: checkout.workspaceRoot,
        command: checkout.command,
        onOutputLine: checkout.onOutputLine,
        canWriteCommand: starter.runsCommands ? starter.stillAllowed : Effect.succeed(false),
      }),
  } satisfies ProjectCloneTracker.RetryHooks;
});

/** Starts a clone into a new T3 Code project, tracked so every app shows it. */
export const start = Effect.fn("CheckoutClone.start")(function* (
  input: ProjectCloneStartInput,
  starter: CloneStarter,
) {
  const projects = yield* ProjectService.ProjectService;
  const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const giveWorkspace = Effect.fn("CheckoutClone.giveWorkspace")(
    function* (projectId: ProjectId) {
      if (input.defaultThreadEnvMode === undefined) return;
      if ((yield* serverSettings.getSettings).defaultThreadEnvMode !== null) return;
      yield* projects.update({
        commandId: CommandId.make(`project-clone-workspace:${projectId}`),
        projectId,
        defaultThreadEnvMode: input.defaultThreadEnvMode,
      });
    },
    Effect.ignoreCause({ log: true }),
  );
  return yield* tracker.start(input, {
    ...(yield* cloneHooks(input.setup, starter)),
    createProject: (project) =>
      projects
        .create({
          commandId: CommandId.make(`project-clone-create:${project.projectId}`),
          projectId: project.projectId,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          createWorkspaceRootIfMissing: true,
        })
        .pipe(
          Effect.andThen(giveWorkspace(project.projectId)),
          Effect.mapError((cause) =>
            cause._tag === "ProjectConflictError"
              ? cause
              : new OrchestrationDispatchCommandError({
                  message: "Failed to create clone project.",
                  cause,
                }),
          ),
        ),
  });
});

/** A retry asked for the setup of a clone, which this session may not save. */
class CloneSetupRefused extends Schema.TaggedError<CloneSetupRefused>()("CloneSetupRefused", {}) {
  override get message(): string {
    return "This session may not save the setup the clone asked for.";
  }
}

/**
 * Tries again the clone a thread waits for, when a restart or an error ended it: a thread's own Try
 * again would otherwise wait for a clone nobody runs. One a person cancelled stays cancelled.
 */
export const resumeForThread = Effect.fn("CheckoutClone.resumeForThread")(
  function* (threadId: ThreadId, starter: CloneStarter) {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
    const thread = yield* threads.getThreadShell(threadId);
    if (thread === null || (yield* tracker.get(thread.projectId))?.phase !== "failed") return;
    const services = yield* Effect.context<Effect.Services<ReturnType<typeof cloneHooks>>>();
    yield* tracker.retry(thread.projectId, (setup) =>
      setup !== undefined && !starter.savesSetup
        ? Effect.fail(new CloneSetupRefused())
        : cloneHooks(setup, starter).pipe(Effect.provide(services)),
    );
  },
  // The clone's own banner says why it failed and offers the same.
  Effect.ignoreCause({ log: true }),
);

/** What a computer needs of a Project to get its code: what Get the code reads of it. */
export interface ProjectCode {
  readonly name: string;
  readonly repository: string;
  readonly branch: string;
  readonly setup: string;
}

/**
 * Where a Project's code goes on this computer: its code folder, then `<host>/<owner>/<name>` or
 * `<name>` as the computer is set, as `codeFolderDestination` decides it in the apps. Null when
 * the repository names no folder to clone into.
 */
const destinationOf = Effect.fn("CheckoutClone.destinationOf")(function* (repository: string) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  const { folder, hostFolders } = codeFolderSetting(settings);
  const below =
    repositoryKey(repository) === null
      ? null
      : codeFolderBelow(cloneUrlRepositoryPath(repositoryRemote(repository)), hostFolders);
  if (below === null) return null;
  // A bare relative folder such as `Desktop/dev` is under home, as the apps read it.
  const anchored =
    folder === "~" ||
    folder.startsWith("~/") ||
    isAbsolutePath(folder) ||
    isExplicitRelativePath(folder);
  return path.join(
    path.resolve(expandHomePath(anchored ? folder : `~/${folder}`, home)),
    ...below.split("/"),
  );
});

/**
 * Gets a Project's code onto this computer the way Get the code does: its repository on its
 * branch in the code folder, with its setup kept for new worktrees, which run it. A clone of it
 * already running here is joined, as the apps join one, instead of refused as in progress.
 */
export const cloneProject = Effect.fn("CheckoutClone.cloneProject")(function* (
  project: ProjectCode,
  starter: CloneStarter,
) {
  const destinationPath = yield* destinationOf(project.repository);
  if (destinationPath === null)
    return yield* new OrchestrationDispatchCommandError({
      message: `${project.repository || "The Project's repository"} names no repository to clone.`,
    });
  const key = repositoryKey(project.repository);
  const clones = yield* Stream.runHead((yield* ProjectCloneTracker.ProjectCloneTracker).stream);
  const running = Option.getOrElse(clones, () => []).find(
    (clone) =>
      // By repository only: without host folders two repositories can share a folder name.
      clone.phase === "running" && repositoryKey(clone.repository?.url ?? clone.remoteUrl) === key,
  );
  if (running !== undefined) return { projectId: running.projectId, cwd: running.destinationPath };
  const setup = project.setup.trim();
  const branch = project.branch.trim();
  const started = yield* start(
    {
      projectId: ProjectId.make(yield* (yield* SecureRandom.SecureRandom).uuidV4()),
      title: project.name,
      createdAt: DateTime.formatIso(yield* DateTime.now),
      remoteUrl: repositoryRemote(project.repository),
      destinationPath,
      ...(branch ? { branch } : {}),
      defaultThreadEnvMode: "worktree",
      ...(starter.savesSetup
        ? { setup: { ...(setup ? { command: setup } : {}), inCheckout: false } }
        : {}),
    },
    starter,
  );
  return { projectId: started.projectId, cwd: started.cwd };
});

/**
 * The clone once it ended, or still running after `within`. Null when it is no longer tracked,
 * which a finished clone is shortly after.
 */
export const awaitEnd = Effect.fn("CheckoutClone.awaitEnd")(function* (
  projectId: ProjectId,
  within: Duration.Input,
) {
  const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
  const ended = yield* tracker.stream.pipe(
    Stream.map((clones) => clones.find((clone) => clone.projectId === projectId) ?? null),
    Stream.filter((clone) => clone === null || clone.phase !== "running"),
    Stream.runHead,
    Effect.timeoutOption(within),
  );
  return Option.isSome(ended)
    ? Option.getOrNull(ended.value)
    : ((yield* tracker.get(projectId)) satisfies ProjectCloneSnapshot | null);
});
