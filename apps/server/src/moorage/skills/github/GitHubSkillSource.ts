import { MoorageSkillLinkError } from "@t3tools/contracts/moorageSkills";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import { readSkillArchive } from "./skillArchive.ts";
import type { SkillLinkTarget } from "./skillLink.ts";

const REFS_TIMEOUT = Duration.seconds(20);
const ARCHIVE_TIMEOUT = Duration.seconds(90);
const MAX_REFS_BYTES = 4 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_REF_LENGTH = 256;
const COMMIT = /^[0-9a-f]{40}$/i;
/** Whole, or shortened as GitHub shows it. */
const WRITTEN_COMMIT = /^[0-9a-f]{7,40}$/i;
const USER_AGENT = { "user-agent": "t3code" };

export type GitHubRepository = Pick<SkillLinkTarget, "owner" | "name">;

export interface ResolvedSkillLink {
  readonly ref: string;
  readonly commit: string;
  /** What follows the ref in the link. */
  readonly path: string;
}

const failed = (reason: MoorageSkillLinkError["reason"]) => new MoorageSkillLinkError({ reason });

const packetLine = (text: string) =>
  `${(new TextEncoder().encode(text).byteLength + 4).toString(16).padStart(4, "0")}${text}`;

/** `ref -> commit` and the branch HEAD stands for, from an answer to Git's `ls-refs`. */
function parseRefs(bytes: Uint8Array) {
  const decoder = new TextDecoder();
  const commits = new Map<string, string>();
  let defaultRef = "HEAD";
  for (let offset = 0; offset + 4 <= bytes.byteLength;) {
    const length = Number.parseInt(decoder.decode(bytes.subarray(offset, offset + 4)), 16);
    if (!(length > 4) || offset + length > bytes.byteLength) break;
    const [commit, ref, ...attributes] = decoder
      .decode(bytes.subarray(offset + 4, offset + length))
      .trimEnd()
      .split(" ");
    offset += length;
    if (commit === undefined || ref === undefined || !COMMIT.test(commit)) continue;
    // An annotated tag is an object of its own; the commit is what it points to.
    const peeled = attributes.find((attribute) => attribute.startsWith("peeled:"))?.slice(7);
    commits.set(ref, peeled ?? commit);
    const target = attributes.find((attribute) =>
      attribute.startsWith("symref-target:refs/heads/"),
    );
    if (ref === "HEAD" && target !== undefined)
      defaultRef = target.slice("symref-target:refs/heads/".length);
  }
  return { commits, defaultRef };
}

/**
 * Public repositories on github.com, read as `git` and the download button do. That needs no
 * account and no API quota, so none of the server's GitHub credentials come near these requests.
 */
