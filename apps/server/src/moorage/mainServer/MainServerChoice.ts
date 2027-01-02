import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageChosenMainServer,
  type MoorageListSizes,
  MoorageMainServerError,
  MoorageMainServerId,
} from "@t3tools/contracts/moorageMainServer";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import { keepsListsAtFirst } from "../products/home.ts";

/**
 * In place of a session, for a main server this one learned of over its own link. Empty where no
 * link told of it.
 */
export const OWN_LINK = "own-link";

/** A server that says it is the main one, or that a third one says is. */
export interface OtherClaim extends MoorageChosenMainServer {
  readonly has: MoorageListSizes | null;
  /** The session it came over, or `OWN_LINK`, or empty. */
  readonly sessionId: string;
}

/** The server that keeps Work Items, skills and instructions, as one that asks it knows it. */
export interface OtherMainServer {
  /** Of the lists, for good; null while that server is too old to send it. */
  readonly id: string | null;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly chosenAt: number;
  readonly over: ReadonlyArray<string>;
  /** The session its copies came over, or `OWN_LINK`, or empty. */
  readonly sessionId: string;
}

export interface Choice {
  /** This server is the main one: only then may anything here save to the lists. */
  readonly here: boolean;
  /** The server this one asks; null on the main server, and where none is known or linked. */
  readonly main: OtherMainServer | null;
  /** It gave way to a main server whose link a person ended since. */
  readonly leftAlone: boolean;
  /** When a person gave this server the job, 0 when nobody did, and the lists they left for its. */
  readonly chosenAt: number;
  readonly over: ReadonlyArray<string>;
}

const NONE: Choice = { here: false, main: null, leftAlone: false, chosenAt: 0, over: [] };

/** A server that is away is no open question, and says it again when it is back. */
const SAYS_IT_FOR_MS = Duration.toMillis(Duration.minutes(40));

/**
 * The one saved answer to which server is the main one. Everything that depends on it asks here,
 * each time: it can change while the server runs. It is held in memory, so nothing waits for it.
 */
export class MainServerChoice extends Context.Service<
  MainServerChoice,
  {
    readonly current: Effect.Effect<Choice>;
    /** One event after each change of `current` or `others`. */
    readonly changes: Stream.Stream<void>;
    /**
     * Makes this server the main one, by a person's word, for the lists named `id`. The choice is
     * newer than every one this server has heard of, so each server that hears of both follows it,
     * also one that was off. `over` names the lists that are left for these. It is on disk, and
     * counts here, before this returns.
     */
    readonly take: (input: {
      readonly id: string;
      readonly over?: ReadonlyArray<string>;
      /** A choice known from elsewhere, such as a backup. */
      readonly after?: number;
    }) => Effect.Effect<void, MoorageMainServerError>;
    /**
     * Makes `main` the main server instead of this one or the one before. False, and nothing
     * changes, when a newer choice for the same lists is known here. True only once it is on disk.
     */
    readonly follow: (
      main: OtherMainServer,
      /** For a server that stops being the main one: what its own lists are called. */
      own?: string,
    ) => Effect.Effect<boolean, MoorageMainServerError>;
    /** A person ended the link the main server is known by: its session here, or `OWN_LINK`. */
    readonly linkEnded: (sessionId: string) => Effect.Effect<void, MoorageMainServerError>;
    /** Linked servers with lists of their own that only a person can decide between. */
    readonly others: Effect.Effect<ReadonlyArray<OtherClaim>>;
    readonly met: (claim: OtherClaim) => Effect.Effect<void>;
    /** It is no open question any more. */
    readonly settled: (environmentId: EnvironmentId) => Effect.Effect<void>;
    /**
     * A linked server takes what this main server sends. If it had lists of its own, those are left
     * for these from now on, also for the servers that asked it.
     */
    readonly gaveWay: (environmentId: EnvironmentId) => Effect.Effect<void>;
    /**
     * A linked server that should give way was heard from, so it is awake: it believes only what
     * this one tells it itself.
     */
    readonly mustHear: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly tell: Stream.Stream<EnvironmentId>;
  }
>()("t3/moorage/mainServer/MainServerChoice") {}

/** What `decided` says: it was no main server itself before the one it asks, or it was. */
const NEVER_MAIN = 1;
const WAS_MAIN = 2;

interface Row {
  readonly id: string | null;
  readonly environment_id: EnvironmentId;
  readonly label: string;
  readonly session_id: string;
  readonly decided: number;
  readonly chosen_at: number;
  readonly over_json: string;
  readonly ended: number;
}

