import {
  MoorageFreshFolderError,
  type MoorageFreshFolderInspectInput,
  type MoorageFreshFoldersListInput,
  type MoorageFreshFolderStartAnywayInput,
} from "@t3tools/contracts/moorageFreshFolders";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as StorageCleanup from "../../storageCleanup.ts";
import * as FreshFolders from "./FreshFolders.ts";

/** The handlers of `moorage.freshFolders.*`. Every computer answers for its own folders. */
export const makeFreshFolderRpcHandlers = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(FreshFolders.FreshFolders);
  const { checks } = yield* StorageCleanup.StorageCleanup;
  const use = <A, E>(
    run: (freshFolders: FreshFolders.FreshFolders["Service"]) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | MoorageFreshFolderError> =>
    Option.match(service, {
      onNone: () =>
        Effect.fail(new MoorageFreshFolderError({ detail: "This server makes no fresh folders." })),
      onSome: run,
    });
  return {
    [WS_METHODS.moorageFreshFoldersList]: (input: MoorageFreshFoldersListInput) =>
      use((freshFolders) => freshFolders.list(input.projectId, checks)),
    [WS_METHODS.moorageFreshFoldersInspect]: (input: MoorageFreshFolderInspectInput) =>
      use((freshFolders) => freshFolders.inspect(input.path, checks)),
    [WS_METHODS.moorageFreshFoldersStartAnyway]: (input: MoorageFreshFolderStartAnywayInput) =>
      use((freshFolders) => freshFolders.startAnyway(input.threadId)),
  };
});
