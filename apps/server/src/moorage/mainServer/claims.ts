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
import { settle, type Settled } from "./settle.ts";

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

  /** A linked server says of itself that it is the main one, as this one does. */
  const hear = Effect.fn("MainServer.hear")(function* (
    theirs: MoorageMainServerClaim,
    /** The session it came over, if this server was the one that got the request. */
    sessionId = "",
  ): Effect.fn.Return<Settled> {
    const mine = yield* claim;
    if (mine === null || theirs.environmentId === mine.environmentId) return "stay";
    const settled = settle(mine, theirs);
    if (settled === "join")
      return yield* giveWay(mine, theirs, sessionId).pipe(
        Effect.orElseSucceed(() => "stay" as const),
      );
    yield* settled === "ask" ? choice.met(theirs) : choice.settled(theirs.environmentId);
    return settled;
  });

  /** A linked server asks another main server for the same lists. Only a newer choice counts. */
  const hearOf = Effect.fn("MainServer.hearOf")(function* (theirs: MoorageChosenMainServer) {
    const mine = yield* claim;
    if (
      mine === null ||
      theirs.environmentId === mine.environmentId ||
      theirs.id !== mine.id ||
      theirs.chosenAt <= mine.chosenAt
    )
      return;
    yield* giveWay(mine, theirs, "").pipe(Effect.ignore);
  });

  return { own, claim, hear, hearOf };
});
