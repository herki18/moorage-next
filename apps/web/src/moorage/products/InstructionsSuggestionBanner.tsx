import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  instructionsSuggestedIn,
  type WaitingInstructions,
} from "@t3tools/client-runtime/moorage-products";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT } from "gt-react";
import { ScrollTextIcon } from "lucide-react";
import { useState } from "react";

import { ComposerBanner } from "~/components/chat/ComposerBanner";
import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { Button } from "~/components/ui/button";
import { latePanel } from "../shared/latePanel";
import { useWaitingInstructions } from "./instructions";

// It compares texts, which the chat needs only once somebody looks at one.
const SuggestionDialog = latePanel(async () => ({
  default: (await import("./InstructionsSuggestionDialog")).InstructionsSuggestionDialog,
}));

/** It also stays while an agent waits for an answer, which may be about the suggestion. */
export const INSTRUCTIONS_SUGGESTIONS_BANNER_ID = "instructions-suggestions";

/** The suggestions whose notice a person closed, by id, until the app is loaded again. */
const closedNoticesAtom = Atom.make<ReadonlySet<number>>(new Set<number>()).pipe(Atom.keepAlive);

type Suggested = ReturnType<typeof instructionsSuggestedIn>[number];
interface Opened extends Suggested {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
}

/** Says in the thread that suggested new instructions that a person has to decide on them. */
export function useInstructionsSuggestionBanner(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const owners = useWaitingInstructions();
  const closed = useAtomValue(closedNoticesAtom);
  const setClosed = useAtomSet(closedNoticesAtom);
  const [opened, setOpened] = useState<Opened | null>(null);

  const waiting =
    environmentId === null || threadId === null
      ? []
      : instructionsSuggestedIn(owners, { environmentId, threadId });
  const reviewing =
    opened?.environmentId === environmentId && opened?.threadId === threadId ? opened : null;
  // Another thread is open now: its window does not wait for the way back.
  if (opened !== null && reviewing === null) setOpened(null);
  const shown = waiting.some(({ id }) => !closed.has(id)) ? waiting : [];
  // While its window is open the notice stays, also when somebody else decides: the window says so.
  const listed = shown.length === 0 && reviewing !== null ? [reviewing] : shown;
  const [first] = listed;
  if (first === undefined) return null;

  const count = listed.length;
  // A Product and its Project often have the same name.
  const which = ({ kind, name }: WaitingInstructions) =>
    `${name} · ${kind === "product" ? gt`Product instructions` : gt`Project instructions`}`;
  const look = ({ id, owner }: Suggested) => (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`Look at it: ${{ name: which(owner) }}`}
      onClick={() => setOpened({ id, owner, environmentId, threadId })}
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
    actions: (
      <>
        {count === 1 ? look(first) : null}
        {reviewing === null ? null : (
          <SuggestionDialog
            key={reviewing.id}
            owner={reviewing.owner}
            id={reviewing.id}
            onClose={() => setOpened(null)}
          />
        )}
      </>
    ),
    children:
      count === 1 ? undefined : (
        <ComposerBanner.Scroll>
          <ComposerBanner.Body>
            {listed.map((suggestion) => (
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
    onDismiss: () => setClosed(new Set([...closed, ...listed.map(({ id }) => id)])),
  };
}
