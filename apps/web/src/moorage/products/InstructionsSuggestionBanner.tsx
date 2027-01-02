import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT } from "gt-react";
import { ScrollTextIcon } from "lucide-react";

import { ComposerBanner } from "~/components/chat/ComposerBanner";
import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { Button } from "~/components/ui/button";
import { suggestionHash, useWaitingOwners, type WaitingOwner } from "./instructions";

/** It also stays while an agent waits for an answer, which may be about the suggestion. */
export const INSTRUCTIONS_SUGGESTIONS_BANNER_ID = "instructions-suggestions";

/** The suggestions whose notice a person closed, by id, until the app is loaded again. */
const closedNoticesAtom = Atom.make<ReadonlySet<number>>(new Set<number>()).pipe(Atom.keepAlive);

/** Says in the thread that suggested new instructions that a person has to decide on them. */
export function useInstructionsSuggestionBanner(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const owners = useWaitingOwners();
  const closed = useAtomValue(closedNoticesAtom);
  const setClosed = useAtomSet(closedNoticesAtom);

  const waiting = owners.flatMap((owner) =>
    owner.suggestions
      .filter(
        ({ thread }) =>
          thread !== undefined &&
          thread.environmentId === environmentId &&
          thread.threadId === threadId,
      )
      .map(({ id }) => ({ id, owner })),
  );
  const [first] = waiting;
  if (first === undefined || waiting.every(({ id }) => closed.has(id))) return null;

  const count = waiting.length;
  // A Product and its Project often have the same name.
  const which = ({ kind, name }: WaitingOwner) =>
    `${name} · ${kind === "product" ? gt`Product instructions` : gt`Project instructions`}`;
  const look = ({ id, owner }: typeof first) => (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`Look at it: ${{ name: which(owner) }}`}
      render={<Link to="/settings/products" search={owner.search} hash={suggestionHash(id)} />}
    >
      <T>Look at it</T>
    </Button>
  );
  return {
    id: INSTRUCTIONS_SUGGESTIONS_BANNER_ID,
    variant: "info",
    icon: <ScrollTextIcon />,
    title:
      count === 1
        ? gt`New instructions suggested: ${{ name: first.owner.name }}`
        : gt`${plural(
            { count },
            {
              one: part`${{ count }} suggestion for instructions waits for you`,
              other: part`${{ count }} suggestions for instructions wait for you`,
            },
          )}`,
    actions: count === 1 ? look(first) : undefined,
    children:
      count === 1 ? undefined : (
        <ComposerBanner.Scroll>
          <ComposerBanner.Body>
            {waiting.map((suggestion) => (
              <ComposerBanner.Row key={suggestion.id}>
                <ComposerBanner.Content>
                  <span className="min-w-0 truncate">{which(suggestion.owner)}</span>
                </ComposerBanner.Content>
                <ComposerBanner.Actions>{look(suggestion)}</ComposerBanner.Actions>
              </ComposerBanner.Row>
            ))}
          </ComposerBanner.Body>
        </ComposerBanner.Scroll>
      ),
    dismissLabel: gt`Close for now`,
    onDismiss: () => setClosed(new Set([...closed, ...waiting.map(({ id }) => id)])),
  };
}
