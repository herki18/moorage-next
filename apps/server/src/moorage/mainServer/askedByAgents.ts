import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as MainServerChoice from "./MainServerChoice.ts";

/** Tells a signed-in app whose Work Items the agents here use. Unset on the main server itself. */
export const makeWithAskedServer = Effect.map(
  Effect.serviceOption(MainServerChoice.MainServerChoice),
  (choice) =>
    Effect.fnUntraced(function* (descriptor: ExecutionEnvironmentDescriptor) {
      const main = Option.isNone(choice) ? null : (yield* choice.value.current).main;
      return main === null
        ? descriptor
        : {
            ...descriptor,
            capabilities: { ...descriptor.capabilities, moorageAsks: main.environmentId },
          };
    }),
);
