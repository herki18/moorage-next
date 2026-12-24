import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MOORAGE_COPIES_ROUTE,
  MOORAGE_COPY_BLOBS_ROUTE,
  MOORAGE_COPY_MAX_BLOBS,
  MOORAGE_COPY_MAX_BYTES,
  type MoorageCopiesSent,
  MoorageCopyAnswer,
  MoorageCopyProblem,
  MoorageCopyRefusal,
  MoorageCopyRequest,
} from "@t3tools/contracts/moorageCopies";
import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import type { PeerLinkError, PeerLinkName } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { forkParked } from "../../serverActivation.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import { copyDigest } from "./copyDigest.ts";

export interface CopyContent {
  /**
   * The JSON text the other server's threads work from. The same state must give the same text:
   * its digest decides whether anything is sent.
   */
  readonly body: string;
  /** The files `body` names, each under the SHA-256 of its bytes (`copyDigest`). */
  readonly blobs: ReadonlyMap<string, Uint8Array>;
}

/** Any tagged error: it is only logged. */
interface CopySourceError {
  readonly _tag: string;
}

/** What a feature implements to have its state on every linked computer. */
export interface CopySource {
  /** Also in the receiver's `RECEIVED_COPY_KINDS`, or it is never asked to take it. */
  readonly kind: string;
  /** An event whenever `body` may have changed. A burst of them costs one read. */
  readonly changes: Stream.Stream<unknown, CopySourceError>;
  /** The whole state as it is now. A failure keeps the copies as they are and is tried again. */
  readonly body: Effect.Effect<CopyContent, CopySourceError>;
}

/** Sends this server's copies to the computers it links to, and keeps what each of them has. */
export class CopySender extends Context.Service<
  CopySender,
  {
    /** Every linked computer, with what it has of each kind. Asks none of them. */
    readonly sent: Effect.Effect<MoorageCopiesSent, MoorageProductsUnavailableError>;
    /** One round of what runs here every minute: asks each computer whose turn it is. */
    readonly sendDue: Effect.Effect<void>;
  }
>()("t3/moorage/copies/CopySender") {}

const CHANGES_SETTLE = Duration.seconds(2);
/** Links are plain HTTP, so nothing announces that a computer is back. */
const ROUND = Duration.minutes(1);
/** How often a computer that is up to date, or that refused, is asked again. It also renews the link. */
const CONFIRM_AFTER_MS = Duration.toMillis(Duration.minutes(15));
const COMPUTERS_AT_ONCE = 4;
/** The computer has just answered as itself, so this covers sending one large blob. */
const REQUEST_TIMEOUT = Duration.seconds(30);

interface Newest extends CopyContent {
  readonly digest: string;
}

interface SentRow {
  readonly environment_id: string;
  readonly kind: string;
  readonly linked_at: string;
  readonly digest: string | null;
  readonly confirmed_at: number | null;
  readonly problem_json: string | null;
}

