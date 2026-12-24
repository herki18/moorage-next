import {
  SKILL_REJECT_QUESTION,
  skillActorLabel,
  skillNewPlaceText,
  skillNextMessageText,
  skillProposalBlock,
  skillPublishedText,
  skillScopeLabel,
  skillWarningText,
} from "@t3tools/client-runtime/moorage-skills";
import type {
  MoorageSkillProposal,
  MoorageSkillProposalDetail,
  MoorageSkillSummary,
} from "@t3tools/contracts/moorageSkills";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  PencilIcon,
  ShieldAlertIcon,
  TriangleAlertIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import { ArtifactAge } from "../artifacts/ArtifactAge";
import { send, skillsEnvironment, useProducts } from "../products/store";
import { SkillBundleDiffView } from "./bundleDiff";
import { skillProblem, useSkillSuggestion } from "./data";
import { Field, Problem } from "./SkillFields";
import { SkillNotices } from "./SkillNotices";
import { SkillRisks } from "./SkillRisks";

/** Who suggested it, with the thread it came from: an agent's name alone can read like a person's. */
function SuggestedBy({
  proposal,
  inItsThread,
}: {
  readonly proposal: MoorageSkillProposal;
  readonly inItsThread: boolean;
}) {
  const m = useMessages();
  const { actor, createdAt, fromSource } = proposal;
  const who = <bdi className="font-medium text-foreground">{skillActorLabel(actor, m)}</bdi>;
  const when = <ArtifactAge at={new Date(createdAt).toISOString()} full />;
  return (
    <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
      <span>
        {fromSource === null ? (
          <T>
            Suggested by <Var>{who}</Var>, <Var>{when}</Var>
          </T>
        ) : (
          <T>
            <Var>{who}</Var> asked for the newer version, <Var>{when}</Var>
          </T>
        )}
      </span>
      {actor.thread && !inItsThread ? (
        <Link
          to="/$environmentId/$threadId"
          params={{ environmentId: actor.thread.environmentId, threadId: actor.thread.threadId }}
          className="text-foreground underline-offset-2 hover:underline"
        >
          <T>Open the thread</T>
        </Link>
      ) : null}
    </p>
  );
}

function Warning({ children }: { readonly children: ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      <ShieldAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">{children}</span>
    </li>
  );
}

/**
 * All of a suggestion a person decides on, for a new skill and for a new version alike. It can be
 * approved only once its files are on screen.
 */
