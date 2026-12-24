import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

export const DRAIN_HELD_EFFECT_TYPES = [
  "provider-turn.start",
  "provider-turn.steer",
  "provider-runtime.continue",
] as const;

/** Effects that must keep their place behind a turn start the drain holds on the same thread. */
export const DRAIN_ORDER_SENSITIVE_EFFECT_TYPES = [
  "provider-thread.rollback",
  "provider-session.apply-model-selection",
] as const;

/**
 * The one rule for which runs may start during a drain: sent with Send now, a child its running
 * parent waits for (not one from a linked machine), or a turn whose restart was asked for before the
 * drain, since nothing asks for one during it.
 */
export const mayStartDuringDrainSql = (
  sql: SqlClient.SqlClient,
  runId: Statement.Fragment,
  sentNow: ReadonlySet<RunId>,
): Statement.Fragment => sql`(
  ${sentNow.size === 0 ? sql`1 = 0` : sql`${runId} IN ${sql.in([...sentNow])}`}
  OR EXISTS (
    SELECT 1
    FROM orchestration_v2_projection_runs AS restarted_run
    JOIN orchestration_v2_effect_outbox AS restart
      ON restart.thread_id = restarted_run.thread_id
        AND restart.status IN ('pending', 'running')
    WHERE restarted_run.run_id = ${runId}
      AND restart.effect_type = 'provider-turn.restart'
      AND json_extract(restart.payload_json, '$.runId') = ${runId}
  )
  OR EXISTS (
    SELECT 1
    FROM orchestration_v2_projection_runs AS child_run
    JOIN orchestration_v2_projection_threads AS child_thread
      ON child_thread.thread_id = child_run.thread_id
    JOIN orchestration_v2_projection_messages AS child_msg
      ON child_msg.message_id = json_extract(child_run.payload_json, '$.userMessageId')
    WHERE child_run.run_id = ${runId}
      AND json_valid(child_run.payload_json)
      AND json_valid(child_thread.payload_json)
      AND json_valid(child_msg.payload_json)
      AND json_extract(child_msg.payload_json, '$.createdBy') = 'agent'
      AND json_extract(child_msg.payload_json, '$.scheduledTaskId') IS NULL
      AND json_extract(child_thread.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_runs AS parent_run
        WHERE parent_run.thread_id = COALESCE(
          json_extract(child_thread.payload_json, '$.lineage.parentThreadId'),
          json_extract(child_msg.payload_json, '$.senderThreadId')
        )
          AND parent_run.status IN ('preparing', 'running')
      )
  )
)`;

interface DrainGateState {
  readonly draining: boolean;
  readonly inFlightAdmissions: number;
  readonly drainedWaiters: ReadonlyArray<Deferred.Deferred<void>>;
  readonly steerMessageIds: ReadonlySet<MessageId>;
  readonly sentNow: ReadonlySet<RunId>;
}

const INITIAL_STATE: DrainGateState = {
  draining: false,
  inFlightAdmissions: 0,
  drainedWaiters: [],
  steerMessageIds: new Set(),
  sentNow: new Set(),
};

/**
 * Atomic admission gate for server update drains.
 *
 * `beginDrain` stops new turns from being claimed and awaits every in-flight
 * `starting -> running` commit, so no turn can sneak in after it returns.
 */
