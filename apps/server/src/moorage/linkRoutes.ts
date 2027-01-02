import type { MoorageCopyRefusal } from "@t3tools/contracts/moorageCopies";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import { refusedByPolicy } from "./copies/copyPolicy.ts";

export const NO_STORE = { "cache-control": "no-store" };
/** `more` is what the sender's schema of a refusal knows besides. */
export const refusal = (
  status: number,
  error: string,
  more: Omit<MoorageCopyRefusal, "error"> = {},
) => HttpServerResponse.jsonUnsafe({ error, ...more }, { status, headers: NO_STORE });

/** Admits a link that already may do everything here as this user. */
const admitLink = Effect.gen(function* () {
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
  return { request, client };
});

export type AdmittedLink = Exclude<
  Effect.Success<typeof admitLink>,
  HttpServerResponse.HttpServerResponse
>;

/** The answer to a linked server with full access. It also tells that server how long its link lasts. */
export const answerLink = Effect.fn("moorage.answerLink")(function* <E, R>(
  use: (admitted: AdmittedLink) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) {
  const admitted = yield* admitLink;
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

/** Reads a body no larger than `most`; a declared length over it is refused unread. */
export const readBounded = <A, E>(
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
