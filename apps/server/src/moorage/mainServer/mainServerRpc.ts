import {
  type MoorageMainServerChooseInput,
  MoorageMainServerError,
  type MoorageMainServerState,
} from "@t3tools/contracts/moorageMainServer";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { makeClaims } from "./claims.ts";
import * as MainServerChoice from "./MainServerChoice.ts";

/** The handlers of `moorage.mainServer.*`. */
export const makeMainServerRpcHandlers = Effect.gen(function* () {
  const choice = yield* MainServerChoice.MainServerChoice;
  const claims = yield* makeClaims;
  const self = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;

  const state = Effect.gen(function* () {
    const { here, main, leftAlone } = yield* choice.current;
    const own = yield* claims.own;
    return {
      here,
      main: main === null ? null : { environmentId: main.environmentId, label: main.label },
      leftAlone,
      own: own === null ? null : own.has,
      others: here
        ? (yield* choice.others).map(({ environmentId, label, has }) => ({
            environmentId,
            label,
            has,
          }))
        : [],
    } satisfies MoorageMainServerState;
  }).pipe(Effect.withSpan("moorage.mainServer.state"));

  return {
    [WS_METHODS.moorageMainServerSubscribe]: () =>
      Stream.concat(Stream.make(undefined), choice.changes).pipe(Stream.mapEffect(() => state)),
    [WS_METHODS.moorageMainServerChoose]: Effect.fn("moorage.mainServer.choose")(function* ({
      environmentId,
    }: MoorageMainServerChooseInput) {
      const own = yield* claims.own;
      if (own === null) return yield* new MoorageMainServerError({ reason: "unavailable" });
      const others = yield* choice.others;
      if (environmentId === self) {
        yield* choice.take({ id: own.id, over: others.map(({ id }) => id) });
        return yield* state;
      }
      const main = others.find((other) => other.environmentId === environmentId);
      if (main === undefined || !(yield* choice.follow({ ...main, sessionId: "" }, own.id)))
        return yield* new MoorageMainServerError({ reason: "not-offered" });
      return yield* state;
    }),
  };
});
