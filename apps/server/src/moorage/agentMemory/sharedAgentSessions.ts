import { LISTENER_OWNER_ENV } from "@t3tools/provider-core/server/listenerOwner";
import * as Effect from "effect/Effect";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

type ThreadVariables = Readonly<Record<string, string>>;

/** T3 Code names the provider session only in the variables of its commands. */
const sessionOf = (thread: ThreadVariables) => {
  const owner = thread[LISTENER_OWNER_ENV];
  return owner === undefined ? undefined : decodeURIComponent(owner);
};

/**
 * The provider sessions that one shared agent process serves, so that all of them hear when memory
 * ends it. `starter` counts before it is connected: an earlier agent's end no longer explains its
 * next failure.
 */
export function makeSharedAgentSessions(starter: ThreadVariables) {
  let starting = sessionOf(starter);
  // By connection, as a session can open its next one before it closes the last.
  const connected = new Map<object, string>();
  return {
    serves: (): ReadonlyArray<string> => [
      ...new Set([...(starting === undefined ? [] : [starting]), ...connected.values()]),
    ],
    /** For the current scope. */
    join: Effect.fnUntraced(function* (
      thread: ThreadVariables,
      child: Pick<ChildProcessSpawner.ChildProcessHandle, "isRunning">,
    ) {
      starting = undefined;
      const session = sessionOf(thread);
      if (session === undefined) return;
      const connection = {};
      connected.set(connection, session);
      yield* Effect.addFinalizer(() =>
        child.isRunning.pipe(
          Effect.orElseSucceed(() => false),
          // Its end closes the connections before anyone asks whom it served.
          Effect.map((isRunning) => {
            if (isRunning) connected.delete(connection);
          }),
        ),
      );
    }),
  };
}
