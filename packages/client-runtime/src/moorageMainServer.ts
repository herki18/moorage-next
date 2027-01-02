import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageListSizes,
  MoorageMainServerState,
} from "@t3tools/contracts/moorageMainServer";
import { msg, part, plural, type M } from "gt-i18n";

interface Server {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** A connected server and what it says about the main server. */
export interface ServerSaying extends Server {
  readonly state: MoorageMainServerState;
}

interface WithLists extends Server {
  readonly has: MoorageListSizes;
}

/** Null when only a third server told of it. */
interface MayHaveLists extends Server {
  readonly has: MoorageListSizes | null;
}

/** Something about the main server only a person can decide, or may want to take back. */
export type MainServerMatter =
  /** Two linked servers each have lists, and nobody has said which ones to use. */
  | {
      readonly kind: "ask";
      readonly key: string;
      readonly servers: readonly [WithLists, MayHaveLists];
    }
  /** Lists that are kept and not used. */
  | {
      readonly kind: "kept";
      readonly key: string;
      readonly server: WithLists;
      readonly main: string;
    }
  /** It gave way to a main server and its link to that was ended. */
  | { readonly kind: "alone"; readonly key: string; readonly server: Server };

const isEmpty = ({ products, workItems, skills, more }: MoorageListSizes) =>
  products + workItems + skills + more === 0;

/** What the connected servers say, each pair once although both of them say it. */
export function mainServerMatters(
  servers: ReadonlyArray<ServerSaying>,
): ReadonlyArray<MainServerMatter> {
  const found = new Map<string, MainServerMatter>();
  for (const { environmentId, label, state } of servers) {
    const { own, others, main } = state;
    if (own === null) continue;
    for (const other of others) {
      const key = [environmentId, other.environmentId].sort().join(" ");
      if (!found.has(key))
        found.set(key, {
          kind: "ask",
          key,
          servers: [{ environmentId, label, has: own }, other],
        });
    }
    if (state.leftAlone)
      found.set(environmentId, {
        kind: "alone",
        key: environmentId,
        server: { environmentId, label },
      });
    else if (main !== null && !isEmpty(own))
      found.set(environmentId, {
        kind: "kept",
        key: environmentId,
        server: { environmentId, label, has: own },
        main: main.label,
      });
  }
  return [...found.values()];
}

const sizesText = ({ products, workItems, skills }: MoorageListSizes, m: M) =>
  [
    m(
      msg`${plural(
        { count: products },
        { one: part`1 product`, other: part`${{ count: products }} products` },
      )}`,
    ),
    m(
      msg`${plural(
        { count: workItems },
        { one: part`1 Work Item`, other: part`${{ count: workItems }} Work Items` },
      )}`,
    ),
    m(
      msg`${plural(
        { count: skills },
        { one: part`1 skill`, other: part`${{ count: skills }} skills` },
      )}`,
    ),
  ].join(", ");

export interface MainServerChoiceText {
  readonly title: string;
  readonly lines: ReadonlyArray<string>;
  /** What a person can say, each with the server whose lists are used then. */
  readonly answers: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}

/** The words for it, the same in every app. */
export function mainServerMatterText(matter: MainServerMatter, m: M): MainServerChoiceText {
  switch (matter.kind) {
    case "ask": {
      const [one, other] = matter.servers;
      return {
        title: m(msg("Which lists should your computers use?")),
        lines: [
          other.has === null
            ? m(
                msg`A linked server says that ${{ other: other.label }} is the main server now. ${{ one: one.label }} has not heard it from ${{ other: other.label }} itself.`,
              )
            : m(
                msg`${{ one: one.label }} and ${{ other: other.label }} are linked, and each has products, Work Items and skills of its own.`,
              ),
          ...matter.servers.flatMap(({ label, has }) =>
            has === null ? [] : [m(msg`${{ server: label }}: ${{ sizes: sizesText(has, m) }}.`)],
          ),
          m(
            msg(
              "Nothing is merged or deleted. The lists you don't choose stay on their server, and you can go back to them. Until you choose, each server uses its own.",
            ),
          ),
        ],
        answers: matter.servers.map(({ environmentId, label }) => ({
          environmentId,
          label: m(msg`Use the lists on ${{ server: label }}`),
        })),
      };
    }
    case "kept":
      return {
        title: m(msg`${{ server: matter.server.label }} keeps older lists`),
        lines: [
          m(
            msg`It uses the lists on ${{ main: matter.main }}. Its own are kept and not used: ${{ sizes: sizesText(matter.server.has, m) }}.`,
          ),
          m(
            msg`If you use them again, your other computers do too, and the lists on ${{ main: matter.main }} are kept there.`,
          ),
        ],
        answers: [
          {
            environmentId: matter.server.environmentId,
            label: m(msg`Use the lists on ${{ server: matter.server.label }}`),
          },
        ],
      };
    case "alone":
      return {
        title: m(msg`${{ server: matter.server.label }} has no main server`),
        lines: [
          m(
            msg(
              "Its link to the main server was ended, so its agents can't use Work Items. Link it again, or let it keep lists of its own.",
            ),
          ),
        ],
        answers: [
          {
            environmentId: matter.server.environmentId,
            label: m(msg`Keep lists on ${{ server: matter.server.label }}`),
          },
        ],
      };
  }
}
