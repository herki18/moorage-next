import type * as Effect from "effect/Effect";

import {
  INSTRUCTIONS_COPY,
  decodeInstructionsCopy,
} from "../instructions/instructionCopyFormat.ts";
import { decodeMcpServersCopy, MCP_SERVERS_COPY } from "../mcpServers/mcpServerCopyFormat.ts";
import { SKILLS_COPY, skillsCopyReader } from "../skills/skillCopyFormat.ts";

interface Tagged {
  readonly _tag: string;
}

/** Decides whether threads here could use a copy, before it takes the place of the one in use. */
export interface CopyReader {
  readonly read: (body: string) => Effect.Effect<unknown, Tagged>;
  /** For a kind with blobs, once all are here. */
  readonly checkBlobs?: (copy: {
    readonly body: string;
    /** The blobs the copy came with: only these are kept for it. */
    readonly named: ReadonlySet<string>;
    /** Those of the copy in use, which were checked with it. */
    readonly checked: ReadonlySet<string>;
    readonly blob: (digest: string) => Effect.Effect<Uint8Array, Tagged>;
  }) => Effect.Effect<void, Tagged>;
}

/**
 * The kinds a server that keeps no Products uses, and so takes. Its descriptor lists them, and a
 * kind that is not here is never sent to it. A copy its reader fails on is refused, and the server
 * that sent it says that this one needs a newer version.
 */
export const RECEIVED_COPIES: ReadonlyMap<string, CopyReader> = new Map<string, CopyReader>([
  [INSTRUCTIONS_COPY, { read: decodeInstructionsCopy }],
  [SKILLS_COPY, skillsCopyReader],
  [MCP_SERVERS_COPY, { read: decodeMcpServersCopy }],
]);
