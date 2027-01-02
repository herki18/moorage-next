import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as MainServerChoice from "./MainServerChoice.ts";

/** What a server starts as when it has saved nothing: the main one, or one that knows none yet. */
export const layerStartsAs = (main: boolean) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_MOORAGE_PRODUCTS: String(main) } }));

/** The choice of such a server, in the `MoorageDatabase` it is given. */
export const layerChoiceIn = (main: boolean, environmentId = EnvironmentId.make("here")) =>
  MainServerChoice.layerStored.pipe(
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provide(layerStartsAs(main)),
  );

/** With storage of its own. */
export const layerChoice = (main: boolean, environmentId?: EnvironmentId) =>
  layerChoiceIn(main, environmentId).pipe(Layer.provide(MoorageDatabase.layerMemory), Layer.fresh);
