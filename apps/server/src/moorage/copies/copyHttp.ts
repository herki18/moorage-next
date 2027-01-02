import {
  MOORAGE_COPIES_ROUTE,
  MOORAGE_COPY_BLOBS_ROUTE,
  MOORAGE_COPY_MAX_BLOB_BYTES,
  MOORAGE_COPY_MAX_BYTES,
  MoorageCopyRequest,
} from "@t3tools/contracts/moorageCopies";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { type AdmittedLink, answerLink, NO_STORE, readBounded, refusal } from "../linkRoutes.ts";
import { makeClaims } from "../mainServer/claims.ts";
import { makeIsMainServer } from "../mainServer/MainServerChoice.ts";
import { RECEIVED_COPIES } from "./kinds.ts";
import * as ReceivedCopies from "./ReceivedCopies.ts";

const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(MoorageCopyRequest));

/**
 * A copy is text and scripts every thread here follows, also one in full access, so only a link that
 * already runs commands as this user may send one.
 */
const answer = <E, R>(
  use: (
    admitted: AdmittedLink & { readonly copies: ReceivedCopies.ReceivedCopies["Service"] },
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  answerLink((admitted) =>
    Effect.gen(function* () {
      const copies = yield* Effect.serviceOption(ReceivedCopies.ReceivedCopies);
      if (Option.isNone(copies)) return refusal(503, "storage_unavailable");
      return yield* use({ ...admitted, copies: copies.value });
    }),
  );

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
