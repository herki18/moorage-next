import { type AuthEnvironmentScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type {
  TurnsPageInput,
  TurnsSetLimitInput,
  TurnsSetOffInput,
  TurnsStopInput,
} from "@t3tools/contracts/moorageTurns";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";

import * as Turns from "./Turns.ts";

/** The handlers of `moorage.turns.*` for a connection with these permissions. */
export const makeTurnRpcHandlers = Effect.fnUntraced(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) {
  const turns = yield* Turns.Turns;
  return {
    [WS_METHODS.moorageTurnsCounts]: () => turns.counts,
    [WS_METHODS.moorageTurnsPage]: ({ takesChanges = false }: TurnsPageInput) =>
      turns.page({ showsCommands: scopes.includes(AuthSettingsWriteScope), takesChanges }),
    [WS_METHODS.moorageTurnsStop]: (input: TurnsStopInput) => turns.stop(input),
    [WS_METHODS.moorageTurnsSetOff]: (input: TurnsSetOffInput) => turns.setOff(input),
    [WS_METHODS.moorageTurnsSetLimit]: (input: TurnsSetLimitInput) => turns.setLimit(input),
  };
});
