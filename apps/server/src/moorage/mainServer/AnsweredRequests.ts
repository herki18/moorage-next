import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as MoorageDatabase from "../MoorageDatabase.ts";
import { MainServerAnswer } from "./Served.ts";

/** Far longer than anybody asks again for a lost reply. */
const KEPT_FOR_MS = Duration.toMillis(Duration.days(1));

const AnswerJson = Schema.fromJsonString(MainServerAnswer);
const encodeAnswer = Schema.encodeEffect(AnswerJson);
const decodeAnswer = Schema.decodeEffect(AnswerJson);

export const unavailable = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "The main server could not note this request, so it changed nothing. Its log says more.",
});

/**
 * What linked servers asked for and were answered. A request is noted before it runs and its
 * answer after, in another database than what it changes. So one that was cut off in between is
 * never run again: whether it saved anything is then not known, and the answer says so.
 */
export class AnsweredRequests extends Context.Service<
  AnsweredRequests,
  {
    /** The answer `id` got before, also in an earlier run of this server, or else `run`'s. */
    readonly once: (
      id: string,
      run: Effect.Effect<MainServerAnswer>,
    ) => Effect.Effect<MainServerAnswer, OrchestratorMcpFailure>;
  }
>()("t3/moorage/mainServer/AnsweredRequests") {}

const make = Effect.gen(function* () {
  const { sql } = yield* MoorageDatabase.MoorageDatabase;
  // Asked again while it still runs, a request waits for the answer.
  const lock = yield* KeyedLock.make<string>();

  const failed = (cause: unknown) =>
    Effect.logWarning("Could not note a linked server's request", { cause }).pipe(
      Effect.andThen(Effect.fail(unavailable)),
    );

  return AnsweredRequests.of({
    once: Effect.fn("AnsweredRequests.once")((id, run) =>
      lock.withLock(
        id,
        // A connection that is lost meanwhile must not stop it halfway.
        Effect.gen(function* () {
          const before = yield* Effect.gen(function* () {
            const at = yield* Clock.currentTimeMillis;
            yield* sql`DELETE FROM answered_requests WHERE at < ${at - KEPT_FOR_MS}`;
            const added = yield* sql`
              INSERT INTO answered_requests ${sql.insert({ id, at })}
              ON CONFLICT (id) DO NOTHING RETURNING id
            `;
            if (added.length > 0) return undefined;
            const [row] = yield* sql<{ readonly answer_json: string | null }>`
              SELECT answer_json FROM answered_requests WHERE id = ${id}
            `;
            return row?.answer_json == null
              ? { outcome: "unsure" as const }
              : yield* decodeAnswer(row.answer_json);
          }).pipe(Effect.catch(failed));
          if (before !== undefined) return before;
          const answer = yield* run;
          yield* encodeAnswer(answer).pipe(
            Effect.flatMap(
              (json) => sql`UPDATE answered_requests SET answer_json = ${json} WHERE id = ${id}`,
            ),
            // It is saved, and this reply still says so.
            Effect.catch((cause) =>
              Effect.logWarning("Could not keep the answer to a linked server", { cause }),
            ),
          );
          return answer;
        }).pipe(Effect.uninterruptible),
      ),
    ),
  });
});

export const layer = Layer.effect(AnsweredRequests, make);