export class UpdateDrainGate extends Context.Service<
  UpdateDrainGate,
  {
    readonly isDraining: Effect.Effect<boolean>;
    readonly beginDrain: Effect.Effect<void>;
    readonly endDrain: Effect.Effect<void>;
    /** Whether a drain keeps this run from starting. */
    readonly holds: (runId: RunId) => Effect.Effect<boolean>;
    /** Runs `effect`, the run's move to running, unless a drain holds it; `none` means it did not run. */
    readonly withTurnAdmission: <A, E, R>(
      runId: RunId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<Option.Option<A>, E, R>;
    /** Lets these runs start although the drain goes on. */
    readonly sendNow: (runIds: ReadonlyArray<RunId>) => Effect.Effect<void>;
    readonly sentNow: Effect.Effect<ReadonlySet<RunId>>;
    /** Remembers a message originally submitted as a steer while draining. */
    readonly recordSteerMessage: (messageId: MessageId) => Effect.Effect<void>;
    readonly isSteerMessage: (messageId: MessageId) => Effect.Effect<boolean>;
  }
>()("t3/orchestration-v2/UpdateDrainGate") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lock = yield* Semaphore.make(1);
  const stateRef = yield* Ref.make<DrainGateState>(INITIAL_STATE);

  const isDraining = Ref.get(stateRef).pipe(Effect.map((state) => state.draining));

  const holds = Effect.fn("UpdateDrainGate.holds")(function* (runId: RunId) {
    const { draining, sentNow } = yield* Ref.get(stateRef);
    if (!draining || sentNow.has(runId)) return false;
    return yield* sql`
      SELECT 1 WHERE ${mayStartDuringDrainSql(sql, sql`${runId}`, sentNow)}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length === 0),
      Effect.orElseSucceed(() => true),
    );
  });

  const beginDrain = Effect.fn("UpdateDrainGate.beginDrain")(function* () {
    const waiter = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (current.inFlightAdmissions === 0) {
          yield* Ref.set(stateRef, { ...current, draining: true });
          return undefined;
        }
        const deferred = yield* Deferred.make<void>();
        yield* Ref.set(stateRef, {
          ...current,
          draining: true,
          drainedWaiters: [...current.drainedWaiters, deferred],
        });
        return deferred;
      }),
    );
    if (waiter !== undefined) {
      yield* Deferred.await(waiter);
    }
  });

  const endDrain = Effect.fn("UpdateDrainGate.endDrain")(function* () {
    const { drainedWaiters } = yield* lock.withPermits(1)(
      Ref.getAndUpdate(stateRef, ({ inFlightAdmissions }) => ({
        ...INITIAL_STATE,
        inFlightAdmissions,
      })),
    );
    yield* Effect.forEach(drainedWaiters, (deferred) => Deferred.succeed(deferred, undefined), {
      discard: true,
    });
  });

  const withTurnAdmission: UpdateDrainGate["Service"]["withTurnAdmission"] = (runId, effect) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const admitted = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (yield* holds(runId)) return false;
            yield* Ref.update(stateRef, (current) => ({
              ...current,
              inFlightAdmissions: current.inFlightAdmissions + 1,
            }));
            return true;
          }),
        );
        if (!admitted) return Option.none();
        return yield* restore(effect).pipe(
          Effect.asSome,
          Effect.ensuring(
            lock.withPermits(1)(
              Effect.gen(function* () {
                const current = yield* Ref.get(stateRef);
                const inFlightAdmissions = current.inFlightAdmissions - 1;
                const drained = inFlightAdmissions === 0;
                yield* Ref.set(stateRef, {
                  ...current,
                  inFlightAdmissions,
                  drainedWaiters: drained ? [] : current.drainedWaiters,
                });
                yield* Effect.forEach(
                  drained ? current.drainedWaiters : [],
                  (deferred) => Deferred.succeed(deferred, undefined),
                  { discard: true },
                );
              }),
            ),
          ),
        );
      }),
    );

  const sendNow = Effect.fn("UpdateDrainGate.sendNow")((runIds: ReadonlyArray<RunId>) =>
    Ref.update(stateRef, (current) =>
      current.draining
        ? { ...current, sentNow: new Set([...current.sentNow, ...runIds]) }
        : current,
    ),
  );

  const recordSteerMessage = Effect.fn("UpdateDrainGate.recordSteerMessage")(
    (messageId: MessageId) =>
      Ref.update(stateRef, (current) => ({
        ...current,
        steerMessageIds: new Set([...current.steerMessageIds, messageId]),
      })),
  );

  const isSteerMessage = Effect.fn("UpdateDrainGate.isSteerMessage")((messageId: MessageId) =>
    Ref.get(stateRef).pipe(Effect.map((state) => state.steerMessageIds.has(messageId))),
  );

  return UpdateDrainGate.of({
    isDraining,
    beginDrain: beginDrain(),
    endDrain: endDrain(),
    holds,
    withTurnAdmission,
    sendNow,
    sentNow: Ref.get(stateRef).pipe(Effect.map((state) => state.sentNow)),
    recordSteerMessage,
    isSteerMessage,
  });
});

export const layer = Layer.effect(UpdateDrainGate, make);