export const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  // Each archive is held in memory while it is read.
  const oneArchive = yield* Semaphore.make(1);

  const readBody = Effect.fnUntraced(function* (
    response: HttpClientResponse.HttpClientResponse,
    limit: number,
  ) {
    const { status } = response;
    if (status === 429 || (status === 403 && response.headers["retry-after"] !== undefined))
      return yield* failed("rate-limited");
    if ([401, 403, 404, 451].includes(status)) return yield* failed("not-found");
    // Neither address redirects, also not for a renamed repository, so no other host is ever asked.
    if (status !== 200) return yield* failed("unreachable");
    if (Number(response.headers["content-length"] ?? 0) > limit) return yield* failed("too-large");
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    yield* response.stream.pipe(
      Stream.runForEach((chunk) => {
        size += chunk.byteLength;
        if (size > limit) return Effect.fail(failed("too-large"));
        chunks.push(chunk);
        return Effect.void;
      }),
    );
    return new Uint8Array(Buffer.concat(chunks, size));
  });

  const request = (
    outgoing: HttpClientRequest.HttpClientRequest,
    limit: number,
    timeout: Duration.Duration,
  ) =>
    http.execute(outgoing).pipe(
      Effect.flatMap((response) => readBody(response, limit)),
      Effect.scoped,
      Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "manual",
        credentials: "omit",
      }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.timeout(timeout),
      Effect.catchTags({
        HttpClientError: () => Effect.fail(failed("unreachable")),
        TimeoutError: () => Effect.fail(failed("unreachable")),
      }),
    );

  const refs = Effect.fn("GitHubSkillSource.refs")(function* (
    { owner, name }: GitHubRepository,
    prefixes: ReadonlyArray<string>,
  ) {
    const body = [
      packetLine("command=ls-refs\n"),
      "0001",
      packetLine("peel\n"),
      packetLine("symrefs\n"),
      ...prefixes.map((prefix) => packetLine(`ref-prefix ${prefix}\n`)),
      "0000",
    ].join("");
    const bytes = yield* request(
      HttpClientRequest.post(`https://github.com/${owner}/${name}.git/git-upload-pack`, {
        headers: { ...USER_AGENT, "git-protocol": "version=2" },
      }).pipe(HttpClientRequest.bodyText(body, "application/x-git-upload-pack-request")),
      MAX_REFS_BYTES,
      REFS_TIMEOUT,
    );
    return parseRefs(bytes);
  });

  return {
    /**
     * `rest` is a ref and then a path; a branch name may hold slashes, so the longest ref wins. A
     * commit must be the newest of a branch or tag, which it then stands for: GitHub answers for
     * the commits of pull requests and forks too, as if they were the repository's own.
     */
    resolve: Effect.fn("GitHubSkillSource.resolve")(function* (
      repository: GitHubRepository,
      rest: ReadonlyArray<string>,
    ): Effect.fn.Return<ResolvedSkillLink, MoorageSkillLinkError> {
      const [first] = rest;
      if (first === undefined || first === "HEAD") {
        const { commits, defaultRef } = yield* refs(repository, ["HEAD"]);
        const commit = commits.get("HEAD");
        if (commit === undefined || defaultRef.length > MAX_REF_LENGTH)
          return yield* failed("not-found");
        return { ref: defaultRef, commit, path: rest.slice(1).join("/") };
      }
      const kind = first === "refs" && (rest[1] === "heads" || rest[1] === "tags") ? rest[1] : null;
      const named = kind === null ? rest : rest.slice(2);
      const kinds = kind === null ? ["heads", "tags"] : [kind];
      if (named.length === 0) return yield* failed("not-found");
      const { commits } = yield* refs(
        repository,
        kinds.map((each) => `refs/${each}/${named[0]}`),
      );
      for (let length = named.length; length > 0; length -= 1) {
        const ref = named.slice(0, length).join("/");
        if (ref.length > MAX_REF_LENGTH) continue;
        for (const each of kinds) {
          const commit = commits.get(`refs/${each}/${ref}`);
          if (commit !== undefined) return { ref, commit, path: named.slice(length).join("/") };
        }
      }
      if (kind !== null || !WRITTEN_COMMIT.test(first)) return yield* failed("not-found");
      const all = yield* refs(repository, ["HEAD", "refs/heads/", "refs/tags/"]);
      const newest = [...all.commits].filter(
        ([ref, commit]) =>
          /^refs\/(?:heads|tags)\//.test(ref) && commit.startsWith(first.toLowerCase()),
      );
      const [ref, commit] =
        newest.find(([each]) => each === `refs/heads/${all.defaultRef}`) ?? newest[0] ?? [];
      if (ref === undefined || commit === undefined || newest.some((each) => each[1] !== commit))
        return yield* failed("not-on-a-branch");
      const branch = ref.replace(/^refs\/(?:heads|tags)\//, "");
      if (branch.length > MAX_REF_LENGTH) return yield* failed("not-on-a-branch");
      return { ref: branch, commit, path: rest.slice(1).join("/") };
    }),

    /** The skills at or below a folder at one commit; with `only`, the one of that folder. */
    skills: Effect.fn("GitHubSkillSource.skills")(function* (
      { owner, name }: GitHubRepository,
      commit: string,
      within: { readonly folder: string; readonly only: boolean },
    ) {
      const content = yield* oneArchive.withPermits(1)(
        request(
          HttpClientRequest.get(`https://codeload.github.com/${owner}/${name}/zip/${commit}`, {
            headers: USER_AGENT,
          }),
          MAX_ARCHIVE_BYTES,
          ARCHIVE_TIMEOUT,
        ).pipe(
          Effect.flatMap((archive) =>
            Effect.tryPromise({
              try: (signal) => readSkillArchive(archive, within, signal),
              catch: () => failed("unreachable"),
            }),
          ),
        ),
      );
      if (content === null) return yield* failed("too-large");
      if (!content.found) return yield* failed("not-found");
      if (content.skills.length === 0) return yield* failed("no-skill");
      return content.skills;
    }),
  };
});
