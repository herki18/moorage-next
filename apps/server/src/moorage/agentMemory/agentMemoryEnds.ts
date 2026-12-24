import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { AgentMemoryEnd } from "@t3tools/contracts/moorageTurns";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../../config.ts";
import { forkParked } from "../../serverActivation.ts";

const KEPT = 50;
const KEPT_SECONDS = 14 * 24 * 60 * 60;

const EndsFile = Schema.fromJsonString(Schema.Array(AgentMemoryEnd));
const decode = Schema.decodeUnknownEffect(EndsFile);
const encode = Schema.encodeEffect(EndsFile);

/** What was ended for memory, the newest first. Kept in a small file, as the server may restart. */
export const make = Effect.fn("agentMemoryEnds.make")(function* (onEnd: Effect.Effect<unknown>) {
  const { memoryKills } = yield* AgentScope;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const file = path.join(stateDir, "agent-memory-ends.json");

  const nowSeconds = Clock.currentTimeMillis.pipe(Effect.map((now) => Math.floor(now / 1000)));
  const recent = (ends: ReadonlyArray<AgentMemoryEnd>, now: number) =>
    ends.filter(({ ended }) => now - ended < KEPT_SECONDS).slice(0, KEPT);

  const saved = yield* fileSystem.readFileString(file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("[]"),
    ),
    Effect.flatMap(decode),
    Effect.catch((cause) =>
      Effect.logWarning("Can't read what was ended for memory before", { cause }).pipe(
        Effect.as<ReadonlyArray<AgentMemoryEnd>>([]),
      ),
    ),
  );
  const ends = yield* SubscriptionRef.make(recent(saved, yield* nowSeconds));
  if (memoryKills === undefined) return ends;

  yield* forkParked(
    Stream.runForEach(memoryKills, (kill) =>
      Effect.gen(function* () {
        const now = yield* nowSeconds;
        const end: AgentMemoryEnd = {
          ended: now,
          agent: kill.agent,
          thread: kill.threadId === undefined ? null : ThreadId.make(kill.threadId),
          count: kill.count,
          reached: kill.reached,
          limit: kill.limitBytes ?? null,
          ...(kill.program === undefined ? {} : { program: kill.program }),
          ...(kill.agentEnded === true ? { agentEnded: true } : {}),
        };
        const next = recent([end, ...(yield* SubscriptionRef.get(ends))], now);
        yield* SubscriptionRef.set(ends, next);
        yield* onEnd;
        yield* encode(next).pipe(
          Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
          Effect.provideContext(context),
          Effect.catch((cause) =>
            Effect.logWarning("Can't keep what was ended for memory", { cause }),
          ),
        );
        // One that was told just before the server stops is still kept.
      }).pipe(Effect.uninterruptible),
    ),
  );
  return ends;
});
