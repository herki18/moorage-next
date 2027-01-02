import type { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageCopyAnswer,
  MoorageCopyDigest,
  type MoorageCopyRequest,
} from "@t3tools/contracts/moorageCopies";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import { copyDigest } from "./copyDigest.ts";
import { refusedByPolicy } from "./copyPolicy.ts";
import { RECEIVED_COPIES } from "./kinds.ts";

/** What is held here could not be read or kept. It never means that there is no copy. */
export class CopiesUnavailableError extends Schema.TaggedError<CopiesUnavailableError>()(
  "CopiesUnavailableError",
  { operation: Schema.Literals(["read", "write"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return this.operation === "read"
      ? "The copies from the server that keeps Products could not be read."
      : "The copy from the server that keeps Products could not be kept.";
  }
}

/** Another server's copy is held here, and its link is live. */
export class CopyFromOtherHomeError extends Schema.TaggedError<CopyFromOtherHomeError>()(
  "CopyFromOtherHomeError",
  { by: Schema.String },
) {
  override get message(): string {
    return `This server takes its copies from ${this.by}.`;
  }
}

export class CopyRejectedError extends Schema.TaggedError<CopyRejectedError>()(
  "CopyRejectedError",
  { reason: Schema.Literals(["link_ended", "digest_mismatch", "unknown_kind", "not_asked"]) },
) {
  override get message(): string {
    switch (this.reason) {
      case "link_ended":
        return "The link this came over has ended.";
      case "digest_mismatch":
        return "The content does not have the digest it was sent with.";
      case "unknown_kind":
        return "Threads here could not use this copy.";
      case "not_asked":
        return "No copy sent here waits for this blob.";
    }
  }
}

/** The copy a blob was read for is no longer in use. Read the newest one and start over. */
export class CopyReplacedError extends Schema.TaggedError<CopyReplacedError>()(
  "CopyReplacedError",
  { kind: Schema.String },
) {
  override get message(): string {
    return "A newer copy took the place of the one that was read.";
  }
}

const isRejected = Schema.is(CopyRejectedError);

export interface ReceivedCopy {
  /** The JSON text as it was sent. */
  readonly body: string;
  /** Of `body`: the same digest is the same copy. */
  readonly digest: string;
  /** What the server that sent it is called. */
  readonly from: string;
  /** Epoch milliseconds when that server last said it is the newest. */
  readonly confirmedAt: number;
  /**
   * The bytes of a blob `body` names. It never answers that there is none: a copy is only in use
   * once all its blobs are here, so one that is missing is a fault or belongs to a replaced copy.
   */
  readonly blob: (
    digest: string,
  ) => Effect.Effect<Uint8Array, CopiesUnavailableError | CopyReplacedError>;
}

/** The server that keeps Work Items, skills and instructions for this one's agents. */
export interface MainServer {
  /** Of the job, for good; null while that server is too old to send it. */
  readonly id: string | null;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/**
 * The copies this server holds of what the server that keeps Products gives its threads. Only
 * `copyHttp.ts` writes here. A copy lasts exactly as long as the link that brought it. The service
 * is missing on a server that keeps Products itself, and where the storage did not open.
 */
export class ReceivedCopies extends Context.Service<
  ReceivedCopies,
  {
    /**
     * The copy in use; null when there is none, its link has ended, or the managed policy here no
     * longer lets a link send one. Read it once for everything that must fit together.
     */
    readonly read: (kind: string) => Effect.Effect<ReceivedCopy | null, CopiesUnavailableError>;
    /**
     * Who sends the copies, as last heard. It stays when the link expires or that server is off;
     * null once a person ended the link. Held in memory, so reading it waits for nothing.
     */
    readonly mainServer: Effect.Effect<MainServer | null>;
    /** One event after each copy that changed or ended here. A confirmation is none. */
    readonly changes: Stream.Stream<void>;
    readonly offer: (
      request: MoorageCopyRequest,
      sessionId: AuthSessionId,
    ) => Effect.Effect<
      MoorageCopyAnswer,
      CopiesUnavailableError | CopyFromOtherHomeError | CopyRejectedError
    >;
    /** Takes a blob the last `missing` answer to this session named. */
    readonly keepBlob: (
      digest: string,
      bytes: Uint8Array,
      sessionId: AuthSessionId,
    ) => Effect.Effect<void, CopiesUnavailableError | CopyRejectedError>;
  }
>()("t3/moorage/copies/ReceivedCopies") {}

interface CopyRow {
  readonly kind: string;
  readonly from_environment: string;
  readonly from_label: string;
  readonly session_id: AuthSessionId;
  readonly digest: string;
  readonly body: string;
  readonly blobs_json: string;
  readonly confirmed_at: number;
}

interface MainServerRow {
  readonly id: string | null;
  readonly environment_id: EnvironmentId;
  readonly label: string;
  readonly session_id: AuthSessionId;
}

const DigestsJson = Schema.fromJsonString(Schema.Array(MoorageCopyDigest));
const encodeDigests = Schema.encodeSync(DigestsJson);
const decodeDigests = Schema.decodeEffect(DigestsJson);

const unavailable = (operation: "read" | "write") => (cause: unknown) =>
  new CopiesUnavailableError({ operation, cause });

const make = Effect.gen(function* () {
  const { sql } = yield* MoorageDatabase.MoorageDatabase;
  const sessions = yield* SessionStore.SessionStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  // One writer at a time: an offer reads, asks the session store and then writes.
  const writing = yield* Semaphore.make(1);
  const changed = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
  let asked: { readonly sessionId: AuthSessionId; readonly blobs: ReadonlySet<string> } | undefined;

  let main: MainServerRow | undefined = (yield* sql<MainServerRow>`SELECT * FROM main_server`)[0];

  const stateOf = (sessionId: AuthSessionId) =>
    sessions.verifyActive(sessionId).pipe(
      Effect.as("live" as const),
      Effect.catchIf(SessionStore.isSessionCredentialInvalidError, (error) =>
        Effect.succeed(
          error._tag === "SessionTokenExpiredError" ? ("expired" as const) : ("ended" as const),
        ),
      ),
      Effect.mapError(unavailable("read")),
    );
  const isLive = (sessionId: AuthSessionId) =>
    Effect.map(stateOf(sessionId), (state) => state === "live");

  const learnMain = Effect.fnUntraced(function* (
    { environmentId, label, mainServer }: MoorageCopyRequest["from"],
    sessionId: AuthSessionId,
  ) {
    const now: MainServerRow = {
      id: mainServer ?? null,
      environment_id: environmentId,
      label,
      session_id: sessionId,
    };
    if (
      main?.id === now.id &&
      main.environment_id === environmentId &&
      main.label === label &&
      main.session_id === sessionId
    )
      return;
    yield* sql`INSERT OR REPLACE INTO main_server ${sql.insert({ one: 1, ...now })}`.pipe(
      Effect.mapError(unavailable("write")),
    );
    main = now;
  });

  /** Except those an offer still waits for. */
  const dropUnnamedBlobs = (offered: ReadonlyArray<string> = []) => sql`
    DELETE FROM copy_blobs WHERE digest NOT IN (
      SELECT named.value FROM copies_received, json_each(copies_received.blobs_json) AS named
      UNION SELECT value FROM json_each(${encodeDigests(offered)})
    )
  `;

  /** Only that session's: a link made again may have brought a new copy meanwhile. */
  const end = Effect.fnUntraced(function* (sessionId: AuthSessionId) {
    const ended = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{ readonly kind: string }>`
            DELETE FROM copies_received WHERE session_id = ${sessionId} RETURNING kind
          `;
          yield* dropUnnamedBlobs();
          return rows;
        }),
      )
      .pipe(Effect.mapError(unavailable("write")));
    if (ended.length > 0) yield* PubSub.publish(changed, undefined);
  });

  const read = Effect.fn("ReceivedCopies.read")(function* (kind: string) {
    const [row] = yield* sql<CopyRow>`SELECT * FROM copies_received WHERE kind = ${kind}`.pipe(
      Effect.mapError(unavailable("read")),
    );
    if (row === undefined) return null;
    if (refusedByPolicy(settings.managedPolicy) !== null || !(yield* isLive(row.session_id))) {
      yield* end(row.session_id).pipe(writing.withPermit);
      return null;
    }
    return {
      body: row.body,
      digest: row.digest,
      from: row.from_label,
      confirmedAt: row.confirmed_at,
      blob: Effect.fn("ReceivedCopies.blob")(function* (digest: string) {
        const [blob] = yield* sql<{ readonly bytes: Uint8Array }>`
          SELECT bytes FROM copy_blobs WHERE digest = ${digest}
        `.pipe(Effect.mapError(unavailable("read")));
        if (blob !== undefined) return blob.bytes;
        const [now] = yield* sql<Pick<CopyRow, "digest">>`
          SELECT digest FROM copies_received WHERE kind = ${kind}
        `.pipe(Effect.mapError(unavailable("read")));
        return yield* now?.digest === row.digest
          ? unavailable("read")({ missingBlob: digest })
          : new CopyReplacedError({ kind });
      }),
    };
  });

  const offer = Effect.fn("ReceivedCopies.offer")(function* (
    { kind, digest, from, body, blobs = [] }: MoorageCopyRequest,
    sessionId: AuthSessionId,
  ): Effect.fn.Return<
    MoorageCopyAnswer,
    CopiesUnavailableError | CopyFromOtherHomeError | CopyRejectedError
  > {
    // Its link was live when the request came in; one made again since may have sent a copy already.
    if (!(yield* isLive(sessionId))) return yield* new CopyRejectedError({ reason: "link_ended" });
    if (body !== undefined && copyDigest(body) !== digest)
      return yield* new CopyRejectedError({ reason: "digest_mismatch" });
    const others = yield* sql<Pick<CopyRow, "session_id" | "from_label">>`
      SELECT DISTINCT session_id, from_label FROM copies_received
      WHERE session_id != ${sessionId} AND from_environment != ${from.environmentId}
    `.pipe(Effect.mapError(unavailable("read")));
    for (const other of others) {
      if (yield* isLive(other.session_id))
        return yield* new CopyFromOtherHomeError({ by: other.from_label });
      yield* end(other.session_id);
    }
    yield* learnMain(from, sessionId);

    const at = yield* Clock.currentTimeMillis;
    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [held] = yield* sql<Pick<CopyRow, "digest" | "blobs_json">>`
            SELECT digest, blobs_json FROM copies_received WHERE kind = ${kind}
          `;
          if (held?.digest === digest) {
            yield* sql`
              UPDATE copies_received SET
                from_environment = ${from.environmentId}, from_label = ${from.label},
                session_id = ${sessionId}, confirmed_at = ${at}
              WHERE kind = ${kind}
            `;
            return { answer: { status: "current" as const }, changed: false };
          }
          if (body === undefined) return { answer: { status: "send" as const }, changed: false };
          const kept = new Set(
            (yield* sql<{ readonly digest: string }>`SELECT digest FROM copy_blobs`).map(
              (blob) => blob.digest,
            ),
          );
          const missing = [...new Set(blobs)].filter((blob) => !kept.has(blob));
          if (missing.length > 0) {
            yield* dropUnnamedBlobs(blobs);
            return { answer: { status: "missing" as const, blobs: missing }, changed: false };
          }
          const checkBlobs = RECEIVED_COPIES.get(kind)?.checkBlobs;
          if (checkBlobs !== undefined) {
            yield* checkBlobs({
              body,
              named: new Set(blobs),
              checked: new Set(held === undefined ? [] : yield* decodeDigests(held.blobs_json)),
              blob: (named) =>
                sql<{ readonly bytes: Uint8Array }>`
                  SELECT bytes FROM copy_blobs WHERE digest = ${named}
                `.pipe(Effect.map(([row]) => row!.bytes)),
            }).pipe(
              Effect.catchIf(
                (cause) => cause._tag !== "SqlError",
                (cause) =>
                  Effect.logWarning("Refused a copy from a linked server", { kind, cause }).pipe(
                    Effect.andThen(Effect.fail(new CopyRejectedError({ reason: "unknown_kind" }))),
                  ),
              ),
            );
          }
          yield* sql`DELETE FROM copies_received WHERE kind = ${kind}`;
          yield* sql`
            INSERT INTO copies_received ${sql.insert({
              kind,
              from_environment: from.environmentId,
              from_label: from.label,
              session_id: sessionId,
              digest,
              body,
              blobs_json: encodeDigests(blobs),
              confirmed_at: at,
            })}
          `;
          yield* dropUnnamedBlobs();
          return { answer: { status: "current" as const }, changed: true };
        }),
      )
      .pipe(Effect.mapError((cause) => (isRejected(cause) ? cause : unavailable("write")(cause))));
    asked =
      result.answer.status === "missing"
        ? { sessionId, blobs: new Set(result.answer.blobs) }
        : undefined;
    if (result.changed) yield* PubSub.publish(changed, undefined);
    return result.answer;
  }, writing.withPermit);

  // Reading a copy checks its link again, so this only tells an open app sooner.
  yield* sessions.streamChanges.pipe(
    Stream.runForEach((change) =>
      change.type === "clientRemoved"
        ? Effect.gen(function* () {
            const state = yield* stateOf(change.sessionId);
            if (state === "live") return;
            yield* end(change.sessionId).pipe(writing.withPermit);
            // Linking again ends the old session after the new one may have brought its copies.
            if (state === "expired" || main?.session_id !== change.sessionId) return;
            yield* sql`DELETE FROM main_server`;
            main = undefined;
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not end the copies of a removed link", { cause }),
            ),
          )
        : Effect.void,
    ),
    Effect.forkScoped,
  );

  return ReceivedCopies.of({
    read,
    mainServer: Effect.sync(() =>
      main === undefined
        ? null
        : { id: main.id, environmentId: main.environment_id, label: main.label },
    ),
    changes: Stream.fromPubSub(changed),
    offer,
    keepBlob: Effect.fn("ReceivedCopies.keepBlob")(function* (digest, bytes, sessionId) {
      if (!(yield* isLive(sessionId)))
        return yield* new CopyRejectedError({ reason: "link_ended" });
      if (asked?.sessionId !== sessionId || !asked.blobs.has(digest))
        return yield* new CopyRejectedError({ reason: "not_asked" });
      if (copyDigest(bytes) !== digest)
        return yield* new CopyRejectedError({ reason: "digest_mismatch" });
      yield* sql`
        INSERT OR IGNORE INTO copy_blobs ${sql.insert({ digest, bytes })}
      `.pipe(Effect.mapError(unavailable("write")));
    }, writing.withPermit),
  });
});

export const layer = Layer.effect(ReceivedCopies, make);
