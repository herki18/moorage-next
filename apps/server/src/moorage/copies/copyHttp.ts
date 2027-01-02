import {
  MOORAGE_COPIES_ROUTE,
  MOORAGE_COPY_BLOBS_ROUTE,
  MOORAGE_COPY_MAX_BLOB_BYTES,
  MOORAGE_COPY_MAX_BYTES,
  type MoorageCopyRefusal,
  MoorageCopyRequest,
} from "@t3tools/contracts/moorageCopies";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeClaims } from "../mainServer/claims.ts";
import { makeIsMainServer } from "../mainServer/MainServerChoice.ts";
import { refusedByPolicy } from "./copyPolicy.ts";
import { RECEIVED_COPIES } from "./kinds.ts";
import * as ReceivedCopies from "./ReceivedCopies.ts";

const NO_STORE = { "cache-control": "no-store" };
const refusal = (status: number, error: string, more: Omit<MoorageCopyRefusal, "error"> = {}) =>
  HttpServerResponse.jsonUnsafe({ error, ...more }, { status, headers: NO_STORE });

const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(MoorageCopyRequest));

/**
 * Admits a link that may change what agents here are told: a copy is text and scripts every thread
 * follows, also one in full access, so only a link that already runs commands as this user may
 * send one.
 */
const admitSender = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const client = yield* auth.authenticateMcpClient(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () =>
      Effect.succeed(refusal(401, "unauthorized")),
    ),
    // Not a 401: the sender would take its link for ended.
    Effect.catch((cause) =>
      Effect.logWarning("Could not check a link's session", { cause }).pipe(
        Effect.as(refusal(503, "session_check_failed")),
      ),
    ),
  );
  if (HttpServerResponse.isHttpServerResponse(client)) return client;
  if (!client.peerLink) return refusal(403, "not_a_link_session");
  const settings = yield* ServerSettings.ServerSettingsService;
  const denied = refusedByPolicy(settings.managedPolicy);
  if (denied !== null) return refusal(403, denied);
  if (client.access !== "full-access") return refusal(403, "not_a_full_access_link");
  const copies = yield* Effect.serviceOption(ReceivedCopies.ReceivedCopies);
  if (Option.isNone(copies)) return refusal(503, "storage_unavailable");
  return { request, client, copies: copies.value };
});

type Admitted = Exclude<Effect.Success<typeof admitSender>, HttpServerResponse.HttpServerResponse>;

/** Reads a body no larger than `most`; a declared length over it is refused unread. */
const readBounded = <A, E>(
  request: HttpServerRequest.HttpServerRequest,
  read: Effect.Effect<A, E>,
  most: number,
) =>
  Number(request.headers["content-length"] ?? "0") > most
    ? Effect.succeedNone
    : read.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(most)),
        Effect.option,
      );

const answer = Effect.fn("copyHttp.answer")(function* <E, R>(
  use: (admitted: Admitted) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) {
  const admitted = yield* admitSender;
  if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
  const response = yield* use(admitted);
  const { linkExpiresAt } = admitted.client;
  return linkExpiresAt === undefined
    ? response
    : HttpServerResponse.setHeader(
        response,
        McpInvocationContext.LINK_EXPIRES_AT_HEADER,
        DateTime.formatIso(linkExpiresAt),
      );
});

const notKept = (cause: ReceivedCopies.CopiesUnavailableError) =>
  Effect.logWarning("Could not keep a copy from a linked server", { cause }).pipe(
    Effect.as(refusal(503, "storage_unavailable")),
  );
const REJECTED_STATUS = {
  link_ended: 401,
  digest_mismatch: 400,
  unknown_kind: 400,
  not_asked: 409,
} as const;
const rejected = ({ reason }: ReceivedCopies.CopyRejectedError) =>
  Effect.succeed(refusal(REJECTED_STATUS[reason], reason));

const copyRoute = HttpRouter.add(
  "POST",
  MOORAGE_COPIES_ROUTE,
  answer(
    Effect.fnUntraced(function* ({ request, client, copies }) {
      const text = yield* readBounded(request, request.text, MOORAGE_COPY_MAX_BYTES);
      if (Option.isNone(text)) return refusal(413, "too_large");
      const copy = yield* decodeRequest(text.value).pipe(Effect.option);
      if (Option.isNone(copy)) return refusal(400, "invalid_request");
      const { kind, body, from } = copy.value;
      if (yield* yield* makeIsMainServer) {
        const claims = yield* makeClaims;
        const heard =
          from.claim?.environmentId === from.environmentId
            ? yield* claims.hear(from.claim, client.sessionId)
            : "stay";
        if (heard !== "join") {
          const claim = yield* claims.claim;
          return refusal(409, "keeps_its_own", claim === null ? {} : { claim });
        }
      }
      const reader = RECEIVED_COPIES.get(kind);
      if (reader === undefined) return refusal(400, "unknown_kind");
      // A copy no thread here could use must not take the place of one they can.
      if (body !== undefined && Option.isNone(yield* reader.read(body).pipe(Effect.option)))
        return refusal(400, "unknown_kind");
      return yield* copies.offer(copy.value, client.sessionId).pipe(
        Effect.map((given) => HttpServerResponse.jsonUnsafe(given, { headers: NO_STORE })),
        Effect.catchTags({
          CopyFromOtherHomeError: ({ by, main }) =>
            Effect.succeed(
              refusal(409, "other_home", {
                by,
                ...(main === undefined
                  ? {}
                  : {
                      main: {
                        id: main.id,
                        environmentId: main.environmentId,
                        label: main.label,
                        chosenAt: main.chosenAt,
                        over: main.over,
                      },
                    }),
              }),
            ),
          CopyRejectedError: rejected,
          CopiesUnavailableError: notKept,
        }),
      );
    }),
  ),
);

const blobRoute = HttpRouter.add(
  "POST",
  `${MOORAGE_COPY_BLOBS_ROUTE}/:digest`,
  answer(
    Effect.fnUntraced(function* ({ request, client, copies }) {
      if (yield* yield* makeIsMainServer) return refusal(409, "keeps_its_own");
      const { digest = "" } = yield* HttpRouter.params;
      const bytes = yield* readBounded(request, request.arrayBuffer, MOORAGE_COPY_MAX_BLOB_BYTES);
      if (Option.isNone(bytes)) return refusal(413, "too_large");
      return yield* copies
        .keepBlob(digest, new Uint8Array(bytes.value), client.sessionId)
        .pipe(
          Effect.as(HttpServerResponse.empty({ status: 204, headers: NO_STORE })),
          Effect.catchTags({ CopyRejectedError: rejected, CopiesUnavailableError: notKept }),
        );
    }),
  ),
);

/** Where the server that keeps Products leaves its copies, over its link to this one. */
export const layer = Layer.merge(copyRoute, blobRoute);
