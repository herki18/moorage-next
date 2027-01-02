import { mainServerMovingMessage } from "@t3tools/contracts/moorageProducts";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** For the changes that already run. A change is one transaction, or a few for one tool call. */
const CHANGES_END_WITHIN = Duration.seconds(30);
/** For all a move does while changes wait. */
const MOVE_ENDS_WITHIN = Duration.minutes(5);

/** Nothing was changed: the lists are on their way to another computer. */
export class ChangesPausedError extends Schema.TaggedError<ChangesPausedError>()(
  "ChangesPausedError",
  {
    /** What that computer is called. */
    to: Schema.String,
  },
) {
  override get message(): string {
    return mainServerMovingMessage(this.to);
  }
}

export const isChangesPaused = Schema.is(ChangesPausedError);

/** The move did not start, or was ended. Changes go on. */
export class PauseEndedError extends Schema.TaggedError<PauseEndedError>()("PauseEndedError", {
  reason: Schema.Literals(["already-moving", "changes-running", "too-slow"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "already-moving":
        return "The main server is already being moved.";
      case "changes-running":
        return "A change that had begun did not end, so the move did not start.";
      case "too-slow":
        return "The move took too long, so it was stopped.";
    }
  }
}

/**
 * Every change to Products, instructions, MCP servers, skills and Work Items passes here, so that a
 * move to another computer copies what nobody is changing. The pause is held in memory and lasts as
 * long as the move runs: one that fails, hangs or dies with the server leaves nothing to undo.
 */
export class ChangeGate extends Context.Service<
  ChangeGate,
  {
    /** Runs `body` as one change. A change within it belongs to it and is not stopped halfway. */
    readonly change: <A, E, R>(
      body: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ChangesPausedError, R>;
    /**
     * Runs `move` once no change runs, and refuses every new one until it has ended. A move that
     * takes too long is interrupted, and the pause lasts until it has really stopped. So what it
     * does uninterruptibly may be done although this fails: ask what was saved, not this answer.
     */
    readonly whilePaused: <A, E, R>(
      to: string,
      move: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | PauseEndedError, R>;
  }
>()("t3/moorage/mainServer/ChangeGate") {}

/** Whether the running code is part of a change that was let in. */
const WithinChange = Context.Reference<boolean>("t3/moorage/mainServer/ChangeGate/WithinChange", {
  defaultValue: () => false,
});

const make = Effect.sync(() => {
  let running = 0;
  let pause: { readonly to: string; readonly quiet: Deferred.Deferred<void> } | null = null;

  const begin = Effect.suspend(() => {
    if (pause !== null) return Effect.fail(new ChangesPausedError({ to: pause.to }));
    running += 1;
    return Effect.void;
  });
  const end = Effect.suspend(() => {
    running -= 1;
    return running === 0 && pause !== null ? Deferred.succeed(pause.quiet, undefined) : Effect.void;
  });

  const change: ChangeGate["Service"]["change"] = Effect.fnUntraced(function* (body) {
    if (yield* WithinChange) return yield* body;
    return yield* Effect.acquireUseRelease(
      begin,
      () => Effect.provideService(body, WithinChange, true),
      () => end,
    );
  });

  const whilePaused: ChangeGate["Service"]["whilePaused"] = Effect.fn("ChangeGate.whilePaused")(
    function* (to, move) {
      return yield* Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (pause !== null) return Effect.fail(new PauseEndedError({ reason: "already-moving" }));
          const quiet = Deferred.makeUnsafe<void>();
          pause = { to, quiet };
          return running === 0
            ? Effect.as(Deferred.succeed(quiet, undefined), quiet)
            : Effect.succeed(quiet);
        }),
        (quiet) =>
          Deferred.await(quiet).pipe(
            Effect.timeoutOrElse({
              duration: CHANGES_END_WITHIN,
              orElse: () => Effect.fail(new PauseEndedError({ reason: "changes-running" })),
            }),
            Effect.andThen(
              Effect.timeoutOrElse(move, {
                duration: MOVE_ENDS_WITHIN,
                orElse: () => Effect.fail(new PauseEndedError({ reason: "too-slow" })),
              }),
            ),
          ),
        () =>
          Effect.sync(() => {
            pause = null;
          }),
      );
    },
  );

  return ChangeGate.of({ change, whilePaused });
});

/** Shared by reference: each store takes this layer itself, so that none can be left out. */
export const layer = Layer.effect(ChangeGate, make);

/**
 * Lets a tool call in as one change, as some save twice: an item and its thread, a change and its
 * note. Refused, it says so to the agent, wherever that one runs.
 */
export const makeAsOneChange = Effect.map(
  Effect.serviceOption(ChangeGate),
  (gate) =>
    <A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E | OrchestratorMcpFailure, R> =>
      Option.isNone(gate)
        ? call
        : gate.value.change(call).pipe(
            Effect.catchIf(isChangesPaused, ({ message }) =>
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `${message} Carry on with your work meanwhile. If it still can't be saved when you are done, say in your reply what was not recorded.`,
                }),
              ),
            ),
          ),
);
