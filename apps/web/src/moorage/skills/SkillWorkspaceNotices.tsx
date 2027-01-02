import { skillActorLabel } from "@t3tools/client-runtime/moorage-skills";
import { T, useGT, useMessages, Var } from "gt-react";
import { GitCompareArrowsIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import type { SkillDraft, SkillDraftState, SkillUndo } from "./skillDraft";
import { renamedTwice } from "./skillDraftMerge";

const NAMED_FILES = 5;
const listed = (paths: ReadonlyArray<string>) =>
  paths.length > NAMED_FILES
    ? `${paths.slice(0, NAMED_FILES).join(", ")}, … (${paths.length})`
    : paths.join(", ");

interface UndoOffer {
  readonly title: string;
  readonly description?: string;
  readonly undo: SkillUndo;
}

/** Says what was taken off the screen, and puts it back, also what an Undo itself replaced. */
export function useOfferUndo() {
  const gt = useGT();
  const undoLabel = gt`Undo`;
  const replacedTitle = gt`What you typed since was replaced`;
  const offer = ({ title, description, undo }: UndoOffer): void => {
    const toastId = toastManager.add({
      type: "info",
      title,
      description,
      data: { hideCopyButton: true },
      actionProps: {
        children: undoLabel,
        onClick: () => {
          toastManager.close(toastId);
          const back = undo();
          if (back !== null) offer({ title: replacedTitle, undo: back });
        },
      },
    });
  };
  return offer;
}

function Notice({
  children,
  actions,
}: {
  readonly children: ReactNode;
  readonly actions?: ReactNode;
}) {
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warning/30 bg-warning-surface px-3 py-1.5 text-xs text-foreground"
    >
      <p className="min-w-0 flex-1 basis-60">{children}</p>
      {actions ? <div className="flex flex-wrap items-center gap-1.5">{actions}</div> : null}
    </div>
  );
}

/** What someone has to know about the open skill, whichever tab is shown. */
export function SkillWorkspaceNotices({
  draft,
  state,
  canEdit,
  awayServer,
  headRev,
  onRetryRead,
  onCompare,
}: {
  readonly draft: SkillDraft;
  readonly state: SkillDraftState;
  readonly canEdit: boolean;
  /** The name of the server when it can't be reached. */
  readonly awayServer: string | null;
  readonly headRev: number;
  /** Set when the skill could not be read again and is shown as it was before. */
  readonly onRetryRead: (() => void) | null;
  readonly onCompare: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { other, clashes, dirty, kept, publishing, unsent, lost } = state;
  const offerUndo = useOfferUndo();

  const discard = () => offerUndo({ title: gt`Draft discarded`, undo: draft.discard() });
  const combine = (theirs: NonNullable<SkillDraftState["other"]>) => {
    const twice = renamedTwice(state.base.files, state.files, theirs.files);
    const undo = draft.combine();
    if (draft.read().clashes.length > 0) onCompare();
    offerUndo({
      title: gt`Your draft now has the changes of version ${{ version: theirs.rev }}`,
      ...(twice.length === 0
        ? {}
        : {
            description: gt`Both renamed the same file, so it is there twice: ${{ files: twice.join(", ") }}`,
          }),
      undo,
    });
  };
  const openOtherTabs = () => {
    const undo = draft.openOtherTabs();
    if (dirty) offerUndo({ title: gt`Opened the draft of the other tab`, undo });
  };

  return (
    <>
      {awayServer !== null ? (
        <Notice>
          <T>
            <Var>{awayServer}</Var> is not connected. This is the skill as it was read last, and
            nothing can be published now.
          </T>
        </Notice>
      ) : null}

      {awayServer === null && onRetryRead !== null ? (
        <Notice
          actions={
            <Button size="xs" variant="outline" onClick={onRetryRead}>
              {gt`Try again`}
            </Button>
          }
        >
          {gt`The skill could not be read again. This may be out of date.`}
        </Notice>
      ) : null}

      {!canEdit && dirty ? (
        <Notice
          actions={
            <Button size="xs" variant="outline" onClick={discard}>
              {gt`Discard draft`}
            </Button>
          }
        >
          {gt`You have an unpublished draft. Shown here is version ${{ version: headRev }}, the newest one.`}
        </Notice>
      ) : null}

      {canEdit && other !== null ? (
        <Notice
          actions={
            <>
              <Button size="xs" variant="outline" onClick={onCompare}>
                <GitCompareArrowsIcon />
                {gt`Compare`}
              </Button>
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  offerUndo({
                    title: gt`Now at version ${{ version: other.rev }}, without your draft`,
                    undo: draft.discard(),
                  })
                }
              >
                {gt`Take version ${{ version: other.rev }}`}
              </Button>
              <Button size="xs" onClick={() => combine(other)}>
                {gt`Combine with mine`}
              </Button>
            </>
          }
        >
          {gt`${{ who: skillActorLabel(other.actor, m) }} published version ${{ version: other.rev }} while you were editing. Your draft is not published.`}
        </Notice>
      ) : null}

      {canEdit && other === null && clashes.length > 0 ? (
        <Notice
          actions={
            <Button size="xs" variant="outline" onClick={onCompare}>
              <GitCompareArrowsIcon />
              {gt`Choose`}
            </Button>
          }
        >
          {gt`You and version ${{ version: state.base.rev }} changed the same lines. Choose for each file before you publish: ${{ files: clashes.join(", ") }}`}
        </Notice>
      ) : null}

      {canEdit && kept === "other-tab" ? (
        <Notice
          actions={
            <>
              <Button size="xs" variant="outline" disabled={publishing} onClick={openOtherTabs}>
                {gt`Open that draft here`}
              </Button>
              {dirty ? (
                <Button size="xs" variant="outline" onClick={draft.keepThisTabs}>
                  {gt`Keep this one instead`}
                </Button>
              ) : null}
            </>
          }
        >
          {dirty
            ? gt`Another tab has a different draft of this skill. This one is lost when you close or reload the page.`
            : gt`Another tab has a draft of this skill.`}
        </Notice>
      ) : null}

      {canEdit && lost.length > 0 ? (
        <Notice
          actions={
            <Button size="xs" variant="outline" onClick={draft.goOnWithoutLost}>
              {gt`Go on without them`}
            </Button>
          }
        >
          {gt`These files of your draft are gone, because a browser does not keep pictures and other files that are not text when the page closes or reloads: ${{ files: listed(lost) }}. Add them again before you publish, or go on without them.`}
        </Notice>
      ) : null}

      {canEdit && unsent.length > 0 && kept !== "no-room" ? (
        <Notice>
          {gt`Publish before you close or reload the page. These files are lost otherwise: ${{ files: listed(unsent) }}`}
        </Notice>
      ) : null}

      {canEdit && dirty && kept === "no-room" ? (
        <Notice>
          {gt`This browser has no room to keep your draft. It is lost when you close or reload the page, so publish or export it first.`}
        </Notice>
      ) : null}
    </>
  );
}
