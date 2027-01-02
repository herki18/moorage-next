import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { EnvironmentId, NonNegativeInt } from "./baseSchemas.ts";
import { MoorageChosenMainServer, MoorageMainServerClaim } from "./moorageMainServer.ts";
import { MoorageProductsUnavailableError } from "./moorageProducts.ts";

/**
 * Copies of what the server that keeps Products gives its threads, sent to the servers it links to
 * so theirs get the same. One copy per kind, such as `instructions`: a JSON text whose shape only
 * that kind's code knows, and the files it names, called blobs.
 */
export const MOORAGE_COPIES_WS_METHODS = {
  moorageCopiesSent: "moorage.copies.sent",
} as const;

/** A link's session posts here. A blob goes to this path, a slash and its digest. */
export const MOORAGE_COPIES_ROUTE = "/api/links/copies";
export const MOORAGE_COPY_BLOBS_ROUTE = `${MOORAGE_COPIES_ROUTE}/blobs`;

/** Of one copy's request: its text with the JSON escapes, and the digests of its blobs. */
export const MOORAGE_COPY_MAX_BYTES = 8 * 1024 * 1024;
/** Room for a skill's 5 MB of text whose every character needs an escape in JSON. */
export const MOORAGE_COPY_MAX_BLOB_BYTES = 11 * 1024 * 1024;
/** Far above what anyone keeps: one too many would stop the whole copy. */
export const MOORAGE_COPY_MAX_BLOBS = 10_000;

/** SHA-256 in lowercase hex. */
export const MoorageCopyDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export const MoorageCopyRequest = Schema.Struct({
  kind: Schema.String.check(Schema.isMaxLength(64)),
  /** Of the exact `body` text. */
  digest: MoorageCopyDigest,
  from: Schema.Struct({
    environmentId: EnvironmentId,
    label: Schema.String.check(Schema.isMaxLength(256)),
    /** Names the job of main server for good, whichever computer has it. Older servers send none. */
    mainServer: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
    /** What it says as the main server. Older servers send none. */
    claim: Schema.optionalKey(MoorageMainServerClaim),
  }),
  /** Left out to ask first whether it is needed. */
  body: Schema.optionalKey(Schema.String),
  /** Every blob `body` names. */
  blobs: Schema.optionalKey(
    Schema.Array(MoorageCopyDigest).check(Schema.isMaxLength(MOORAGE_COPY_MAX_BLOBS)),
  ),
});
export type MoorageCopyRequest = typeof MoorageCopyRequest.Type;

export const MoorageCopyAnswer = Schema.Union([
  /** This copy is the one in use there. */
  Schema.Struct({ status: Schema.Literal("current") }),
  /** Send it again with its `body`. */
  Schema.Struct({ status: Schema.Literal("send") }),
  /** Send these blobs, then the copy again. Until then the one from before stays in use. */
  Schema.Struct({ status: Schema.Literal("missing"), blobs: Schema.Array(MoorageCopyDigest) }),
]);
export type MoorageCopyAnswer = typeof MoorageCopyAnswer.Type;

export const MoorageCopyRefusal = Schema.Struct({
  error: Schema.String,
  /** For `other_home`: what the server whose copy is held is called. */
  by: Schema.optionalKey(Schema.String),
  /** For `keeps_its_own`: that server says it is the main one itself. */
  claim: Schema.optionalKey(MoorageMainServerClaim),
  /** For `other_home`: the main server it asks. */
  main: Schema.optionalKey(MoorageChosenMainServer),
});
export type MoorageCopyRefusal = typeof MoorageCopyRefusal.Type;

/** Why a linked computer does not have the newest copy. */
export const MoorageCopyProblem = Schema.Struct({
  reason: Schema.Literals([
    "unreachable",
    /** It runs a version that does not take this kind, or not Moorage Next. */
    "older",
    "no-full-access",
    "keeps-its-own",
    /** Another server's copy is held there; `by` names it. */
    "other-home",
    /** Linked environments are switched off there. */
    "off",
    "link-ended",
    "too-large",
    /** This server could not read what it gives now, so nothing newer was sent. */
    "unreadable",
    /** It answered, but did not take the copy; this server's log says more. */
    "failed",
  ]),
  by: Schema.optionalKey(Schema.String),
});
export type MoorageCopyProblem = typeof MoorageCopyProblem.Type;

export const MoorageSentCopy = Schema.Struct({
  kind: Schema.String,
  /** It has what this server gives now. */
  current: Schema.Boolean,
  /** Epoch milliseconds when it last said that it had what was newest then; null: it has no copy. */
  confirmedAt: Schema.NullOr(NonNegativeInt),
  /** From the last try; null when that went well, or before the first. */
  problem: Schema.NullOr(MoorageCopyProblem),
});
export type MoorageSentCopy = typeof MoorageSentCopy.Type;

export const MoorageCopiesSentInput = Schema.Struct({});

export const MoorageCopiesSent = Schema.Struct({
  computers: Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      label: Schema.String,
      copies: Schema.Array(MoorageSentCopy),
      /** False for a version whose agents can't use this server's Work Items; absent until asked. */
      agentsAsk: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type MoorageCopiesSent = typeof MoorageCopiesSent.Type;

export const MoorageCopiesRpcs = [
  /** Only the server that keeps Products sends copies; the others fail. */
  Rpc.make(MOORAGE_COPIES_WS_METHODS.moorageCopiesSent, {
    payload: MoorageCopiesSentInput,
    success: MoorageCopiesSent,
    error: Schema.Union([MoorageProductsUnavailableError, EnvironmentAuthorizationError]),
  }),
] as const;
