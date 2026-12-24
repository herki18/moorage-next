import type * as Effect from "effect/Effect";

import {
  INSTRUCTIONS_COPY,
  decodeInstructionsCopy,
} from "../instructions/instructionCopyFormat.ts";

/**
 * The kinds a server that keeps no Products uses, and so takes, each with what reads its text. Its
 * descriptor lists them, and a kind that is not here is never sent to it. A text its reader fails on
 * is refused, and the server that sent it says that this one needs a newer version.
 */
export const RECEIVED_COPIES: ReadonlyMap<
  string,
  (body: string) => Effect.Effect<unknown, { readonly _tag: string }>
> = new Map([[INSTRUCTIONS_COPY, decodeInstructionsCopy]]);
