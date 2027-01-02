import {
  CLI_RELEASE_CHECKSUMS_FILE,
  cliArchiveFileName,
  cliReleaseIndexPageUrl,
  newestCliReleaseVersion,
} from "@t3tools/shared/cliRelease";
import { NO_RELEASE_VERSION } from "@t3tools/shared/productName";
import type { RemoteT3RunnerOptions } from "@t3tools/ssh/tunnel";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const ReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.optional(Schema.Boolean),
    assets: Schema.Array(Schema.Struct({ name: Schema.String })),
  }),
);

/** GitHub answers no request without a client name. */
const RELEASE_INDEX_REQUEST = HttpClientRequest.get(cliReleaseIndexPageUrl(1)).pipe(
  HttpClientRequest.setHeaders({
    Accept: "application/vnd.github+json",
    "User-Agent": "moorage-next-desktop",
  }),
);

const newestLinuxRelease = Effect.fn("desktop.moorage.newestLinuxRelease")(function* () {
  const releases = yield* HttpClient.execute(RELEASE_INDEX_REQUEST).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(ReleaseIndex)),
    Effect.timeout("10 seconds"),
  );
  return (
    newestCliReleaseVersion(
      // The script downloads both, and an upload can be under way or have failed.
      releases.filter(({ tag_name, assets }) =>
        [
          cliArchiveFileName(tag_name.replace(/^v/, ""), "linux-x64"),
          CLI_RELEASE_CHECKSUMS_FILE,
        ].every((file) => assets.some(({ name }) => name === file)),
      ),
      "nightly",
    ) ?? NO_RELEASE_VERSION
  );
});

/**
 * Gives a computer added over SSH a release that exists. T3 Code asks for the app's own version,
 * which is T3 Code's here: the app is built from source and our releases have their own numbers.
 * The script on that computer explains NO_RELEASE_VERSION, unless Moorage Next is already there.
 */
export const makeWithReleaseToInstall = Effect.gen(function* () {
  // Every reconnect asks, and GitHub allows 60 requests an hour.
  const newest = yield* Cache.makeWith(newestLinuxRelease, {
    capacity: 1,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && exit.value !== NO_RELEASE_VERSION ? "15 minutes" : "1 minute",
  });
  return Effect.fn("desktop.moorage.withReleaseToInstall")(function* (
    resolve: Effect.Effect<RemoteT3RunnerOptions>,
  ) {
    const runner = yield* resolve;
    // A source checkout there has no version, and a mirror holds what its owner put in it.
    if (runner.nodeScriptPath || runner.releaseBaseUrl) return runner;
    const archiveVersion = yield* Cache.get(newest, undefined).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not look for Moorage Next's releases.", { cause }).pipe(
          Effect.as(NO_RELEASE_VERSION),
        ),
      ),
    );
    return { ...runner, archiveVersion };
  });
});
