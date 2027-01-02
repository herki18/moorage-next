import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../../config.ts";

/**
 * Whether a server that has not saved which one is the main server starts as its own: a Linux server
 * that runs on its own does, and one inside a desktop app, or on Windows or a Mac, does not.
 * `T3CODE_MOORAGE_PRODUCTS` (true or false) says otherwise. Only `MainServerChoice` may ask, once:
 * from then on the saved answer counts.
 */
export const keepsListsAtFirst = Effect.gen(function* () {
  const told = yield* Config.Boolean("T3CODE_MOORAGE_PRODUCTS").pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<boolean>()),
  );
  if (Option.isSome(told)) return told.value;
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig));
  return config?.mode !== "desktop" && (yield* HostProcess.Platform) === "linux";
});

/** A dev version, run from source by the dev runner: its example Projects show made-up Work. */
export const showsExampleWork = Effect.map(
  ServerConfig.ServerConfig,
  ({ devUrl }) => devUrl !== undefined,
);
