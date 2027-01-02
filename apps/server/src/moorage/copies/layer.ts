import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { instructionCopySource } from "../instructions/instructionCopy.ts";
import { mcpServerCopySource } from "../mcpServers/GivenServers.ts";
import * as AnsweredRequests from "../mainServer/AnsweredRequests.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import { skillCopySource } from "../skills/skillCopy.ts";
import * as CopySender from "./CopySender.ts";
import * as ReceivedCopies from "./ReceivedCopies.ts";

const withoutIt = Layer.catchCause((cause) =>
  Layer.effectDiscard(
    Effect.logError("Copies between linked servers are off until the next start", { cause }),
  ),
);

/** What the main server sent. Empty on that one, which can also stop being it while it runs. */
export const layerReceived = ReceivedCopies.layer.pipe(
  Layer.provide(MoorageDatabase.layer),
  withoutIt,
);

/**
 * What the main server has for the servers it is linked with: `CopySender`, where a feature adds its
 * source, and the requests it answered them.
 */
export const layerSender = Layer.effect(
  CopySender.CopySender,
  Effect.gen(function* () {
    const { sender } = yield* CopySender.make([
      ...(yield* instructionCopySource),
      ...(yield* skillCopySource),
      ...(yield* mcpServerCopySource),
    ]);
    return sender;
  }),
).pipe(Layer.merge(AnsweredRequests.layer), Layer.provide(MoorageDatabase.layer), withoutIt);
