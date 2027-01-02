import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { instructionCopySource } from "../instructions/instructionCopy.ts";
import { mcpServerCopySource } from "../mcpServers/GivenServers.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import { keepsProducts } from "../products/home.ts";
import { skillCopySource } from "../skills/skillCopy.ts";
import * as CopySender from "./CopySender.ts";
import * as ReceivedCopies from "./ReceivedCopies.ts";

const withoutIt = Layer.catchCause((cause) =>
  Layer.effectDiscard(
    Effect.logError("Copies between linked servers are off until the next start", { cause }),
  ),
);

/** `ReceivedCopies`, on a server that keeps no Products. */
export const layerReceived = Layer.unwrap(
  Effect.map(keepsProducts, (keeps) =>
    keeps ? Layer.empty : ReceivedCopies.layer.pipe(Layer.provide(MoorageDatabase.layer)),
  ),
).pipe(withoutIt);

/** `CopySender`, on the server that keeps Products. A feature adds its source here. */
export const layerSender = Layer.unwrap(
  Effect.map(keepsProducts, (keeps) =>
    keeps
      ? Layer.effect(
          CopySender.CopySender,
          Effect.gen(function* () {
            const { sender } = yield* CopySender.make([
              ...(yield* instructionCopySource),
              ...(yield* skillCopySource),
              ...(yield* mcpServerCopySource),
            ]);
            return sender;
          }),
        ).pipe(Layer.provide(MoorageDatabase.layer))
      : Layer.empty,
  ),
).pipe(withoutIt);
