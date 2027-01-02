import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MOORAGE_COPIES_ROUTE,
  MOORAGE_COPY_BLOBS_ROUTE,
  MOORAGE_COPY_MAX_BLOB_BYTES,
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
import * as FiberMap from "effect/FiberMap";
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
import { makeClaims } from "../mainServer/claims.ts";
import * as MainServerChoice from "../mainServer/MainServerChoice.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { copyDigest } from "./copyDigest.ts";

export interface CopyContent {
  /**
   * The JSON text the other server's threads work from. The same state must give the same text:
   * its digest decides whether anything is sent.
   */
  readonly body: string;
  /** Every file `body` names, by the SHA-256 of its bytes (`copyDigest`). */
  readonly blobs: ReadonlyArray<string>;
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
  /**
   * The bytes of one of `blobs`, read only when a computer lacks it. Null when it is gone since:
   * the state is then read again. One over `MOORAGE_COPY_MAX_BLOB_BYTES` stops the whole copy.
   */
  readonly blob: (digest: string) => Effect.Effect<Uint8Array | null, CopySourceError>;
}

/**
 * Sends the main server's copies to the computers it links to, and keeps what each of them has. It is
 * also how two main servers that were linked hear of each other. On any other server it waits.
 */
export class CopySender extends Context.Service<
  CopySender,
  {
    /** Every linked computer, with what it has of each kind. Asks none of them. */
    readonly sent: Effect.Effect<MoorageCopiesSent, MoorageProductsUnavailableError>;
  }
>()("t3/moorage/copies/CopySender") {}

const CHANGES_SETTLE = Duration.seconds(2);
/** Links are plain HTTP, so nothing announces that a computer is back. */
const ROUND = Duration.minutes(1);
/** How often a computer that is up to date, or that refused, is asked again. It also renews the link. */
const CONFIRM_AFTER_MS = Duration.toMillis(Duration.minutes(15));
/** Tries of the same copy that end in `failed` before it waits as long as a refused one. */
const FAILED_TRIES = 3;
const REQUEST_TIMEOUT = Duration.seconds(30);
/** More time for a large blob: the computer has just answered as itself. */
const SLOWEST_BYTES_PER_SECOND = 50_000;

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
  // What is too large for this version is never sent, so the other one takes less.
  if (status === 413) return notTaken("older");
  return notTaken("failed", { cause: { status, error: refusal?.error } });
};

const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(MoorageCopyRequest));
const decodeAnswer = Schema.decodeUnknownEffect(MoorageCopyAnswer);
const decodeRefusal = Schema.decodeUnknownOption(MoorageCopyRefusal);
const ProblemJson = Schema.fromJsonString(MoorageCopyProblem);
const encodeProblem = Schema.encodeSync(ProblemJson);
const decodeProblem = Schema.decodeEffect(ProblemJson);

