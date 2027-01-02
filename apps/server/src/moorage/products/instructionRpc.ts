import {
  type MoorageInstructionsDecideInput,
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

import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import * as ThreadInstructions from "../instructions/ThreadInstructions.ts";
import { makeThreadPlace } from "../instructions/threadPlace.ts";
import { makeIsMainServer, makeOnMainServer } from "../mainServer/MainServerChoice.ts";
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
  const threadPlace = yield* makeThreadPlace;
  const isMain = yield* makeIsMainServer;
  const onMain = yield* makeOnMainServer;
  const withStore = <A, E, R>(
    use: (service: InstructionStore.InstructionStore["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    onMain(store).pipe(
      Effect.mapError((operation) => new MoorageProductsUnavailableError({ operation })),
      Effect.flatMap(use),
    );

  const nothing = {
    received: [],
    at: null,
    forked: false,
    next: null,
  } satisfies Omit<MoorageThreadInstructions, "kept">;
  const ofThread = Effect.fn("moorage.instructions.ofThread")(
    function* ({ threadId }: MoorageInstructionsOfThreadInput) {
      const keeps = yield* isMain;
      if (Option.isNone(threadInstructions)) return { ...nothing, kept: keeps, unreadable: true };
      const place = yield* threadPlace(threadId);
      if (place === null) return { ...nothing, kept: true };
      const found = yield* threadInstructions.value.ofThread(place);
      return { ...found, kept: found.kept || keeps };
    },
    Effect.mapError((cause) => new MoorageProductsUnavailableError({ operation: "read", cause })),
  );

  let lastRevision = 0;
  const nextRevision = Effect.map(Clock.currentTimeMillis, (now) => {
    lastRevision = Math.max(lastRevision + 1, now);
    return { revision: lastRevision };
  });
  const told: Stream.Stream<void> = Option.match(threadInstructions, {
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
          Stream.merge(told, copyChanges),
        ),
        Stream.never,
      ).pipe(Stream.mapEffect(() => nextRevision)),
    [WS_METHODS.moorageInstructionsGet]: (input: MoorageInstructionsGetInput) =>
      withStore((service) => service.get(input.owner)),
    [WS_METHODS.moorageInstructionsVersion]: (input: MoorageInstructionsVersionInput) =>
      withStore((service) => service.version(input)),
    [WS_METHODS.moorageInstructionsSave]: (input: MoorageInstructionsSaveInput) =>
      withStore((service) => service.save(input, PERSON)),
    [WS_METHODS.moorageInstructionsWaiting]: () => withStore((service) => service.waiting),
    [WS_METHODS.moorageInstructionsDecide]: (input: MoorageInstructionsDecideInput) =>
      withStore((service) => service.decide(input)),
  };
});
