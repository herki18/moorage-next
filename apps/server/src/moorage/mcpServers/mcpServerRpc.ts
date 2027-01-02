import type {
  MoorageMcpGetInput,
  MoorageMcpHere,
  MoorageMcpPutBackInput,
  MoorageMcpRemoveInput,
  MoorageMcpSaveInput,
  MoorageMcpSetKeyInput,
  MoorageMcpSwitchInput,
} from "@t3tools/contracts/moorageMcpServers";
import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { keepsProducts } from "../products/home.ts";
import * as McpServerStore from "./McpServerStore.ts";
import * as ProjectMcpServers from "./ProjectMcpServers.ts";

/** A call over the app's connection is the server's own person. */
const PERSON: MoorageWorkActor = { type: "person", name: null };

/** The handlers of `moorage.mcp.*`. They answer also where the storage is not open. */
export const makeMcpServerRpcHandlers = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(McpServerStore.McpServerStore);
  const here = yield* Effect.serviceOption(ProjectMcpServers.ProjectMcpServers);
  const missing = new MoorageProductsUnavailableError({
    operation: (yield* keepsProducts) ? "open" : "elsewhere",
  });
  const withStore = <A, E, R>(
    use: (service: McpServerStore.McpServerStore["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Option.match(store, {
      onNone: (): Effect.Effect<A, E | MoorageProductsUnavailableError, R> => Effect.fail(missing),
      onSome: use,
    });
  const onThisComputer = <E, R>(
    use: (
      service: ProjectMcpServers.ProjectMcpServers["Service"],
    ) => Effect.Effect<MoorageMcpHere, E, R>,
  ) =>
    Option.match(here, {
      onNone: (): Effect.Effect<MoorageMcpHere, E | MoorageProductsUnavailableError, R> =>
        Effect.fail(missing),
      onSome: use,
    });

  let lastRevision = 0;
  const nextRevision = Effect.map(Clock.currentTimeMillis, (now) => {
    lastRevision = Math.max(lastRevision + 1, now);
    return { revision: lastRevision };
  });

  return {
    [WS_METHODS.moorageMcpSubscribe]: () =>
      Stream.concat(
        // What this computer does with them changes with every server, so its events hold the store's.
        Option.match(here, {
          onNone: () =>
            Option.match(store, {
              onNone: () => Stream.make(undefined),
              onSome: ({ changes }) => changes,
            }),
          onSome: ({ changes }) => changes,
        }),
        Stream.never,
      ).pipe(Stream.mapEffect(() => nextRevision)),
    [WS_METHODS.moorageMcpGet]: (input: MoorageMcpGetInput) =>
      withStore((service) => service.get(input)),
    [WS_METHODS.moorageMcpSave]: (input: MoorageMcpSaveInput) =>
      withStore((service) => service.save(input, PERSON)),
    [WS_METHODS.moorageMcpRemove]: (input: MoorageMcpRemoveInput) =>
      withStore((service) => service.remove(input)),
    [WS_METHODS.moorageMcpSwitch]: (input: MoorageMcpSwitchInput) =>
      withStore((service) => service.switch(input)),
    [WS_METHODS.moorageMcpHere]: () => onThisComputer((service) => service.here),
    [WS_METHODS.moorageMcpSetKey]: (input: MoorageMcpSetKeyInput) =>
      onThisComputer((service) => service.setKey(input)),
    [WS_METHODS.moorageMcpPutBack]: (input: MoorageMcpPutBackInput) =>
      onThisComputer((service) => service.putBack(input)),
  };
});
