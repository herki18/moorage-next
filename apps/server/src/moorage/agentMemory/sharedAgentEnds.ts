import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

type Serves = (() => ReadonlyArray<string>) | undefined;

/** A session is released right after its process. One that outlives it may fail later for another reason. */
const ASKED_WITHIN_MS = 60_000;

/** Sessions whose shared agent has just been ended for memory. */
export function makeSharedAgentEnds() {
  const endedAt = new Map<string, number>();
  return {
    add: Effect.fnUntraced(function* (serves: Serves) {
      const now = yield* Clock.currentTimeMillis;
      for (const [id, at] of endedAt) if (now - at >= ASKED_WITHIN_MS) endedAt.delete(id);
      for (const id of serves?.() ?? []) endedAt.set(id, now);
    }),
    /** Another agent starts for them. */
    forget: (serves: Serves) => serves?.().forEach((id) => endedAt.delete(id)),
    has: (id: string) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => now - (endedAt.get(id) ?? -Infinity) < ASKED_WITHIN_MS),
      ),
  };
}
