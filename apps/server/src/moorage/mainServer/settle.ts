import type {
  MoorageChosenMainServer,
  MoorageListSizes,
  MoorageMainServerClaim,
} from "@t3tools/contracts/moorageMainServer";

/** `join`: the other one is the main server. `ask`: only a person can say which one is. */
export type Settled = "stay" | "join" | "ask";

export const isEmpty = (has: MoorageListSizes) =>
  has.products + has.workItems + has.skills + has.more === 0;

/** The same for both servers, whatever their clocks say. */
const isOlder = (one: MoorageMainServerClaim, other: MoorageMainServerClaim) =>
  one.since === other.since ? one.id < other.id : one.since < other.since;

const byChoice = (mine: MoorageMainServerClaim, theirs: MoorageMainServerClaim): Settled =>
  mine.chosenAt === theirs.chosenAt ? "ask" : mine.chosenAt < theirs.chosenAt ? "join" : "stay";

/**
 * What a main server does when it hears another one say the same. Both decide it, each on its
 * own and maybe at another time, so for the same two claims they must never both join or both stay.
 */
export function settle(mine: MoorageMainServerClaim, theirs: MoorageMainServerClaim): Settled {
  // The same lists: the job moved, and the one that did not hear of it gives way.
  if (mine.id === theirs.id) return byChoice(mine, theirs);
  const chosen = mine.over.includes(theirs.id);
  const left = theirs.over.includes(mine.id);
  if (chosen && left) return byChoice(mine, theirs);
  if (chosen) return "stay";
  if (left) return "join";
  const empty = isEmpty(mine.has);
  if (empty !== isEmpty(theirs.has)) return empty ? "join" : "stay";
  // Nothing can be lost, so nobody is asked.
  if (empty) return isOlder(mine, theirs) ? "stay" : "join";
  return "ask";
}

type Known = Omit<MoorageChosenMainServer, "id"> & { readonly id: string | null };

/**
 * Whether a server that asks `known` asks another one from now on, as that one says it is the main
 * server. Undefined when neither was chosen over the other.
 */
export function followsInstead(known: Known, theirs: Known): boolean | undefined {
  if (known.environmentId === theirs.environmentId) return true;
  if (known.id === null || theirs.id === null) return undefined;
  if (known.id === theirs.id)
    return known.chosenAt === theirs.chosenAt ? undefined : known.chosenAt < theirs.chosenAt;
  const left = theirs.over.includes(known.id);
  if (known.over.includes(theirs.id)) return left && known.chosenAt < theirs.chosenAt;
  return left ? true : undefined;
}
