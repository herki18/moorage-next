import {
  MoorageThreadFolderError,
  type MoorageThreadFolderInspectInput,
  type MoorageThreadFolderStartAnywayInput,
} from "@t3tools/contracts/moorageThreadFolders";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as StorageCleanup from "../../storageCleanup.ts";
import * as ThreadFolders from "./ThreadFolders.ts";

/** The handlers of `moorage.threadFolders.*`. Every computer answers for its own folders. */
export const makeThreadFolderRpcHandlers = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(ThreadFolders.ThreadFolders);
  const { checks } = yield* StorageCleanup.StorageCleanup;
  const use = <A>(
    run: (threadFolders: ThreadFolders.ThreadFolders["Service"]) => Effect.Effect<A>,
  ): Effect.Effect<A, MoorageThreadFolderError> =>
    Option.match(service, {
      onNone: () =>
        Effect.fail(new MoorageThreadFolderError({ detail: "This server keeps no worktrees." })),
      onSome: run,
    });
  return {
    [WS_METHODS.moorageThreadFoldersInspect]: (input: MoorageThreadFolderInspectInput) =>
      use((threadFolders) => threadFolders.inspect(input.path, checks)),
    [WS_METHODS.moorageThreadFoldersStartAnyway]: (input: MoorageThreadFolderStartAnywayInput) =>
      use((threadFolders) => threadFolders.startAnyway(input.threadId)),
  };
});