/** Why a copy did not arrive. */
class CopyNotTakenError extends Schema.TaggedError<CopyNotTakenError>()("CopyNotTakenError", {
  problem: MoorageCopyProblem,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

const notTaken = (
  reason: MoorageCopyProblem["reason"],
  more: { by?: string; cause?: unknown } = {},
) =>
  new CopyNotTakenError({
    problem: { reason, ...(more.by === undefined ? {} : { by: more.by }) },
    ...(more.cause === undefined ? {} : { cause: more.cause }),
  });

const fromLinkError = (cause: PeerLinkError) => {
  switch (cause.reason) {
    case "unknown_link":
    case "expired":
      return notTaken("link-ended", { cause });
    case "incompatible":
      return notTaken("older", { cause });
    case "unreachable":
      return notTaken("unreachable", { cause });
    default:
      return notTaken("failed", { cause });
  }
};

const fromRefusal = (status: number, refusal: MoorageCopyRefusal | undefined) => {
  switch (refusal?.error) {
    case "linked_environments_off":
      return notTaken("off");
    case "not_a_full_access_link":
      return notTaken("no-full-access");
    case "keeps_its_own":
      return notTaken("keeps-its-own");
    case "other_home":
      return notTaken("other-home", refusal.by === undefined ? {} : { by: refusal.by });
    case "unknown_kind":
      return notTaken("older");
  }
  if (status === 401) return notTaken("link-ended");
  // The route went away after its descriptor named it, as when it is replaced by an older version.
  if (status === 404) return notTaken("older");
  if (status === 413) return notTaken("too-large");
  return notTaken("failed", { cause: { status, error: refusal?.error } });
};

/** Tried every round while the computer is behind; the other problems need a person. */
const passes = (problem: MoorageCopyProblem) =>
  problem.reason === "unreachable" || problem.reason === "failed";

const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(MoorageCopyRequest));
const decodeAnswer = Schema.decodeUnknownEffect(MoorageCopyAnswer);
const decodeRefusal = Schema.decodeUnknownOption(MoorageCopyRefusal);
const ProblemJson = Schema.fromJsonString(MoorageCopyProblem);
const encodeProblem = Schema.encodeSync(ProblemJson);
const decodeProblem = Schema.decodeEffect(ProblemJson);

export const make = Effect.fn("CopySender.make")(function* (sources: ReadonlyArray<CopySource>) {
  const { sql } = yield* MoorageDatabase.MoorageDatabase;
  const links = yield* PeerLinks.PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  // A copy goes to the address that answered as the linked computer and is not passed on from there.
  const httpClient = HttpClient.transform(yield* HttpClient.HttpClient, (response) =>
    response.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );

  const newest = new Map<string, Newest>();
  const outdated = new Set(sources.map(({ kind }) => kind));
  /** When each computer was last asked, since this server started: at start each is asked once. */
  const asked = new Map<string, { linkedAt: string; digest: string; at: number }>();
  const askedKey = (environmentId: EnvironmentId, kind: string) => `${environmentId} ${kind}`;

  const readNewest = Effect.fnUntraced(function* ({ kind, body }: CopySource) {
    // Taken off before the read, so a change during it is read again.
    if (!outdated.delete(kind)) return;
    yield* body.pipe(
      Effect.map((content) => newest.set(kind, { ...content, digest: copyDigest(content.body) })),
      Effect.catch((cause) =>
        Effect.logWarning("Could not read what linked computers get a copy of", {
          kind,
          cause,
        }).pipe(Effect.andThen(Effect.sync(() => outdated.add(kind)))),
      ),
    );
  });

  const rowsOf = (environmentId: EnvironmentId) =>
    sql<SentRow>`SELECT * FROM copies_sent WHERE environment_id = ${environmentId}`;

  const keep = (row: SentRow) =>
    sql`
      INSERT INTO copies_sent ${sql.insert({ ...row })}
      ON CONFLICT (environment_id, kind) DO UPDATE SET
        linked_at = excluded.linked_at,
        digest = excluded.digest,
        confirmed_at = excluded.confirmed_at,
        problem_json = excluded.problem_json
    `;

  const post = Effect.fn("CopySender.post")(function* (
    peer: PeerLinks.ResolvedPeerLink,
    route: string,
    withBody: (request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest,
  ) {
    const { environmentId } = peer.link;
    return yield* Effect.gen(function* () {
      const response = yield* httpClient.execute(
        HttpClientRequest.post(`${peer.url}${route}`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${peer.token}` }),
          withBody,
        ),
      );
      if (response.status === 204) return { response, json: undefined };
      const json = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
      return { response, json };
    }).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((cause) => notTaken("unreachable", { cause })),
      Effect.tap(({ response }) => {
        const renewed = Option.flatMap(
          Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
          DateTime.make,
        );
        return Option.isSome(renewed)
          ? links.recordExpiry(environmentId, renewed.value)
          : Effect.void;
      }),
      // A refusal still reached the computer, except where the link itself was turned away.
      Effect.tap(({ response }) =>
        links.recordOutcome(environmentId, {
          error:
            response.status === 401
              ? `${peer.link.label} refused the link. It may have been revoked there; link it again.`
              : null,
        }),
      ),
      Effect.flatMap(({ response, json }) =>
        response.status === 200 || response.status === 204
          ? Effect.succeed(json)
          : Effect.fail(fromRefusal(response.status, Option.getOrUndefined(decodeRefusal(json)))),
      ),
    );
  });

  const deliver = Effect.fn("CopySender.deliver")(function* (
    peer: PeerLinks.ResolvedPeerLink,
    kind: string,
    copy: Newest,
  ) {
    const { capabilities } = peer;
    if (capabilities.moorageProducts === true) return yield* notTaken("keeps-its-own");
    if (capabilities.moorageCopies?.includes(kind) !== true) return yield* notTaken("older");
    const { environmentId, label } = yield* environment.getDescriptor;
    const offer = Effect.fnUntraced(function* (withBody: boolean) {
      const request = yield* encodeRequest({
        kind,
        digest: copy.digest,
        from: { environmentId, label: label.slice(0, 256) },
        ...(withBody ? { body: copy.body, blobs: [...copy.blobs.keys()] } : {}),
      }).pipe(Effect.mapError((cause) => notTaken("failed", { cause })));
      const bytes = new TextEncoder().encode(request);
      if (bytes.byteLength > MOORAGE_COPY_MAX_BYTES || copy.blobs.size > MOORAGE_COPY_MAX_BLOBS)
        return yield* notTaken("too-large");
      const answer = yield* post(
        peer,
        MOORAGE_COPIES_ROUTE,
        HttpClientRequest.bodyUint8Array(bytes, "application/json"),
      );
      return yield* decodeAnswer(answer).pipe(
        Effect.mapError((cause) => notTaken("failed", { cause })),
      );
    });

    let answer = yield* offer(false);
    if (answer.status !== "current") answer = yield* offer(true);
    if (answer.status === "missing") {
      for (const digest of answer.blobs) {
        const bytes = copy.blobs.get(digest);
        if (bytes === undefined)
          return yield* notTaken("failed", { cause: { asksForUnknownBlob: digest } });
        if (bytes.byteLength > MOORAGE_COPY_MAX_BYTES) return yield* notTaken("too-large");
        yield* post(
          peer,
          `${MOORAGE_COPY_BLOBS_ROUTE}/${digest}`,
          HttpClientRequest.bodyUint8Array(bytes, "application/octet-stream"),
        );
      }
      answer = yield* offer(true);
    }
    if (answer.status !== "current")
      return yield* notTaken("failed", { cause: { answered: answer.status } });
  });

  const serve = Effect.fn("CopySender.serve")(function* ({ environmentId }: PeerLinkName) {
    const stored = yield* links.get(environmentId);
    if (Option.isNone(stored)) return;
    const linkedAt = DateTime.formatIso(stored.value.linkedAt);
    const now = yield* Clock.currentTimeMillis;
    const rows = new Map((yield* rowsOf(environmentId)).map((row) => [row.kind, row]));
    const due = yield* Effect.filter([...newest], ([kind, { digest }]) =>
      Effect.gen(function* () {
        const last = asked.get(askedKey(environmentId, kind));
        if (last?.linkedAt !== linkedAt || last.digest !== digest) return true;
        if (now - last.at >= CONFIRM_AFTER_MS) return true;
        const row = rows.get(kind);
        if (row === undefined || row.problem_json === null || row.digest === digest) return false;
        return passes(yield* decodeProblem(row.problem_json));
      }),
    );
    if (due.length === 0) return;

    const peer = yield* (
      // The other server decides; this only spares it a request it must refuse.
      (
        stored.value.access === "full-access"
          ? links.resolve(environmentId).pipe(Effect.mapError(fromLinkError))
          : Effect.fail(notTaken("no-full-access"))
      ).pipe(Effect.result)
    );
    // One at a time: the receiver keeps blobs only for the last copy it was offered.
    for (const [kind, copy] of due) {
      const problem = yield* (
        peer._tag === "Failure" ? Effect.fail(peer.failure) : deliver(peer.success, kind, copy)
      ).pipe(
        Effect.as(null),
        Effect.catchTags({
          CopyNotTakenError: ({ problem, cause }) =>
            (problem.reason === "failed"
              ? Effect.logWarning("A linked computer did not take a copy", {
                  environmentId,
                  kind,
                  cause,
                })
              : Effect.void
            ).pipe(Effect.as(problem)),
        }),
      );
      const at = yield* Clock.currentTimeMillis;
      const sentOver =
        peer._tag === "Success" ? DateTime.formatIso(peer.success.link.linkedAt) : linkedAt;
      asked.set(askedKey(environmentId, kind), { linkedAt: sentOver, digest: copy.digest, at });
      const before = rows.get(kind);
      // A copy ends with the link that brought it.
      const holds =
        before?.linked_at === sentOver && problem?.reason !== "link-ended" ? before : undefined;
      yield* keep({
        environment_id: environmentId,
        kind,
        linked_at: sentOver,
        ...(problem === null
          ? { digest: copy.digest, confirmed_at: at, problem_json: null }
          : {
              digest: holds?.digest ?? null,
              confirmed_at: holds?.confirmed_at ?? null,
              problem_json: encodeProblem(problem),
            }),
      });
    }
  });

  const round = Effect.gen(function* () {
    if (links.disabled !== undefined) return;
    yield* Effect.forEach(sources, readNewest, { discard: true });
    const linked = yield* links.names;
    const ids = linked.map(({ environmentId }) => environmentId as string);
    yield* ids.length === 0
      ? sql`DELETE FROM copies_sent`
      : sql`DELETE FROM copies_sent WHERE NOT ${sql.in("environment_id", ids)}`;
    yield* Effect.forEach(
      linked,
      (name) =>
        serve(name).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not send copies to a linked computer", {
              environmentId: name.environmentId,
              cause,
            }),
          ),
        ),
      { concurrency: COMPUTERS_AT_ONCE, discard: true },
    );
  });
  const oneRound = yield* Semaphore.make(1);
  const sendDue = round.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not send copies to linked computers", { cause }),
    ),
    oneRound.withPermit,
    Effect.withSpan("CopySender.sendDue"),
  );

  const wake = yield* Queue.sliding<void>(1);
  for (const { kind, changes } of sources) {
    yield* forkParked(
      changes.pipe(
        Stream.debounce(CHANGES_SETTLE),
        Stream.runForEach(() => {
          outdated.add(kind);
          return Queue.offer(wake, undefined);
        }),
        Effect.catch((cause) =>
          Effect.logWarning("Could not follow what linked computers get a copy of", {
            kind,
            cause,
          }),
        ),
        // What changed while it was not followed is read again too.
        Effect.andThen(Effect.sync(() => outdated.add(kind))),
        Effect.andThen(Effect.sleep(ROUND)),
        Effect.forever,
      ),
    );
  }
  yield* forkParked(
    sendDue.pipe(
      Effect.andThen(Queue.take(wake).pipe(Effect.timeoutOption(ROUND))),
      Effect.forever,
    ),
  );

  const sent: CopySender["Service"]["sent"] = Effect.gen(function* () {
    if (links.disabled !== undefined) return { computers: [] };
    const computers = yield* Effect.forEach(yield* links.names, ({ environmentId, label }) =>
      Effect.gen(function* () {
        const link = Option.getOrUndefined(yield* links.get(environmentId));
        const linkedAt = link === undefined ? undefined : DateTime.formatIso(link.linkedAt);
        const rows = (yield* rowsOf(environmentId)).filter((row) => row.linked_at === linkedAt);
        const copies = yield* Effect.forEach(sources, ({ kind }) =>
          Effect.gen(function* () {
            const row = rows.find((candidate) => candidate.kind === kind);
            return {
              kind,
              current: row?.digest != null && row.digest === newest.get(kind)?.digest,
              confirmedAt: row?.confirmed_at ?? null,
              problem: row?.problem_json == null ? null : yield* decodeProblem(row.problem_json),
            };
          }),
        );
        return { environmentId, label, copies };
      }),
    );
    return { computers };
  }).pipe(
    Effect.mapError((cause) => new MoorageProductsUnavailableError({ operation: "read", cause })),
    Effect.withSpan("CopySender.sent"),
  );

  return CopySender.of({ sent, sendDue });
});
