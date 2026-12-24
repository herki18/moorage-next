import { type AuthEnvironmentScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type {
  StorageAskInput,
  StorageRemoveInput,
  StorageSetFolderInput,
} from "@t3tools/contracts/moorageStorage";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";

import * as Storage from "./Storage.ts";

/** The handlers of `moorage.storage.*` for a connection with these permissions. */
export const makeStorageRpcHandlers = Effect.fnUntraced(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) {
  const storage = yield* Storage.Storage;
  return {
    [WS_METHODS.moorageStoragePage]: ({ isBrief = false }: { readonly isBrief?: boolean }) =>
      storage.page({ showsFolders: scopes.includes(AuthSettingsWriteScope), isBrief }),
    [WS_METHODS.moorageStorageAsk]: (input: StorageAskInput) => storage.ask(input),
    [WS_METHODS.moorageStorageRemove]: (input: StorageRemoveInput) => storage.remove(input),
    [WS_METHODS.moorageStorageSetFolder]: (input: StorageSetFolderInput) =>
      storage.setFolder(input),
  };
});
