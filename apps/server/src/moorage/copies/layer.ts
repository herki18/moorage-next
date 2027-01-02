import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { instructionCopySource } from "../instructions/instructionCopy.ts";
import { mcpServerCopySource } from "../mcpServers/GivenServers.ts";
import * as AnsweredRequests from "../mainServer/AnsweredRequests.ts";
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

/**
 * What the server that keeps Products has for the servers it is linked with: `CopySender`, where a
 * feature adds its source, and the requests it answered them.
 */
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
        ).pipe(Layer.merge(AnsweredRequests.layer), Layer.provide(MoorageDatabase.layer))
      : Layer.empty,
  ),
).pipe(withoutIt);
