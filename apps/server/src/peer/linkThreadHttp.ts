import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  PEER_LINK_THREADS_ROUTE,
  PeerLinkThreadsResult,
} from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import { ThreadViewers } from "../orchestration-v2/ThreadViewers.ts";
import * as ServerSettings from "../serverSettings.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import { linkedSnapshotHash } from "./linkedSnapshotHash.ts";

/** How soon an open stream ends after its link is revoked here. */
const ACCESS_RECHECK_INTERVAL = Duration.seconds(30);
const NO_STORE = { "cache-control": "no-store" };

// The owner's thread types hold DateTime values; the JSON codec writes them as strings.
const encodeStreamItem = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
const encodeHistoryPage = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const encodeItem = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const encodeThreads = Schema.encodeEffect(Schema.toCodecJson(PeerLinkThreadsResult));

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/**
 * Admits a peer link's session, as `/mcp` does: no browser origin, the link's own bearer, and no
 * managed policy turning links off here. Every access level may read, as each reads through `/mcp`.
 */
const admitSession = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  // Verifying renews the link's session, as each `/mcp` call does.
  const verify = auth.authenticateMcpClient(request).pipe(Effect.option);
  const client = yield* verify;
  if (client._tag === "None") return refusal(401, "unauthorized");
  if (!client.value.peerLink) return refusal(403, "not_a_link_session");
  if (settings.managedPolicy?.limits?.linkedEnvironments === false) {
    return refusal(403, "linked_environments_off");
  }
  return {
    params: new URLSearchParams(request.url.split("?", 2)[1] ?? ""),
    linkExpiresAt: client.value.linkExpiresAt,
    verify,
  };
});

/** Admits a link's session to one thread that is still here. */
const admitLink = Effect.gen(function* () {
  const session = yield* admitSession;
  if (HttpServerResponse.isHttpServerResponse(session)) return session;
  const { params, verify } = session;
  const threadId = params.get("thread");
  if (!threadId) return refusal(400, "invalid_request");
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell = yield* threads.getThreadShell(ThreadId.make(threadId)).pipe(Effect.option);
  if (shell._tag === "None") return refusal(500, "thread_read_failed");
  if (shell.value === null || shell.value.deletedAt !== null) {
    return refusal(404, "thread_not_found");
  }
  return {
    threadId: shell.value.id,
    params,
    linkExpiresAt: session.linkExpiresAt,
    /** Completes once the link's session no longer admits it. */
    revoked: verify.pipe(
      Effect.repeat({
        schedule: Schedule.spaced(ACCESS_RECHECK_INTERVAL),
        until: (current) => current._tag === "None",
      }),
    ),
  };
});

const withLinkExpiry = (
  response: HttpServerResponse.HttpServerResponse,
  linkExpiresAt: DateTime.Utc | undefined,
) =>
  linkExpiresAt === undefined
    ? response
    : HttpServerResponse.setHeader(
        response,
        McpInvocationContext.LINK_EXPIRES_AT_HEADER,
        DateTime.formatIso(linkExpiresAt),
      );

// The owner's thread subscription with a bounded snapshot: the same items, in the same order.
const streamRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_STREAM_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const viewers = yield* ThreadViewers;
    const ifSnapshotMatches = admitted.params.get("ifSnapshotMatches");
    const items = yield* subscribeOrchestrationV2Thread({
      threadId: admitted.threadId,
      acceptBoundedSnapshot: true,
      ...(admitted.params.get("compactTurnItems") === "1" ? { acceptCompactTurnItems: true } : {}),
      ...(admitted.params.get("dedupeBodies") === "1" ? { acceptDedupedBodies: true } : {}),
      ...(admitted.params.get("compactIds") === "1" ? { acceptCompactIds: true } : {}),
      ...(admitted.params.get("textDeltas") === "1" ? { acceptTextDeltas: true } : {}),
      ...(admitted.params.get("compactItemBodies") === "1"
        ? { acceptCompactItemBodies: true }
        : {}),
    }).pipe(Effect.option);
    if (items._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      eventStreamResponse(
        Stream.unwrap(viewers.view(admitted.threadId).pipe(Effect.as(items.value))).pipe(
          // A failed read closes the response; the linking environment reports it and reconnects.
          Stream.catchCause(() => Stream.empty),
          Stream.interruptWhen(admitted.revoked),
        ),
        (item) => {
          if (!ifSnapshotMatches || item.kind !== "snapshot") return encodeStreamItem(item);
          // Compare after the owner's normal projection, compaction and delta seeding.
          return encodeStreamItem(item).pipe(
            Effect.filterOrElse(
              (json) => linkedSnapshotHash(json) !== ifSnapshotMatches,
              () => encodeStreamItem({ kind: "synchronized" }),
            ),
          );
        },
      ),
      admitted.linkExpiresAt,
    );
  }),
);

const historyRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_HISTORY_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const cursor = admitted.params.get("cursor");
    if (!cursor) return refusal(400, "invalid_request");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const compactIds = admitted.params.get("compactIds") === "1";
    const body = yield* threads.getThreadHistoryPage(admitted.threadId, cursor).pipe(
      Effect.map((page) => (compactIds ? { ...page, idTable: true as const } : page)),
      Effect.flatMap(encodeHistoryPage),
      Effect.option,
    );
    if (body._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

const itemRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_ITEM_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const itemId = admitted.params.get("item");
    if (!itemId) return refusal(400, "invalid_request");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const body = yield* threads
      .getTurnItem({ threadId: admitted.threadId, itemId: TurnItemId.make(itemId) })
      .pipe(Effect.flatMap(encodeItem), Effect.option);
    if (body._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

/** The most threads one list carries. */
const THREAD_LIST_LIMIT = 200;

const SHELF_ORDER = { open: 0, snoozed: 1, settled: 2 } as const;

/** Open threads first, so the limit never drops one for a finished thread; newest first in each. */
const byShelf = <T extends { readonly updatedAt: DateTime.Utc }>(
  shelfOf: (thread: T) => keyof typeof SHELF_ORDER,
) =>
  Order.combine(
    Order.mapInput(Order.Number, (thread: T) => SHELF_ORDER[shelfOf(thread)]),
    Order.mapInput(Order.flip(DateTime.Order), (thread: T) => thread.updatedAt),
  );

// Active top-level threads: what the owner's sidebar would list.
const threadsRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREADS_ROUTE,
  Effect.gen(function* () {
    const session = yield* admitSession;
    if (HttpServerResponse.isHttpServerResponse(session)) return session;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const body = yield* Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const active = yield* threads.listProjectThreads({ includeSubagents: false });
      // Only a shell says whether a snooze still holds; building one is the costly part.
      const listed = active
        .toSorted(
          byShelf((thread) =>
            thread.settledOverride === "settled"
              ? "settled"
              : thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs
                ? "snoozed"
                : "open",
          ),
        )
        .slice(0, THREAD_LIST_LIMIT);
      const [snapshot, projectShells] = yield* Effect.all([
        threads.getShellSnapshot({ location: "active", threadIds: listed.map(({ id }) => id) }),
        projects.listShells(),
      ]);
      const projectTitles = new Map(projectShells.map((project) => [project.id, project.title]));
      const shelfOf = (thread: (typeof snapshot.threads)[number]) =>
        thread.settledOverride === "settled"
          ? "settled"
          : isSnoozed(thread, nowMs)
            ? "snoozed"
            : "open";
      return yield* encodeThreads({
        threads: snapshot.threads.toSorted(byShelf(shelfOf)).map((thread) => {
          const shelf = shelfOf(thread);
          return {
            id: thread.id,
            title: thread.title,
            projectTitle: projectTitles.get(thread.projectId) ?? null,
            working: thread.activeRunId !== null,
            ...(shelf === "open" ? {} : { shelf }),
            updatedAt: thread.updatedAt,
          };
        }),
        truncated: active.length > THREAD_LIST_LIMIT,
      });
    }).pipe(Effect.option);
    if (body._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE }),
      session.linkExpiresAt,
    );
  }),
);

/** What an environment serves of its threads to the environments linked to it. */
export const layer = Layer.mergeAll(streamRoute, historyRoute, itemRoute, threadsRoute);