const OverJson = Schema.fromJsonString(Schema.Array(MoorageMainServerId));
const encodeOver = Schema.encodeSync(OverJson);
const decodeOver = Schema.decodeEffect(OverJson);

const notSaved = (cause: unknown) =>
  Effect.logWarning("Could not save which server is the main one", { cause }).pipe(
    Effect.andThen(Effect.fail(new MoorageMainServerError({ reason: "unavailable", cause }))),
  );

const make = Effect.gen(function* () {
  const { sql } = yield* MoorageDatabase.MoorageDatabase;
  const self = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  const changed = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
  const writing = yield* Semaphore.make(1);
  const telling = yield* Effect.acquireRelease(PubSub.sliding<EnvironmentId>(16), PubSub.shutdown);
  const others = new Map<EnvironmentId, { claim: OtherClaim; at: number }>();

  /**
   * On disk before it returns, unlike other writes here: a power cut that undid it could leave two
   * main servers. The setting is the connection's, so a write beside it at most waits for the disk.
   */
  const save = (row: Row) =>
    sql`PRAGMA synchronous = FULL`.pipe(
      Effect.andThen(sql`INSERT OR REPLACE INTO main_server ${sql.insert({ one: 1, ...row })}`),
      Effect.ensuring(Effect.ignore(sql`PRAGMA synchronous = NORMAL`)),
    );
  const ownRow = (chosenAt: number, over: ReadonlyArray<string>) => ({
    id: null,
    environment_id: self,
    label: "",
    session_id: "",
    decided: WAS_MAIN,
    chosen_at: chosenAt,
    over_json: encodeOver(over),
    ended: 0,
  });

  let [row] = yield* sql<Row>`SELECT * FROM main_server`;
  if ((row === undefined || row.decided === 0) && (yield* keepsListsAtFirst)) {
    // The server people have today stays the main one, and a new one starts as its own.
    yield* save(ownRow(0, []));
    [row] = yield* sql<Row>`SELECT * FROM main_server`;
  }

  const choiceOf = Effect.fnUntraced(function* (found: Row | undefined) {
    if (found === undefined) return NONE;
    const over = yield* decodeOver(found.over_json);
    const chosenAt = found.chosen_at;
    if (found.environment_id === self) return { ...NONE, here: true, chosenAt, over };
    return {
      ...NONE,
      leftAlone: found.ended === 1 && found.decided === WAS_MAIN,
      main:
        found.ended === 1
          ? null
          : {
              id: found.id,
              environmentId: found.environment_id,
              label: found.label,
              chosenAt,
              over,
              sessionId: found.session_id,
            },
    };
  });
  let choice: Choice = yield* choiceOf(row);

  const replace = Effect.fnUntraced(function* (next: Row) {
    yield* save(next);
    row = next;
    choice = yield* choiceOf(row);
    yield* PubSub.publish(changed, undefined);
  });

  return MainServerChoice.of({
    current: Effect.sync(() => choice),
    changes: Stream.fromPubSub(changed),
    take: Effect.fn("MainServerChoice.take")(
      function* ({ id, over = [], after = 0 }) {
        const known = [
          after,
          row?.chosen_at ?? 0,
          ...[...others.values()].map(({ claim }) => claim.chosenAt),
        ];
        const now = yield* Clock.currentTimeMillis;
        const left = new Set([
          ...(row === undefined ? [] : yield* decodeOver(row.over_json)),
          ...(row?.id == null ? [] : [row.id]),
          ...over,
        ]);
        left.delete(id);
        yield* replace(ownRow(Math.max(now, ...known.map((at) => at + 1)), [...left].slice(-200)));
      },
      Effect.catch(notSaved),
      Effect.uninterruptible,
      writing.withPermit,
    ),
    follow: Effect.fn("MainServerChoice.follow")(
      function* (main, own) {
        const id = choice.here ? own : row?.id;
        if (
          main.id !== null &&
          main.id === id &&
          main.environmentId !== row?.environment_id &&
          main.chosenAt < (row?.chosen_at ?? 0)
        )
          return false;
        const now = choice.main;
        if (
          now !== null &&
          now.id === main.id &&
          now.environmentId === main.environmentId &&
          now.label === main.label &&
          now.sessionId === main.sessionId &&
          now.chosenAt === main.chosenAt &&
          now.over.join() === main.over.join()
        )
          return true;
        others.delete(main.environmentId);
        yield* replace({
          id: main.id,
          environment_id: main.environmentId,
          label: main.label,
          session_id: main.sessionId,
          decided: row?.decided === WAS_MAIN ? WAS_MAIN : NEVER_MAIN,
          chosen_at: main.chosenAt,
          over_json: encodeOver(main.over),
          ended: 0,
        });
        return true;
      },
      Effect.catch(notSaved),
      Effect.uninterruptible,
      writing.withPermit,
    ),
    linkEnded: Effect.fn("MainServerChoice.linkEnded")(
      function* (sessionId) {
        if (row === undefined || choice.main === null || row.session_id !== sessionId) return;
        yield* replace({ ...row, ended: 1 });
      },
      Effect.catch(notSaved),
      writing.withPermit,
    ),
    others: Effect.map(Clock.currentTimeMillis, (now) =>
      [...others.values()].flatMap(({ claim, at }) => (now - at < SAYS_IT_FOR_MS ? [claim] : [])),
    ),
    met: Effect.fnUntraced(function* (claim) {
      const known = others.get(claim.environmentId);
      const before = known?.claim;
      const now = yield* Clock.currentTimeMillis;
      // What a third server says does not replace what that one said itself.
      if (
        known !== undefined &&
        known.claim.has !== null &&
        claim.has === null &&
        known.claim.chosenAt >= claim.chosenAt &&
        now - known.at < SAYS_IT_FOR_MS
      )
        return;
      others.set(claim.environmentId, { claim, at: now });
      if (!Equal.equals(before, claim)) yield* PubSub.publish(changed, undefined);
    }),
    settled: Effect.fnUntraced(function* (environmentId) {
      if (others.delete(environmentId)) yield* PubSub.publish(changed, undefined);
    }),
    mustHear: Effect.fnUntraced(function* (environmentId) {
      yield* PubSub.publish(telling, environmentId);
    }),
    tell: Stream.fromPubSub(telling),
    gaveWay: Effect.fn("MainServerChoice.gaveWay")(
      function* (environmentId) {
        const left = others.get(environmentId)?.claim.id;
        if (left === undefined || !choice.here) return;
        others.delete(environmentId);
        yield* replace(ownRow(choice.chosenAt, [...new Set([...choice.over, left])].slice(-200)));
      },
      Effect.catch((cause) => notSaved(cause).pipe(Effect.ignore)),
      writing.withPermit,
    ),
  });
});

