import * as Effect from "effect/Effect";

import { makeArtifactRpcHandlers } from "./artifacts/artifactRpc.ts";
import { makeProductRpcHandlers } from "./products/productRpc.ts";
import { makeSkillRpcHandlers } from "./skills/skillRpc.ts";
import { makeWorkRpcHandlers } from "./work/workRpc.ts";

/** Single entry point for every `moorage.*` RPC handler so `ws.ts` stays at one line. */
export const makeMoorageRpcHandlers = Effect.gen(function* () {
  return {
    ...(yield* makeArtifactRpcHandlers),
    ...(yield* makeProductRpcHandlers),
    ...(yield* makeWorkRpcHandlers),
    ...(yield* makeSkillRpcHandlers),
  };
});