/** The service, and `sendDue`: one round and its answers, for tests. The rounds run by themselves. */
export const make = Effect.fn("CopySender.make")(function* (sources: ReadonlyArray<CopySource>) {
  const { sql } = yield* MoorageDatabase.MoorageDatabase;
  const links = yield* PeerLinks.PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const products = yield* Effect.serviceOption(ProductStore.ProductStore);
  const choice = yield* MainServerChoice.MainServerChoice;
  const claims = yield* makeClaims;
  // A copy goes to the address that answered as the linked computer and is not passed on from there.
  const httpClient = HttpClient.transform(yield* HttpClient.HttpClient, (response) =>
    response.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );

  const newest = new Map<string, Newest>();
  /** Read again before the next round. Until then nobody is known to have the newest. */
  const outdated = new Set(sources.map(({ kind }) => kind));
  const unreadable = new Set<string>();
  /** Counts the texts read, so a computer that was busy with one goes on to the next. */
  let texts = 0;
  /** When each computer was last asked, since this server started: at start each is asked once. */
  const asked = new Map<
    string,
    { linkedAt: string; digest: string; at: number; failures: number }
  >();
  /** Whether each computer's agents can ask this server, as its version said when last asked. */
  const agentsAsk = new Map<EnvironmentId, boolean>();
  const askedKey = (environmentId: EnvironmentId, kind: string) => `${environmentId} ${kind}`;

  const readNewest = Effect.fnUntraced(function* ({ kind, body }: CopySource) {
    // Taken off before the read, so a change during it is read again.
    if (!outdated.delete(kind)) return;
    yield* body.pipe(
      Effect.map((content) => {
        const digest = copyDigest(content.body);
        if (newest.get(kind)?.digest !== digest) texts += 1;
        newest.set(kind, { ...content, digest });
        unreadable.delete(kind);
      }),
      Effect.catch((cause) =>
        Effect.logWarning("Could not read what linked computers get a copy of", {
          kind,
          cause,
        }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              outdated.add(kind);
              unreadable.add(kind);
            }),
          ),
        ),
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
    bytes = 0,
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
      Effect.timeout(
        Duration.sum(REQUEST_TIMEOUT, Duration.seconds(bytes / SLOWEST_BYTES_PER_SECOND)),
      ),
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
        Effect.gen(function* () {
          if (response.status === 200 || response.status === 204) return json;
          const refusal = Option.getOrUndefined(decodeRefusal(json));
          // Of a third server only a newer choice for these same lists is news.
          if (refusal?.claim?.environmentId === environmentId)
            yield* claims.hear(refusal.claim, MainServerChoice.OWN_LINK);
          else if (refusal?.main !== undefined) yield* claims.hearOf(refusal.main);
          return yield* fromRefusal(response.status, refusal);
        }),
      ),
    );
  });

  const deliver = Effect.fn("CopySender.deliver")(function* (
    peer: PeerLinks.ResolvedPeerLink,
    source: CopySource,
    copy: Newest,
  ) {
    const { kind } = source;
    const { capabilities } = peer;
    if (capabilities.moorageProducts === true) {
      // One that can give way is asked, and then takes what it is sent.
      if (capabilities.moorageMainServerChoice !== true) return yield* notTaken("keeps-its-own");
    } else if (capabilities.moorageCopies?.includes(kind) !== true) return yield* notTaken("older");
    agentsAsk.set(peer.link.environmentId, capabilities.moorageMainServer === true);
    const { environmentId, label } = yield* environment.getDescriptor;
    const claim = yield* claims.claim;
    // It gave way to another one while this was on its way.
    if (!(yield* choice.current).here) return yield* notTaken("keeps-its-own");
    const mainServer = Option.isNone(products)
      ? undefined
      : yield* products.value.mainServerId.pipe(
          Effect.mapError((cause) => notTaken("failed", { cause })),
        );
    const offer = Effect.fnUntraced(function* (withBody: boolean) {
      const request = yield* encodeRequest({
        kind,
        digest: copy.digest,
        from: {
          environmentId,
          label: label.slice(0, 256),
          ...(mainServer === undefined ? {} : { mainServer }),
          ...(claim === null ? {} : { claim }),
        },
        ...(withBody ? { body: copy.body, blobs: copy.blobs } : {}),
      }).pipe(Effect.mapError((cause) => notTaken("failed", { cause })));
      const bytes = new TextEncoder().encode(request);
      if (bytes.byteLength > MOORAGE_COPY_MAX_BYTES || copy.blobs.length > MOORAGE_COPY_MAX_BLOBS)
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
        const bytes = copy.blobs.includes(digest)
          ? yield* source
              .blob(digest)
              .pipe(Effect.mapError((cause) => notTaken("failed", { cause })))
          : null;
        if (bytes === null) {
          outdated.add(source.kind);
          return yield* notTaken("failed", { cause: { noSuchBlob: digest } });
        }
        if (bytes.byteLength > MOORAGE_COPY_MAX_BLOB_BYTES) return yield* notTaken("too-large");
        yield* post(
          peer,
          `${MOORAGE_COPY_BLOBS_ROUTE}/${digest}`,
          HttpClientRequest.bodyUint8Array(bytes, "application/octet-stream"),
          bytes.byteLength,
        );
      }
      answer = yield* offer(true);
    }
    if (answer.status !== "current")
      return yield* notTaken("failed", { cause: { answered: answer.status } });
    yield* choice.gaveWay(peer.link.environmentId);
  });

  const serve = Effect.fn("CopySender.serve")(function* ({ environmentId }: PeerLinkName) {
    const stored = yield* links.get(environmentId);
    if (Option.isNone(stored)) return;
    const linkedAt = DateTime.formatIso(stored.value.linkedAt);
    const now = yield* Clock.currentTimeMillis;
    const rows = new Map((yield* rowsOf(environmentId)).map((row) => [row.kind, row]));
    const ready = sources.flatMap((source) => {
      const copy = newest.get(source.kind);
      return copy === undefined ? [] : [[source, copy] as const];
    });
    const due = yield* Effect.filter(ready, ([{ kind }, { digest }]) =>
      Effect.gen(function* () {
        const last = asked.get(askedKey(environmentId, kind));
        if (last?.linkedAt !== linkedAt || last.digest !== digest) return true;
        if (now - last.at >= CONFIRM_AFTER_MS) return true;
        const row = rows.get(kind);
        if (row === undefined || row.problem_json === null || row.digest === digest) return false;
        // The other problems need a person, so they wait for the next confirmation.
        const { reason } = yield* decodeProblem(row.problem_json);
        return reason === "unreachable" || (reason === "failed" && last.failures < FAILED_TRIES);
      }),
    );
    if (due.length === 0) return;
    // One that was up to date when the computer went away would else say so long after it is back.
    const asks = yield* Effect.filter(ready, (entry) => {
      const problem = rows.get(entry[0].kind)?.problem_json ?? null;
      return due.includes(entry) || problem === null
        ? Effect.succeed(due.includes(entry))
        : Effect.map(decodeProblem(problem), ({ reason }) => reason === "unreachable");
    });

    const peer = yield* (
      // The other server decides; this only spares it a request it must refuse.
      (
        stored.value.access === "full-access"
          ? links.resolve(environmentId).pipe(Effect.mapError(fromLinkError))
          : Effect.fail(notTaken("no-full-access"))
      ).pipe(Effect.result)
    );
    // One at a time: the receiver keeps blobs only for the last copy it was offered.
    for (const [source, copy] of asks) {
      const { kind } = source;
      const problem = yield* (
        peer._tag === "Failure" ? Effect.fail(peer.failure) : deliver(peer.success, source, copy)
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
      const last = asked.get(askedKey(environmentId, kind));
      const again = last?.linkedAt === sentOver && last.digest === copy.digest;
      asked.set(askedKey(environmentId, kind), {
        linkedAt: sentOver,
        digest: copy.digest,
        at,
        failures: problem?.reason === "failed" ? (again ? last.failures : 0) + 1 : 0,
      });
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

  // One fiber for each computer, so one that answers slowly holds up no other.
  const serving = yield* FiberMap.make<EnvironmentId, void, never>();
  const serveUntilNewest = Effect.fnUntraced(
    function* (name: PeerLinkName) {
      let before: number;
      do {
        before = texts;
        yield* serve(name);
      } while (before !== texts);
    },
    (effect, { environmentId }) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not send copies to a linked computer", {
            environmentId,
            cause,
          }),
        ),
      ),
  );

  /** Linked computers that `links.names` leaves out, as their link has expired. */
  const expired = Effect.fnUntraced(function* (live: ReadonlyArray<PeerLinkName>) {
    const known = yield* sql<{ readonly environment_id: EnvironmentId }>`
      SELECT DISTINCT environment_id FROM copies_sent
    `;
    const others = known.filter(
      (row) => !live.some(({ environmentId }) => environmentId === row.environment_id),
    );
    return yield* Effect.forEach(others, ({ environment_id: environmentId }) =>
      Effect.map(links.get(environmentId), (link) => ({ environmentId, link })),
    );
  });

  const round = Effect.gen(function* () {
    if (links.disabled !== undefined) return;
    const { here, main } = yield* choice.current;
    if (!here) {
      // An expired link is still there and can be made again; one that a person removed is not. The
      // command line removes it in another process, so this looks instead of being told.
      if (
        main?.sessionId === MainServerChoice.OWN_LINK &&
        Option.isNone(yield* links.get(main.environmentId))
      )
        yield* choice.linkEnded(MainServerChoice.OWN_LINK);
      return;
    }
    yield* Effect.forEach(sources, readNewest, { discard: true });
    const live = yield* links.names;
    for (const { environmentId, link } of yield* expired(live)) {
      if (Option.isNone(link))
        yield* sql`DELETE FROM copies_sent WHERE environment_id = ${environmentId}`;
    }
    yield* Effect.forEach(
      live,
      (name) =>
        FiberMap.run(serving, name.environmentId, serveUntilNewest(name), { onlyIfMissing: true }),
      { discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not send copies to linked computers", { cause }),
    ),
    (yield* Semaphore.make(1)).withPermit,
    Effect.withSpan("CopySender.round"),
  );

  const wake = yield* Queue.sliding<void>(1);
  for (const { kind, changes } of sources) {
    yield* forkParked(
      changes.pipe(
        Stream.tap(() => Effect.sync(() => outdated.add(kind))),
        Stream.debounce(CHANGES_SETTLE),
        Stream.runForEach(() => Queue.offer(wake, undefined)),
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
    round.pipe(Effect.andThen(Queue.take(wake).pipe(Effect.timeoutOption(ROUND))), Effect.forever),
  );

  // A link that was just made is used at once: a new server must not get lists of its own meanwhile.
  yield* forkParked(
    (links.changes ?? Stream.empty).pipe(Stream.runForEach(() => Queue.offer(wake, undefined))),
  );
  yield* forkParked(
    choice.tell.pipe(
      Stream.runForEach((environmentId) =>
        Effect.sync(() => {
          for (const { kind } of sources) asked.delete(askedKey(environmentId, kind));
        }).pipe(Effect.andThen(Queue.offer(wake, undefined))),
      ),
    ),
  );
  // A new choice is told at once, also to those that refused the one before.
  yield* forkParked(
    choice.changes.pipe(
      Stream.mapEffect(() => choice.current),
      Stream.changesWith((a, b) => a.here === b.here && a.chosenAt === b.chosenAt),
      Stream.runForEach(() =>
        Effect.sync(() => asked.clear()).pipe(Effect.andThen(Queue.offer(wake, undefined))),
      ),
    ),
  );

  const sent: CopySender["Service"]["sent"] = Effect.gen(function* () {
    if (!(yield* choice.current).here)
      return yield* new MoorageProductsUnavailableError({ operation: "elsewhere" });
    if (links.disabled !== undefined) return { computers: [] };
    const live = yield* links.names;
    const computers = yield* Effect.forEach(live, ({ environmentId, label }) =>
      Effect.gen(function* () {
        const link = Option.getOrUndefined(yield* links.get(environmentId));
        const linkedAt = link === undefined ? undefined : DateTime.formatIso(link.linkedAt);
        const rows = (yield* rowsOf(environmentId)).filter((row) => row.linked_at === linkedAt);
        const copies = yield* Effect.forEach(sources, ({ kind }) =>
          Effect.gen(function* () {
            const row = rows.find((candidate) => candidate.kind === kind);
            return {
              kind,
              current:
                !outdated.has(kind) &&
                row?.digest != null &&
                row.digest === newest.get(kind)?.digest,
              confirmedAt: row?.confirmed_at ?? null,
              problem:
                row?.problem_json != null
                  ? yield* decodeProblem(row.problem_json)
                  : unreadable.has(kind)
                    ? { reason: "unreadable" as const }
                    : null,
            };
          }),
        );
        const asks = agentsAsk.get(environmentId);
        return { environmentId, label, copies, ...(asks === undefined ? {} : { agentsAsk: asks }) };
      }),
    );
    const ended = (yield* expired(live)).flatMap(({ environmentId, link }) =>
      Option.isNone(link)
        ? []
        : [
            {
              environmentId,
              label: link.value.label,
              copies: sources.map(({ kind }) => ({
                kind,
                current: false,
                confirmedAt: null,
                problem: { reason: "link-ended" as const },
              })),
            },
          ],
    );
    return { computers: [...computers, ...ended] };
  }).pipe(
    Effect.mapError((cause) =>
      cause._tag === "MoorageProductsUnavailableError"
        ? cause
        : new MoorageProductsUnavailableError({ operation: "read", cause }),
    ),
    Effect.withSpan("CopySender.sent"),
  );

  return {
    sender: CopySender.of({ sent }),
    sendDue: round.pipe(Effect.andThen(FiberMap.awaitEmpty(serving))),
  };
});