export function SuggestionReview({
  proposal,
  skill,
  mayChange,
  inItsThread = false,
  onEdit,
  onApproved,
  onRejected,
}: {
  readonly proposal: MoorageSkillProposal;
  /** The skill it is for as it is now, or one that has a new skill's name already. */
  readonly skill: MoorageSkillSummary | null;
  readonly mayChange: boolean;
  /** Shown in the thread that made it, which then needs no link. */
  readonly inItsThread?: boolean;
  /** Opens the suggested files in the editor, where there is a skill to edit. */
  readonly onEdit?: ((suggestion: MoorageSkillProposalDetail) => void) | undefined;
  readonly onApproved?: ((skill: MoorageSkillSummary) => void) | undefined;
  readonly onRejected?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const products = useProducts();
  const read = useSkillSuggestion(proposal.id);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const { fromSource, isNew, warnings } = proposal;
  // A warning already says what the notice of the same name would.
  const notices = proposal.notices.filter(({ code }) => !warnings.some((one) => one === code));
  // The answer with the files is newer than the list: somebody else may have decided since.
  const { status } = read.data?.proposal ?? proposal;
  const waiting = status === "pending";
  const blocked = skillProposalBlock({ ...proposal, status }, skill, m);
  const changedHere = fromSource?.changedHere === true;
  const reach = isNew
    ? skillNewPlaceText(proposal.scope, products, m)
    : skill && skillNextMessageText(skill, products, m);
  const editable = onEdit && read.data && !isNew && skill?.retiredAt === null ? read.data : null;
  const decision = () => ({
    proposalId: proposal.id,
    ...(note.trim() === "" ? {} : { note: note.trim() }),
  });

  const approve = async () => {
    setBusy("approve");
    setProblem(null);
    const sent = await send(skillsEnvironment.approveProposal, decision());
    setBusy(null);
    if ("problem" in sent) return setProblem(skillProblem(sent, m));
    const { skill: kept } = sent.value;
    toastManager.add({
      type: "success",
      title: isNew
        ? gt`Added the skill ${{ name: kept.name }}`
        : skillPublishedText(kept, products, m),
    });
    onApproved?.(kept);
  };
  const reject = async () => {
    const question = `${m(SKILL_REJECT_QUESTION.title)}\n${m(SKILL_REJECT_QUESTION.detail)}`;
    const sure = await (requestConfirmDialog(question, { variant: "destructive" }) ??
      window.confirm(question));
    if (!sure) return;
    setBusy("reject");
    setProblem(null);
    const sent = await send(skillsEnvironment.rejectProposal, decision());
    setBusy(null);
    if ("problem" in sent) return setProblem(skillProblem(sent, m));
    toastManager.add({ type: "info", title: gt`Rejected the suggestion` });
    onRejected?.();
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="decision">
            {isNew ? (
              <T>New skill</T>
            ) : fromSource === null ? (
              <T>Suggested change</T>
            ) : (
              <T>Newer version from GitHub</T>
            )}
          </Badge>
          {isNew ? (
            <span className="text-xs text-muted-foreground">
              {proposal.scope.kind === "shared" ? (
                <T>For every product</T>
              ) : (
                <T>
                  Will belong to <Var>{skillScopeLabel(proposal.scope, products, m)}</Var>
                </T>
              )}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">
              <T>
                Made from version <Var>{proposal.baseRevision}</Var>
              </T>
            </span>
          )}
          {fromSource === null ? null : (
            <span className="font-mono text-xs text-muted-foreground">
              {fromSource.commit.slice(0, 7)}
            </span>
          )}
        </div>
        <SuggestedBy proposal={proposal} inItsThread={inItsThread} />
      </div>

      {reach === null || !waiting || blocked !== null ? null : (
        <p className="flex items-start gap-2 text-sm font-medium">
          <ZapIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          {reach}
        </p>
      )}
      {warnings.length === 0 ? null : (
        <Alert variant="warning" size="compact">
          <AlertTitle>
            <T>Look at this before you approve</T>
          </AlertTitle>
          <AlertDescription>
            <ul className="flex flex-col gap-1">
              {warnings.map((warning) => (
                <Warning key={warning}>{skillWarningText(warning, m)}</Warning>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {waiting && read.data ? (
        <SkillRisks before={read.data.baseFiles} after={read.data.files} />
      ) : null}

      {proposal.note === "" ? null : (
        <section className="flex flex-col gap-1">
          <h3 className="text-xs font-medium text-muted-foreground">
            {proposal.actor.type === "agent" ? <T>What the agent says</T> : <T>Note</T>}
          </h3>
          <blockquote
            dir="auto"
            className="border-s-2 ps-3 text-sm wrap-anywhere whitespace-pre-wrap"
          >
            {proposal.note}
          </blockquote>
        </section>
      )}

      {isNew || proposal.description !== skill?.description ? (
        <section className="flex flex-col gap-1">
          <h3 className="text-xs font-medium text-muted-foreground">
            {isNew ? (
              <T>What agents read to choose it</T>
            ) : (
              <T>What agents will read to choose it from now on</T>
            )}
          </h3>
          <p dir="auto" className="text-sm wrap-anywhere">
            {proposal.description}
          </p>
        </section>
      ) : null}

      {blocked === null ? null : (
        <Alert variant="warning" size="compact">
          <TriangleAlertIcon aria-hidden />
          <AlertTitle>
            <T>It can't be approved as it is</T>
          </AlertTitle>
          <AlertDescription>{blocked}</AlertDescription>
        </Alert>
      )}
      {changedHere ? (
        <Alert variant="warning" size="compact">
          <TriangleAlertIcon aria-hidden />
          <AlertTitle>
            <T>This skill was also changed here</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              Approving replaces those changes with the version from GitHub. They are removed lines
              below. Open it in the editor to keep them.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}
      {!waiting ? null : read.data ? (
        <SkillBundleDiffView
          oldFiles={read.data.baseFiles}
          newFiles={read.data.files}
          emptyLabel={gt`It changes nothing.`}
        />
      ) : read.error === null ? (
        <p role="status" className="py-6 text-center text-sm text-muted-foreground">
          <T>Loading the files…</T>
        </p>
      ) : (
        <div className="flex flex-col items-center gap-2 py-6">
          <Problem text={read.error} />
          <Button size="sm" variant="outline" onClick={read.refresh}>
            <T>Try again</T>
          </Button>
        </div>
      )}

      <SkillNotices notices={notices} />

      <Problem text={problem} />
      {mayChange && waiting ? (
        <div className="flex flex-wrap items-end gap-2 border-t pt-4">
          <div className="min-w-56 flex-1">
            <Field label={gt`Your note (optional)`}>
              {(control) => (
                <Input
                  {...control}
                  value={note}
                  maxLength={2048}
                  onChange={(event) => setNote(event.target.value)}
                />
              )}
            </Field>
          </div>
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={busy !== null}
            onClick={() => void reject()}
          >
            <XIcon />
            {busy === "reject" ? gt`Rejecting…` : gt({ context: "a suggestion" })`Reject`}
          </Button>
          {editable !== null && (blocked !== null || changedHere) ? (
            <Button
              size="sm"
              variant={blocked === null ? "outline" : "default"}
              disabled={busy !== null}
              onClick={() => onEdit?.(editable)}
            >
              <PencilIcon />
              <T>Open in the editor</T>
            </Button>
          ) : null}
          {blocked === null ? (
            <Button
              size="sm"
              disabled={busy !== null || read.data === null}
              onClick={() => void approve()}
            >
              <CheckIcon />
              {busy === "approve"
                ? gt`Approving…`
                : changedHere
                  ? gt`Approve and replace the changes made here`
                  : gt({ context: "a suggestion" })`Approve`}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** A suggestion in a window: a new skill, which has no page yet, or any one in the chat. */
export function SuggestionDialog({
  proposal,
  skill,
  mayChange,
  inItsThread = false,
  onClose,
  onApproved,
}: {
  readonly proposal: MoorageSkillProposal | null;
  /** Undefined until it is known whether there is one. */
  readonly skill: MoorageSkillSummary | null | undefined;
  readonly mayChange: boolean;
  readonly inItsThread?: boolean;
  readonly onClose: () => void;
  readonly onApproved: (skill: MoorageSkillSummary) => void;
}) {
  return (
    <Dialog open={proposal !== null} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="max-w-4xl">
        {proposal === null ? null : (
          <>
            <DialogHeader>
              <DialogTitle>{proposal.skillName}</DialogTitle>
              <DialogDescription>
                <T>Read every file before you approve it. Agents follow what is in them.</T>
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              {skill === undefined ? (
                <p role="status" className="py-6 text-center text-sm text-muted-foreground">
                  <T>Loading the files…</T>
                </p>
              ) : (
                <SuggestionReview
                  key={proposal.id}
                  proposal={proposal}
                  skill={skill}
                  mayChange={mayChange}
                  inItsThread={inItsThread}
                  onApproved={onApproved}
                  onRejected={onClose}
                />
              )}
            </DialogPanel>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}
