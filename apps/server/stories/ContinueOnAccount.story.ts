import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { threadShellFromProjection } from "../src/orchestration-v2/ProjectionStore.ts";
import { limitRecoveryCommand } from "../src/orchestration-v2/usageLimitRecovery.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import { projectionOf } from "../testkit/story/ThreadCommands.ts";

const work = { instanceId: ProviderInstanceId.make("work"), model: "gpt-5.4" };
// As Codex and Claude report.
const resumes = {
  driver: "codex",
  supportsResumeTurn: true,
  capabilities: { turns: { supportsNativeResume: true } },
} as const;
const spare = { instanceId: ProviderInstanceId.make("spare"), model: "gpt-5.4" };

describe("Spec: Continue on another account", () => {
  it.effect.each(["the session", "a summary"] as const)(
    "a used-up thread set to resume at its reset continues on another account with %s, once",
    (carries) => {
      const shared = carries === "the session";
      const story = Story.make({
        name: `continue-on-account-${shared ? "session" : "summary"}`,
        defaultModel: work,
        providers: {
          work: { ...resumes, continuationKey: "codex:home:one" },
          spare: { ...resumes, continuationKey: `codex:home:${shared ? "one" : "two"}` },
        },
      });
      const { work: stopped, spare: other } = story.providers;
      const t1 = Thread.ref(`continue-on-${shared ? "session" : "summary"}`);
      return story(
        Story.runningTurn(t1, "find the bug"),
        Story.emit(Provider.assistantMessage(t1, "ROOT_CAUSE_XYZ")),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Usage limit reached",
            class: "usage_limit",
            resetInMs: 60 * 60_000,
          }),
        ),
        Story.when({
          _tag: "CommandBuilder",
          label: "resume at reset",
          threadId: t1,
          build: Effect.fn("Story.limitRecovery")(function* (ctx, threadId) {
            const shell = threadShellFromProjection(
              yield* projectionOf(ctx.orchestrator, threadId),
            );
            const command = limitRecoveryCommand(
              shell,
              true,
              DateTime.toEpochMillis(yield* DateTime.now),
            );
            assert.isNotNull(command);
            return command;
          }),
        }),
        Story.projection(t1, (p) => assert.isTrue(p.thread.limitRecovery?.autoResume)),

        Story.when(Thread.continue(t1, { modelSelection: spare })),
        Story.call(stopped.unloadThread, { threadId: t1 }),
        Story.succeed(stopped.unloadThread),
        ...(shared
          ? [
              Story.call(other.resumeTurn, { threadId: t1 }),
              Story.succeed(other.resumeTurn),
              Story.emit(Provider.turnRunning(t1)),
            ]
          : Story.turnStarts(t1, /ROOT_CAUSE_XYZ/, { provider: other })),
        Story.emit(Provider.turnCompleted(t1)),

        Story.advance("2 hours"),
        Story.resumeQueuedRuns(),
        Story.projection(t1, (p) => {
          assert.deepEqual(p.thread.modelSelection, spare);
          assert.equal(p.contextHandoffs.length, shared ? 0 : 1);
          const now = DateTime.toEpochMillis(p.thread.updatedAt) + 2 * 60 * 60_000;
          assert.isNull(limitRecoveryCommand(threadShellFromProjection(p), true, now));
        }),
        Story.runs(t1, ["failed", "completed"]),
      );
    },
  );
});
