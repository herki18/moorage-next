import {
  type MoorageInstructionsGetInput,
  type MoorageInstructionsOfThreadInput,
  type MoorageInstructionsSaveInput,
  type MoorageInstructionsVersionInput,
  type MoorageThreadInstructions,
} from "@t3tools/contracts/moorageInstructions";
import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as ThreadInstructions from "../instructions/ThreadInstructions.ts";
import { keepsProducts } from "./home.ts";
import * as InstructionStore from "./InstructionStore.ts";

/** A call over the app's connection is the server's own person. */
const PERSON: MoorageWorkActor = { type: "person", name: null };

/** The handlers of `moorage.instructions.*`. They answer also where the storage is not open. */
export const makeInstructionRpcHandlers = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(InstructionStore.InstructionStore);
  const threadInstructions = yield* Effect.serviceOption(ThreadInstructions.ThreadInstructions);
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  const keeps = yield* keepsProducts;
  const missing = new MoorageProductsUnavailableError({ operation: keeps ? "open" : "elsewhere" });
  const withStore = <A, E, R>(
    use: (service: InstructionStore.InstructionStore["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Option.match(store, {
      onNone: (): Effect.Effect<A, E | MoorageProductsUnavailableError, R> => Effect.fail(missing),
      onSome: use,
    });

  const nothing: MoorageThreadInstructions = {
    kept: keeps,
    received: [],
    at: null,
    forked: false,
    next: null,
  };
  /** Where RuntimePolicy looks for the thread's next turn. */
  const ofThread = Effect.fn("moorage.instructions.ofThread")(
    function* ({ threadId }: MoorageInstructionsOfThreadInput) {
      if (Option.isNone(threadInstructions)) return nothing;
      const thread = yield* threads.getThreadShell(threadId);
      // A provider starts its own subagents, so nobody sends them a next message.
      if (thread === null || isProviderNativeSubagentThread(thread))
        return { ...nothing, kept: true };
      const root =
        thread.worktreePath ??
        Option.getOrUndefined(yield* projects.get(thread.projectId))?.workspaceRoot;
      const { folders } = yield* workspaceFolders
        .forThread({ projectId: thread.projectId, worktreePath: thread.worktreePath })
        .pipe(Effect.orElseSucceed(() => ({ folders: [] })));
      const found = yield* threadInstructions.value.ofThread({
        threadId,
        forkedFrom: ThreadInstructions.forkedFrom(thread),
        folders: [...(root === undefined ? [] : [root]), ...folders.map(({ path }) => path)],
      });
      return { ...found, kept: found.kept || keeps };
    },
    Effect.mapError((cause) => new MoorageProductsUnavailableError({ operation: "read", cause })),
  );

  let lastRevision = 0;
  const nextRevision = Effect.map(Clock.currentTimeMillis, (now) => {
    lastRevision = Math.max(lastRevision + 1, now);
    return { revision: lastRevision };
  });
  const told = Option.match(threadInstructions, {
    onNone: () => Stream.empty,
    onSome: ({ changes }) => changes,
  });

  return {
    [WS_METHODS.moorageInstructionsOfThread]: ofThread,
    // It goes on without a store: an error would make an app that shows a thread ask on and on.
    [WS_METHODS.moorageInstructionsSubscribe]: () =>
      Stream.concat(
        Stream.merge(
          Option.match(store, {
            onNone: () => Stream.make(undefined),
            onSome: ({ changes }) => changes,
          }),
          told,
        ),
        Stream.never,
      ).pipe(Stream.mapEffect(() => nextRevision)),
    [WS_METHODS.moorageInstructionsGet]: (input: MoorageInstructionsGetInput) =>
      withStore((service) => service.get(input.owner)),
    [WS_METHODS.moorageInstructionsVersion]: (input: MoorageInstructionsVersionInput) =>
      withStore((service) => service.version(input)),
    [WS_METHODS.moorageInstructionsSave]: (input: MoorageInstructionsSaveInput) =>
      withStore((service) => service.save(input, PERSON)),
  };
});
