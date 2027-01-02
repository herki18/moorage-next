import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";

const REQUEST_TIMEOUT = Duration.seconds(30);
/** More time for much at once: the computer has just answered as itself. */
const SLOWEST_BYTES_PER_SECOND = 50_000;

/** No answer came. */
export class LinkSilentError extends Schema.TaggedError<LinkSilentError>()("LinkSilentError", {
  cause: Schema.Defect(),
}) {}

/** Posts to a linked computer with this one's link, and notes on the link what came of it. */
export const makePostOverLink = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  // It goes to the address that answered as the linked computer and is not passed on from there.
  const httpClient = HttpClient.transform(yield* HttpClient.HttpClient, (response) =>
    response.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );

  return Effect.fn("moorage.postOverLink")(function* (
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
      const json: unknown =
        response.status === 204
          ? undefined
          : yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
      return { response, json };
    }).pipe(
      Effect.timeout(
        Duration.sum(REQUEST_TIMEOUT, Duration.seconds(bytes / SLOWEST_BYTES_PER_SECOND)),
      ),
      Effect.mapError((cause) => new LinkSilentError({ cause })),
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
      Effect.map(({ response, json }) => ({ status: response.status, json })),
    );
  });
});