/** Without the answer this server must not take itself for the main one: that could make two. */
const unknown = (cause: unknown) => {
  const fails = Effect.fn("MainServerChoice.unknown")(() => notSaved(cause));
  const nothing = Effect.fn("MainServerChoice.nothing")(() => Effect.void);
  return MainServerChoice.of({
    current: Effect.succeed(NONE),
    changes: Stream.empty,
    take: fails,
    follow: fails,
    linkEnded: nothing,
    others: Effect.succeed([]),
    met: nothing,
    settled: nothing,
    gaveWay: nothing,
    mustHear: nothing,
    tell: Stream.empty,
  });
};

/** In the storage it is given. */
export const layerStored = Layer.effect(MainServerChoice, make);

export const layer = layerStored.pipe(
  Layer.provide(MoorageDatabase.layer),
  Layer.catchCause((cause) =>
    Layer.effect(
      MainServerChoice,
      Effect.logError(
        "It can't be read which server is the main one, so Work Items, skills and Products are off until the next start",
        { cause },
      ).pipe(Effect.as(unknown(Cause.squash(cause)))),
    ),
  ),
);

/** Whether this server is the main one, asked anew each time. */
export const makeIsMainServer = Effect.gen(function* () {
  const choice = yield* Effect.serviceOption(MainServerChoice);
  if (Option.isSome(choice)) return Effect.map(choice.value.current, ({ here }) => here);
  // A program that only looks, such as a command, and a test of one part.
  return Effect.succeed(yield* keepsListsAtFirst);
});

/**
 * For what only the main server has: gives `found` there, and fails with why it can't be used.
 * Every server opens its own storage, so that one is there is no sign of the job.
 */
export const makeOnMainServer = Effect.map(
  makeIsMainServer,
  (isMain) =>
    <S>(found: Option.Option<S>): Effect.Effect<S, "open" | "elsewhere"> =>
      Effect.flatMap(isMain, (here) =>
        !here
          ? Effect.fail("elsewhere" as const)
          : Effect.fromOption(found).pipe(Effect.mapError(() => "open" as const)),
      ),
);
