import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageMainFolderInput,
  MoorageThreadFolderError,
  type MoorageThreadFolderInspectInput,
  type MoorageThreadFolderStartAnywayInput,
} from "@t3tools/contracts/moorageThreadFolders";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { assertCheckoutIdle } from "../../git/sharedCheckoutGuard.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as StorageCleanup from "../../storageCleanup.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import { putMainFolderBack, readMainFolder } from "./mainFolder.ts";
import * as ThreadFolders from "./ThreadFolders.ts";

/** The handlers of `moorage.threadFolders.*`. Every computer answers for its own folders. */
export const makeThreadFolderRpcHandlers = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(ThreadFolders.ThreadFolders);
  const { checks } = yield* StorageCleanup.StorageCleanup;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const vcsStatus = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const context = yield* Effect.context<
    | Effect.Services<ReturnType<typeof assertCheckoutIdle>>
    | Effect.Services<ReturnType<typeof putMainFolderBack>>
  >();
  const use = <A>(
    run: (threadFolders: ThreadFolders.ThreadFolders["Service"]) => Effect.Effect<A>,
  ): Effect.Effect<A, MoorageThreadFolderError> =>
    Option.match(service, {
      onNone: () =>
        Effect.fail(new MoorageThreadFolderError({ detail: "This server keeps no worktrees." })),
      onSome: run,
    });
  /** Git runs only in a folder that is one of this computer's projects. */
  const folderOf = Effect.fn("ThreadFolders.folderOf")(function* (projectId: ProjectId) {
    const project = yield* projects.get(projectId).pipe(Effect.orDie);
    return Option.isNone(project)
      ? yield* new MoorageThreadFolderError({ detail: "This computer has no such project." })
      : project.value.workspaceRoot;
  });
  const putBack = Effect.fn("ThreadFolders.putBack")(function* (input: MoorageMainFolderInput) {
    const folder = yield* folderOf(input.projectId);
    return yield* putMainFolderBack({
      folder,
      branch: input.branch,
      checks,
      idle: assertCheckoutIdle("MainFolder.putBack", folder).pipe(Effect.provideContext(context)),
    }).pipe(Effect.ensuring(vcsStatus.refreshAfterCheckout(folder)));
  });
  return {
    [WS_METHODS.moorageThreadFoldersInspect]: (input: MoorageThreadFolderInspectInput) =>
      use((threadFolders) => threadFolders.inspect(input.path, checks)),
    [WS_METHODS.moorageThreadFoldersStartAnyway]: (input: MoorageThreadFolderStartAnywayInput) =>
      use((threadFolders) => threadFolders.startAnyway(input.threadId)),
    [WS_METHODS.moorageThreadFoldersMain]: (input: MoorageMainFolderInput) =>
      folderOf(input.projectId).pipe(
        Effect.flatMap((folder) => readMainFolder(folder, input.branch)),
        Effect.provideContext(context),
      ),
    [WS_METHODS.moorageThreadFoldersPutBack]: (input: MoorageMainFolderInput) =>
      putBack(input).pipe(Effect.provideContext(context)),
  };
});
