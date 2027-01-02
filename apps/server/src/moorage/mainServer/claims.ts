import type {
  MoorageChosenMainServer,
  MoorageMainServerClaim,
} from "@t3tools/contracts/moorageMainServer";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as SkillStore from "../skills/SkillStore.ts";
import * as WorkStore from "../work/WorkStore.ts";
import * as MainServerChoice from "./MainServerChoice.ts";
import { isEmpty, settle, type Settled } from "./settle.ts";

/**
 * What this server says to others as the main one, and what it does when one of them says the same.
 * Its own lists are never merged, sent or deleted here: a server that gives way only stops using
 * them.
 */
export const makeClaims = Effect.gen(function* () {
  const choice = yield* MainServerChoice.MainServerChoice;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const products = yield* Effect.serviceOption(ProductStore.ProductStore);
  const work = yield* Effect.serviceOption(WorkStore.WorkStore);
  const skills = yield* Effect.serviceOption(SkillStore.SkillStore);

  /** How much its own lists hold; null where not all of them can be read. */
  const own = Effect.gen(function* () {
    if (Option.isNone(products) || Option.isNone(work) || Option.isNone(skills)) return null;
    const ofProducts = yield* products.value.size;
    const ofWork = yield* work.value.size;
    return {
      id: yield* products.value.mainServerId,
      since: ofProducts.since,
      has: {
        products: ofProducts.products,
        workItems: ofWork.workItems,
        skills: yield* skills.value.size,
        more: ofProducts.more + ofWork.more,
      },
    };
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not look how much this server's lists hold", { cause }).pipe(
        Effect.as(null),
      ),
    ),
    Effect.withSpan("MainServer.own"),
  );

  /** Null on a server that is not the main one, and where its lists can't be read. */
  const claim = Effect.gen(function* () {
    const { here, chosenAt, over } = yield* choice.current;
    const lists = here ? yield* own : null;
    if (lists === null) return null;
    const { environmentId, label } = yield* environment.getDescriptor;
    return {
      ...lists,
      environmentId,
      label: label.slice(0, 256),
      chosenAt,
      over,
    } satisfies MoorageMainServerClaim;
  });

  const giveWay = Effect.fnUntraced(function* (
    mine: MoorageMainServerClaim,
    theirs: MoorageChosenMainServer,
    sessionId: string,
  ) {
    const { id, environmentId, label, chosenAt, over } = theirs;
    const main = { id, environmentId, label, chosenAt, over, sessionId };
    if (!(yield* choice.follow(main, mine.id))) return "stay" as const;
    yield* Effect.logInfo("Another server is the main one from now on", {
      main: environmentId,
      ownLists: mine.has,
    });
    return "join" as const;
  });

  /**
   * A linked server says of itself that it is the main one, as this one does. Over this server's own
   * link it only answers, and may have no right to do anything here. So it can't take the job from
   * lists that hold something: the person is asked, until it says so over a link of its own.
   */
  const hear = Effect.fn("MainServer.hear")(function* (
    theirs: MoorageMainServerClaim,
    /** The session it came over, or `OWN_LINK`. */
    sessionId: string,
  ): Effect.fn.Return<Settled> {
    const mine = yield* claim;
    if (mine === null || theirs.environmentId === mine.environmentId) return "stay";
    const settled = settle(mine, theirs);
    const answered = sessionId === MainServerChoice.OWN_LINK;
    if (settled === "join" && (!answered || isEmpty(mine.has)))
      return yield* giveWay(mine, theirs, sessionId).pipe(
        Effect.orElseSucceed(() => "stay" as const),
      );
    if (settled === "stay") {
      yield* choice.settled(theirs.environmentId);
      // The other one decides the opposite, and hears it from nobody else.
      if (!answered) yield* choice.mustHear(theirs.environmentId);
      return settled;
    }
    yield* choice.met({ ...theirs, sessionId });
    return "ask";
  });

  /**
   * A server this one sends to asks another main server for the same lists, by a newer choice. That
   * is no more than an answer either.
   */
  const hearOf = Effect.fn("MainServer.hearOf")(function* (theirs: MoorageChosenMainServer) {
    const mine = yield* claim;
    if (
      mine === null ||
      theirs.environmentId === mine.environmentId ||
      theirs.id !== mine.id ||
      theirs.chosenAt <= mine.chosenAt
    )
      return;
    yield* isEmpty(mine.has)
      ? giveWay(mine, theirs, "").pipe(Effect.ignore)
      : choice.met({ ...theirs, has: null, sessionId: "" });
  });

  return { own, claim, hear, hearOf };
});
