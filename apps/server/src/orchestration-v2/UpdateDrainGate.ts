import type { MessageId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

export const DRAIN_HELD_EFFECT_TYPES = [
  "provider-turn.start",
  "provider-turn.restart",
  "provider-turn.steer",
  "provider-runtime.continue",
] as const;

/**
 * Effects whose per-thread ordering relative to an earlier pending turn start must stay intact
 * even while that turn start is held by an update drain.
 */
export const DRAIN_ORDER_SENSITIVE_EFFECT_TYPES = [
  "provider-thread.rollback",
  "provider-session.apply-model-selection",
] as const;

/**
 * SQL predicate for whether a `provider-turn.start` outbox row belongs to a child/subagent run
 * spawned by an agent on behalf of an already running parent turn. Those starts are admitted
 * during a drain so parents waiting on delegated children can finish before the deadline.
 * Children delegated from a linked machine stay held: their parent is remote and cannot deadlock this drain.
 */
export const isAdmittedChildTurnStartEffectSql = (
  sql: SqlClient.SqlClient,
  alias: "candidate" | "active",
): Statement.Fragment => {
  const effectType = alias === "candidate" ? sql`candidate.effect_type` : sql`active.effect_type`;
  const payloadJson =
    alias === "candidate" ? sql`candidate.payload_json` : sql`active.payload_json`;
  return sql`(
    ${effectType} = 'provider-turn.start'
    AND EXISTS (
      SELECT 1
      FROM orchestration_v2_projection_runs AS child_run
      JOIN orchestration_v2_projection_threads AS child_thread
        ON child_thread.thread_id = child_run.thread_id
      JOIN orchestration_v2_projection_messages AS child_msg
        ON child_msg.message_id = json_extract(child_run.payload_json, '$.userMessageId')
      WHERE child_run.run_id = json_extract(${payloadJson}, '$.runId')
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
};

/**
 * SQL predicate matching `isAdmittedChildTurnStartEffectSql` against already-joined `run`, `thread`,
 * and `msg` rows in `ServerUpdateDrain.readWorkSnapshot`.
 */
export const isAdmittedChildRunRowSql = (sql: SqlClient.SqlClient): Statement.Fragment => sql`(
  json_valid(thread.payload_json)
  AND json_valid(msg.payload_json)
  AND json_extract(msg.payload_json, '$.createdBy') = 'agent'
  AND json_extract(msg.payload_json, '$.scheduledTaskId') IS NULL
  AND json_extract(thread.payload_json, '$.lineage.relationshipToParent') = 'subagent'
  AND EXISTS (
    SELECT 1
    FROM orchestration_v2_projection_runs AS parent_run
    WHERE parent_run.thread_id = COALESCE(
      json_extract(thread.payload_json, '$.lineage.parentThreadId'),
      json_extract(msg.payload_json, '$.senderThreadId')
    )
      AND parent_run.status IN ('preparing', 'running')
  )
)`;

interface DrainGateState {
  readonly draining: boolean;
  readonly inFlightAdmissions: number;
  readonly drainedWaiters: ReadonlyArray<Deferred.Deferred<void>>;
  readonly steerMessageIds: ReadonlySet<MessageId>;
}

const INITIAL_STATE: DrainGateState = {
  draining: false,
  inFlightAdmissions: 0,
  drainedWaiters: [],
  steerMessageIds: new Set(),
};

/**
 * Atomic admission gate for server update drains.
 *
 * Flipping `beginDrain` stops new turn effects from being claimed and awaits every in-flight
 * `starting -> running` commit, so no turn can sneak in after `beginDrain` returns.
 */
export class UpdateDrainGate extends Context.Service<
  UpdateDrainGate,
  {
    readonly isDraining: Effect.Effect<boolean>;
    readonly beginDrain: Effect.Effect<void>;
    readonly endDrain: Effect.Effect<void>;
    /**
     * Runs `effect` inside the turn-admission critical section if not draining (or if
     * `allowDuringDrain` is set for child work owned by an already running parent).
     * Returns `Option.none()` without executing `effect` when draining blocks admission.
     */
    readonly withTurnAdmission: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      options?: { readonly allowDuringDrain?: boolean },
    ) => Effect.Effect<Option.Option<A>, E, R>;
    /** Remembers a message originally submitted as a steer while draining. */
    readonly recordSteerMessage: (messageId: MessageId) => Effect.Effect<void>;
    readonly isSteerMessage: (messageId: MessageId) => Effect.Effect<boolean>;
  }
>()("t3/orchestration-v2/UpdateDrainGate") {}

const make = Effect.gen(function* () {
  const lock = yield* Semaphore.make(1);
  const stateRef = yield* Ref.make<DrainGateState>(INITIAL_STATE);

  const isDraining = Ref.get(stateRef).pipe(Effect.map((state) => state.draining));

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
    const waiters = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        yield* Ref.set(stateRef, {
          ...current,
          draining: false,
          drainedWaiters: [],
          steerMessageIds: new Set<MessageId>(),
        });
        return current.drainedWaiters;
      }),
    );
    yield* Effect.forEach(waiters, (deferred) => Deferred.succeed(deferred, undefined), {
      discard: true,
    });
  });

  const withTurnAdmission: UpdateDrainGate["Service"]["withTurnAdmission"] = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: { readonly allowDuringDrain?: boolean },
  ): Effect.Effect<Option.Option<A>, E, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const admitted = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* Ref.get(stateRef);
            if (current.draining && options?.allowDuringDrain !== true) return false;
            yield* Ref.set(stateRef, {
              ...current,
              inFlightAdmissions: current.inFlightAdmissions + 1,
            });
            return true;
          }),
        );
        if (!admitted) return Option.none<A>();
        return yield* restore(effect).pipe(
          Effect.asSome,
          Effect.ensuring(
            lock.withPermits(1)(
              Effect.gen(function* () {
                const current = yield* Ref.get(stateRef);
                const nextCount = Math.max(0, current.inFlightAdmissions - 1);
                const waiters = nextCount === 0 ? current.drainedWaiters : [];
                yield* Ref.set(stateRef, {
                  ...current,
                  inFlightAdmissions: nextCount,
                  drainedWaiters: nextCount === 0 ? [] : current.drainedWaiters,
                });
                yield* Effect.forEach(
                  waiters,
                  (deferred) => Deferred.succeed(deferred, undefined),
                  { discard: true },
                );
              }),
            ),
          ),
        );
      }),
    );

  const recordSteerMessage = Effect.fn("UpdateDrainGate.recordSteerMessage")(function* (
    messageId: MessageId,
  ) {
    yield* Ref.update(stateRef, (current) => {
      if (current.steerMessageIds.has(messageId)) return current;
      const next = new Set(current.steerMessageIds);
      next.add(messageId);
      return { ...current, steerMessageIds: next };
    });
  });

  const isSteerMessage = (messageId: MessageId) =>
    Ref.get(stateRef).pipe(Effect.map((state) => state.steerMessageIds.has(messageId)));

  return UpdateDrainGate.of({
    isDraining,
    beginDrain: beginDrain(),
    endDrain: endDrain(),
    withTurnAdmission,
    recordSteerMessage,
    isSteerMessage,
  });
});

export const layer = Layer.effect(UpdateDrainGate, make);
