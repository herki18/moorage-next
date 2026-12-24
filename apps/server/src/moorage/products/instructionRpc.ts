import {
  type MoorageInstructionsGetInput,
  type MoorageInstructionsOfThreadInput,
  type MoorageInstructionsSaveInput,
  type MoorageInstructionsVersionInput,
  type MoorageThreadInstructions,
} from "@t3tools/contracts/moorageInstructions";
import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import * as ThreadInstructions from "../instructions/ThreadInstructions.ts";
import { keepsProducts } from "./home.ts";
import * as InstructionStore from "./InstructionStore.ts";

/** A call over the app's connection is the server's own person. */
const PERSON: MoorageWorkActor = { type: "person", name: null };

/** The handlers of `moorage.instructions.*`. They answer also where the storage is not open. */
export const makeInstructionRpcHandlers = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(InstructionStore.InstructionStore);
  const threadInstructions = yield* Effect.serviceOption(ThreadInstructions.ThreadInstructions);
  const copyChanges = Option.match(yield* Effect.serviceOption(ReceivedCopies.ReceivedCopies), {
    onNone: () => Stream.empty,
    onSome: ({ changes }) => changes,
  });
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  const missing = new MoorageProductsUnavailableError({
    operation: (yield* keepsProducts) ? "open" : "elsewhere",
  });
  const withStore = <A, E, R>(
    use: (service: InstructionStore.InstructionStore["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Option.match(store, {
      onNone: (): Effect.Effect<A, E | MoorageProductsUnavailableError, R> => Effect.fail(missing),
      onSome: use,
    });

  const none: MoorageThreadInstructions = {
    kept: false,
    unreadable: true,
    received: [],
    at: null,
    next: null,
  };
  /** Where RuntimePolicy looks for the thread's next turn. */
  const ofThread = Effect.fn("moorage.instructions.ofThread")(
    function* ({ threadId }: MoorageInstructionsOfThreadInput) {
      if (Option.isNone(threadInstructions)) return none;
      const thread = yield* threads.getThreadShell(threadId);
      if (thread === null) return none;
      const root =
        thread.worktreePath ??
        Option.getOrUndefined(yield* projects.get(thread.projectId))?.workspaceRoot;
      const { folders } = yield* workspaceFolders
        .forThread({ projectId: thread.projectId, worktreePath: thread.worktreePath })
        .pipe(Effect.orElseSucceed(() => ({ folders: [] })));
      return yield* threadInstructions.value.ofThread({
        threadId,
        forkedFrom: ThreadInstructions.forkedFrom(thread),
        folders: [...(root === undefined ? [] : [root]), ...folders.map(({ path }) => path)],
      });
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not read a thread's instructions.", { cause }).pipe(Effect.as(none)),
    ),
  );

  return {
    [WS_METHODS.moorageInstructionsOfThread]: ofThread,
    // Without a store only a copy changes. An error would make an app that shows a thread ask on.
    [WS_METHODS.moorageInstructionsSubscribe]: () =>
      Option.match(store, {
        onNone: () =>
          Stream.concat(Stream.merge(Stream.make(undefined), copyChanges), Stream.never).pipe(
            Stream.mapEffect(() => Clock.currentTimeMillis),
            Stream.map((revision) => ({ revision })),
          ),
        onSome: (service) => service.changes,
      }),
    [WS_METHODS.moorageInstructionsGet]: (input: MoorageInstructionsGetInput) =>
      withStore((service) => service.get(input.owner)),
    [WS_METHODS.moorageInstructionsVersion]: (input: MoorageInstructionsVersionInput) =>
      withStore((service) => service.version(input)),
    [WS_METHODS.moorageInstructionsSave]: (input: MoorageInstructionsSaveInput) =>
      withStore((service) => service.save(input, PERSON)),
  };
});
