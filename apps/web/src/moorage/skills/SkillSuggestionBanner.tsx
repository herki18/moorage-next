import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MoorageSkillProposal } from "@t3tools/contracts/moorageSkills";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT } from "gt-react";
import { BookOpenIcon } from "lucide-react";
import { useState } from "react";

import { ComposerBanner } from "~/components/chat/ComposerBanner";
import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { Button } from "~/components/ui/button";
import { latePanel } from "../shared/latePanel";
import {
  useMayChangeSkills,
  useSkillsHome,
  useSkillsList,
  useWaitingSkillSuggestions,
} from "./data";

// It shows files and their differences, which the chat needs only once somebody looks at one.
const SuggestionDialog = latePanel(async () => ({
  default: (await import("./SuggestionReview")).SuggestionDialog,
}));

/** It also stays while an agent waits for an answer, which may be about the suggestion. */
export const SKILL_SUGGESTIONS_BANNER_ID = "skill-suggestions";

/** The suggestions whose notice a person closed, by id, until the app is loaded again. */
const closedNoticesAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);

function ThreadSuggestionDialog({
  proposal,
  onClose,
}: {
  readonly proposal: MoorageSkillProposal;
  readonly onClose: () => void;
}) {
  const { skills, loading } = useSkillsList();
  const { connected } = useSkillsHome().home;
  const mayChange = useMayChangeSkills();
  return (
    <SuggestionDialog
      proposal={proposal}
      skill={loading ? undefined : (skills.find(({ name }) => name === proposal.skillName) ?? null)}
      mayChange={mayChange && connected}
      inItsThread
      onClose={onClose}
      onApproved={onClose}
    />
  );
}

/** Says in the thread that suggested a skill or a change that a person has to decide on it. */
export function useSkillSuggestionBanner(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const suggestions = useWaitingSkillSuggestions();
  const closed = useAtomValue(closedNoticesAtom);
  const setClosed = useAtomSet(closedNoticesAtom);
  const [opened, setOpened] = useState<MoorageSkillProposal | null>(null);

  const isFromHere = ({ actor: { thread } }: MoorageSkillProposal) =>
    thread !== undefined && thread.environmentId === environmentId && thread.threadId === threadId;
  const waiting = suggestions.filter(isFromHere);
  const reviewing = opened !== null && isFromHere(opened) ? opened : null;
  // Another thread is open now: its window does not wait for the way back.
  if (opened !== null && reviewing === null) setOpened(null);
  const shown = waiting.some(({ id }) => !closed.has(id)) ? waiting : [];
  // While its window is open the notice stays, also when somebody else decides: the window says so.
  const listed = shown.length === 0 && reviewing !== null ? [reviewing] : shown;
  const [first] = listed;
  if (first === undefined) return null;

  const count = listed.length;
  const about = ({ isNew, skillName: name }: MoorageSkillProposal) =>
    isNew ? gt`New skill suggested: ${{ name }}` : gt`Change suggested to the skill ${{ name }}`;
  const look = (proposal: MoorageSkillProposal) => (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`Look at it: ${{ skill: proposal.skillName }}`}
      onClick={() => setOpened(proposal)}
    >
      <T>Look at it</T>
    </Button>
  );
  return {
    id: SKILL_SUGGESTIONS_BANNER_ID,
    variant: "info",
    icon: <BookOpenIcon />,
    title:
      count === 1
        ? about(first)
        : gt`${plural(
            { count },
            {
              one: part`${{ count }} skill suggestion waits for you`,
              other: part`${{ count }} skill suggestions wait for you`,
            },
          )}`,
    actions: (
      <>
        {count === 1 ? look(first) : null}
        {reviewing === null ? null : (
          <ThreadSuggestionDialog
            key={reviewing.id}
            proposal={reviewing}
            onClose={() => setOpened(null)}
          />
        )}
      </>
    ),
    children:
      count === 1 ? undefined : (
        <ComposerBanner.Scroll>
          <ComposerBanner.Body>
            {listed.map((proposal) => (
              <ComposerBanner.Row key={proposal.id}>
                <ComposerBanner.Content>
                  <span className="min-w-0 truncate">{about(proposal)}</span>
                </ComposerBanner.Content>
                <ComposerBanner.Actions>{look(proposal)}</ComposerBanner.Actions>
              </ComposerBanner.Row>
            ))}
          </ComposerBanner.Body>
        </ComposerBanner.Scroll>
      ),
    dismissLabel: gt`Close for now`,
    onDismiss: () => setClosed(new Set([...closed, ...listed.map(({ id }) => id)])),
  };
}
