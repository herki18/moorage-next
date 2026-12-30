import { expect, it } from "@effect/vitest";
import { LISTENER_OWNER_ENV, listenerOwner } from "@t3tools/provider-core/server/listenerOwner";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import { makeSharedAgentSessions } from "./sharedAgentSessions.ts";

const threadOf = (session: string) => ({ [LISTENER_OWNER_ENV]: listenerOwner(session) });

it.effect("names the sessions a shared agent serves, also right after its end", () =>
  Effect.gen(function* () {
    let isRunning = true;
    const child = { isRunning: Effect.sync(() => isRunning) };
    const sessions = makeSharedAgentSessions(threadOf("provider-session:one two"));
    expect(sessions.serves()).toEqual(["provider-session:one two"]);
    const connect = Effect.fnUntraced(function* (session: string) {
      const scope = yield* Scope.make();
      yield* sessions.join(threadOf(session), child).pipe(Scope.provide(scope));
      return Scope.close(scope, Exit.void);
    });

    const leaveOne = yield* connect("provider-session:one two");
    const leaveTwo = yield* connect("second");
    // It opens its next connection before the last one closes.
    const leaveTwoAgain = yield* connect("second");
    yield* leaveTwo;
    expect(sessions.serves()).toEqual(["provider-session:one two", "second"]);
    yield* leaveOne;
    expect(sessions.serves()).toEqual(["second"]);

    isRunning = false;
    yield* leaveTwoAgain;
    expect(sessions.serves()).toEqual(["second"]);
  }),
);
