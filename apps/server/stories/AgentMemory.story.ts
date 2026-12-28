import { assert, describe, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Agent memory", () => {
  it.effect.each([
    { awaited: true, outOfMemory: false },
    { awaited: true, outOfMemory: true },
    { awaited: false, outOfMemory: true },
  ])(
    "records lost background work on idle session exit, says if memory was why, and wakes only when awaited ($awaited, $outOfMemory)",
    ({ awaited, outOfMemory }) => {
      const name = `idle-exit-bg-${String(awaited)}-${String(outOfMemory)}`;
      const idleExitStory = Story.make({
        name,
        providers: {
          claudeAgent: { driver: "claudeAgent", backgroundTasksEndWithProcess: true },
        },
      });
      const t1 = Thread.ref(name);
      const taskId = "b8sleep180";
      return idleExitStory(
        Story.runningTurn(t1, "Sleep 180 seconds in the background and wait for it."),
        Story.emit(
          Provider.backgroundTasks(t1, [
            {
              taskId,
              kind: "command",
              description: "sleep 180",
              ...(awaited ? { awaited: true } : {}),
            },
          ]),
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.emit(Provider.streamEnded(t1)),
        ...(awaited
          ? [
              Story.turnStarts(
                t1,
                new RegExp(
                  `process ${outOfMemory ? "ran out of memory and ended" : "exited"}, and[^]*${taskId}`,
                ),
              ),
              Story.emit(Provider.turnCompleted(t1)),
              Story.runs(t1, ["completed", "completed"]),
            ]
          : [Story.runs(t1, ["completed"])]),
        Story.projection(t1, (p) => {
          assert.deepEqual(
            p.runs[0]?.restartCancelledBackgroundWork?.map((work) => work.id),
            [taskId],
          );
          assert.equal(p.messages.filter((message) => message.createdBy === "user").length, 1);
        }),
      ).pipe(
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          oomKilled: () => Effect.succeed(outOfMemory),
        }),
      );
    },
  );
});
