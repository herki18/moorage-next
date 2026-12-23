import {
  type AuthEnvironmentScope,
  AuthSettingsWriteScope,
  type TurnsSetLimitInput,
  type TurnsSetOffInput,
  type TurnsStopInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Turns from "./Turns.ts";

/** The handlers of `moorage.turns.*` for a connection with these permissions. */
export const makeTurnRpcHandlers = Effect.fnUntraced(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) {
  const turns = yield* Turns.Turns;
  return {
    [WS_METHODS.moorageTurnsCounts]: () => turns.counts,
    [WS_METHODS.moorageTurnsPage]: () =>
      turns.page({ showsCommands: scopes.includes(AuthSettingsWriteScope) }),
    [WS_METHODS.moorageTurnsStop]: (input: TurnsStopInput) => turns.stop(input),
    [WS_METHODS.moorageTurnsSetOff]: (input: TurnsSetOffInput) => turns.setOff(input),
    [WS_METHODS.moorageTurnsSetLimit]: (input: TurnsSetLimitInput) => turns.setLimit(input),
  };
});
