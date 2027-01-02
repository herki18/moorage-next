import {
  placesFixedToHead,
  skillActorLabel,
  skillFileChanges,
  skillPublishedText,
  skillReachText,
  skillTargetLabel,
} from "@t3tools/client-runtime/moorage-skills";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageSkillDetail,
  MoorageSkillProposalDetail,
  MoorageSkillRevisionSummary,
  MoorageSkillSummary,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { DownloadIcon, PencilIcon, RotateCcwIcon, TerminalIcon } from "lucide-react";
import { useId, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Label } from "~/components/ui/label";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { toastManager } from "~/components/ui/toast";
import { formatBytes } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";
import { ArtifactAge } from "../artifacts/ArtifactAge";
import { useProducts } from "../products/store";
import { SkillBundleDiffView } from "./bundleDiff";
import { downloadSkillZip } from "./bundleHelpers";
import { publishSkill, readSkillRevisionOnce, skillProblem, useSkillRevision } from "./data";
import { Problem } from "./SkillFields";
import { SuggestionReview } from "./SuggestionReview";

/** Compared with nothing, a version shows all of its files. */
const NOTHING = 0;

const sameActor = (left: MoorageWorkActor, right: MoorageWorkActor) =>
  left.type === right.type && left.id === right.id && left.name === right.name;

function VersionSelect({
  label,
  rev,
  versions,
  current,
  withNothing = false,
  onChange,
}: {
  readonly label: string;
  readonly rev: number;
  readonly versions: ReadonlyArray<MoorageSkillRevisionSummary>;
  readonly current: number;
  readonly withNothing?: boolean;
  readonly onChange: (rev: number) => void;
}) {
  const gt = useGT();
  const name = (one: number) =>
    one === NOTHING
      ? gt({ context: "compare a version with no files" })`Nothing`
      : one === current
        ? gt`Version ${{ version: one }}, in use`
        : gt`Version ${{ version: one }}`;
  const choices = [...(withNothing ? [NOTHING] : []), ...versions.map((entry) => entry.rev)];
  return (
    <Select
      value={String(rev)}
      onValueChange={(next) => (next === null ? undefined : onChange(Number(next)))}
    >
      <SelectTrigger size="xs" aria-label={label}>
        <SelectValue>{name(rev)}</SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {choices.map((choice) => (
          <SelectItem key={choice} value={String(choice)}>
            {name(choice)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function GoBackDialog({
  rev,
  skill,
  onClose,
  onGoBack,
}: {
  readonly rev: number;
  readonly skill: MoorageSkillSummary;
  readonly onClose: () => void;
  readonly onGoBack: (movePinned: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const products = useProducts();
  const checkboxId = useId();
  const [move, setMove] = useState(true);
  const { headRev } = skill;
  const fixed = placesFixedToHead(skill, rev).map((target) =>
    skillTargetLabel(target, products, m),
  );
  const reach = skillReachText(skill, products, m, rev);
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{gt`Go back to version ${{ version: rev }}?`}</DialogTitle>
          <DialogDescription>
            {gt`Its files become version ${{ next: headRev + 1 }}. No version is lost.`}
            {reach === null ? null : ` ${reach}`}
          </DialogDescription>
        </DialogHeader>
        {fixed.length === 0 ? null : (
          <DialogPanel>
            <div className="flex items-start gap-3">
              <span className="flex h-5 items-center">
                <Checkbox
                  id={checkboxId}
                  aria-describedby={`${checkboxId}-hint`}
                  checked={move}
                  onCheckedChange={(checked) => setMove(checked)}
                />
              </span>
              <div className="flex min-w-0 flex-col gap-1">
                <Label htmlFor={checkboxId}>
                  {gt`Also move ${{ places: fixed.join(", ") }} to the newest version`}
                </Label>
                <p id={`${checkboxId}-hint`} className="text-xs text-muted-foreground">
                  {gt`Set to always use version ${{ version: headRev }}. Otherwise agents there keep it.`}
                </p>
              </div>
            </div>
          </DialogPanel>
        )}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            {gt`Cancel`}
          </Button>
          <Button size="sm" onClick={() => onGoBack(fixed.length > 0 && move)}>
            {gt`Go back to this version`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function VersionRow({
  entry,
  current,
  onlyFor,
  selected,
  onSelect,
}: {
  readonly entry: MoorageSkillRevisionSummary;
  readonly current: boolean;
  /** The one Project that gets it during a trial. */
  readonly onlyFor: string | null;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      onClick={onSelect}
      className={cn(
        "flex w-full min-w-0 flex-col gap-1 px-3 py-2.5 text-left text-xs text-muted-foreground outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected && "bg-accent hover:bg-accent",
      )}
    >
      <span className="flex w-full items-center gap-2">
        <span className="text-sm font-medium text-foreground">
          {gt`Version ${{ version: entry.rev }}`}
        </span>
        {current ? (
          <Badge size="sm" variant="secondary">
            <T context="the version agents get">In use</T>
          </Badge>
        ) : null}
        {onlyFor === null ? null : (
          <Badge size="sm" variant="info">
            {gt`Only ${{ project: onlyFor }}`}
          </Badge>
        )}
        {entry.hasScripts ? (
          <TerminalIcon role="img" aria-label={gt`Has scripts`} className="size-3.5 shrink-0" />
        ) : null}
        <span className="ms-auto shrink-0 tabular-nums">
          <ArtifactAge at={new Date(entry.createdAt).toISOString()} />
        </span>
      </span>
      {entry.note === "" ? null : (
        <span dir="auto" className="line-clamp-2 wrap-anywhere">
          {entry.note}
        </span>
      )}
      <span className="truncate" dir="auto">
        {skillActorLabel(entry.actor, m)}
      </span>
      {entry.reviewedBy && (entry.reviewNote || !sameActor(entry.reviewedBy, entry.actor)) ? (
        <span dir="auto" className={cn("wrap-anywhere", !selected && "line-clamp-2")}>
          {entry.reviewNote
            ? gt`Approved by ${{ person: skillActorLabel(entry.reviewedBy, m) }}: “${{ words: entry.reviewNote }}”`
            : gt`Approved by ${{ person: skillActorLabel(entry.reviewedBy, m) }}`}
        </span>
      ) : null}
      <span className="tabular-nums">
        {gt`${plural(
          { count: entry.fileCount },
          {
            one: part`${{ count: entry.fileCount }} file`,
            other: part`${{ count: entry.fileCount }} files`,
          },
        )}, ${{ size: formatBytes(entry.totalBytes) }}`}
      </span>
    </button>
  );
}

/** What is suggested for the skill, and every version it had. */
export function SkillRevisionsTab({
  environmentId,
  detail,
  mayChange,
  onEditSuggestion,
  editor,
}: {
  readonly environmentId: EnvironmentId;
  readonly detail: MoorageSkillDetail;
  readonly mayChange: boolean;
  readonly onEditSuggestion: (suggestion: MoorageSkillProposalDetail) => void;
  /** The way to the editor, for who may use it: a skill opens here when a suggestion waits. */
  readonly editor: { readonly hasDraft: boolean; readonly open: () => void } | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const { skill, revisions, proposals, headFiles } = detail;
  const products = useProducts();
  const { name, headRev, trial } = skill;
  const inUse = trial?.rev ?? headRev;
  const [chosen, setChosen] = useState<number | null>(null);
  const [comparedWith, setComparedWith] = useState<number | null>(null);
  const [asking, setAsking] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const rev = chosen ?? headRev;
  const before = comparedWith ?? revisions.find((entry) => entry.rev < rev)?.rev ?? NOTHING;
  const shown = useSkillRevision(name, rev === headRev ? null : rev);
  const compared = useSkillRevision(name, before === headRev || before === NOTHING ? null : before);
  const files = rev === headRev ? headFiles : (shown.revision?.files ?? null);
  const oldFiles =
    before === NOTHING ? [] : before === headRev ? headFiles : (compared.revision?.files ?? null);

  const restore = async (movePinned: boolean) => {
    setAsking(false);
    setRestoring(true);
    const old = await readSkillRevisionOnce(environmentId, name, rev);
    const changes = old === null ? [] : skillFileChanges(headFiles, old.files);
    const sent =
      old === null || changes.length === 0
        ? null
        : await publishSkill({
            name,
            expectedHeadRev: headRev,
            changes,
            note: gt`Back to version ${{ version: rev }}`,
            ...(movePinned ? { movePinned } : {}),
          });
    setRestoring(false);
    if (old === null)
      toastManager.add({
        type: "error",
        title: gt`Could not read version ${{ version: rev }}`,
        description: gt`Try again in a moment.`,
      });
    else if (sent === null)
      toastManager.add({
        type: "info",
        title: gt`Version ${{ version: rev }} is the same as the one in use`,
      });
    else if ("problem" in sent)
      toastManager.add({
        type: "error",
        title: gt`Could not go back to version ${{ version: rev }}`,
        description: skillProblem(sent, m),
      });
    else {
      setChosen(null);
      setComparedWith(null);
      toastManager.add({
        type: "success",
        title: skillPublishedText(sent.value.skill, products, m),
      });
    }
  };

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex max-w-6xl flex-col gap-6 p-5">
        {proposals.length === 0 ? null : (
          <section aria-labelledby="skill-suggestions" className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="skill-suggestions" className="text-sm font-semibold">
                <T>Suggestions</T>
              </h2>
              {editor === null ? null : (
                <Button size="xs" variant="outline" onClick={editor.open}>
                  <PencilIcon />
                  {editor.hasDraft ? gt`Go on with your draft` : gt`Open the editor`}
                </Button>
              )}
            </div>
            {proposals.map((proposal) => (
              <div key={proposal.id} className="rounded-lg border border-decision/30 bg-card p-4">
                <SuggestionReview
                  proposal={proposal}
                  skill={skill}
                  mayChange={mayChange}
                  onEdit={onEditSuggestion}
                />
              </div>
            ))}
          </section>
        )}

        <section aria-labelledby="skill-versions" className="flex flex-col gap-3">
          <h2 id="skill-versions" className="text-sm font-semibold">
            <T>Versions</T>
          </h2>
          <div className="grid gap-4 lg:grid-cols-[17rem_minmax(0,1fr)]">
            <div className="max-h-[70vh] divide-y self-start overflow-y-auto rounded-lg border bg-card">
              {revisions.map((entry) => (
                <VersionRow
                  key={entry.rev}
                  entry={entry}
                  current={entry.rev === inUse}
                  onlyFor={
                    trial && entry.rev === headRev
                      ? skillTargetLabel({ kind: "project", slug: trial.project }, products, m)
                      : null
                  }
                  selected={entry.rev === rev}
                  onSelect={() => {
                    setChosen(entry.rev);
                    setComparedWith(null);
                  }}
                />
              ))}
            </div>

            <div className="flex min-w-0 flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <div className="min-w-36">
                  <VersionSelect
                    label={gt`Version to look at`}
                    rev={rev}
                    versions={revisions}
                    current={inUse}
                    onChange={setChosen}
                  />
                </div>
                <T context="version 3, compared with version 2">compared with</T>
                <div className="min-w-36">
                  <VersionSelect
                    label={gt`Version to compare with`}
                    rev={before}
                    versions={revisions}
                    current={inUse}
                    withNothing
                    onChange={setComparedWith}
                  />
                </div>
                <div className="ms-auto flex items-center gap-2">
                  {rev !== headRev && mayChange && skill.retiredAt === null ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={restoring}
                      onClick={() => setAsking(true)}
                    >
                      <RotateCcwIcon />
                      {restoring ? gt`Going back…` : gt`Go back to this version`}
                    </Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={files === null}
                    onClick={() => {
                      if (files !== null) void downloadSkillZip(name, `v${rev}`, files);
                    }}
                  >
                    <DownloadIcon />
                    <T>Save as zip</T>
                  </Button>
                </div>
              </div>

              {files !== null && oldFiles !== null ? (
                <SkillBundleDiffView
                  oldFiles={oldFiles}
                  newFiles={files}
                  emptyLabel={
                    rev === before
                      ? gt`Choose two different versions to compare them.`
                      : gt`Both versions have the same files.`
                  }
                />
              ) : (shown.error ?? compared.error) === null ? (
                <p role="status" className="py-8 text-center text-sm text-muted-foreground">
                  <T>Loading the version…</T>
                </p>
              ) : (
                <div className="flex flex-col items-center gap-2 py-8">
                  <Problem text={shown.error ?? compared.error} />
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      if (shown.error !== null) shown.refresh();
                      if (compared.error !== null) compared.refresh();
                    }}
                  >
                    <T>Try again</T>
                  </Button>
                </div>
              )}
            </div>
          </div>
        </section>
        {asking ? (
          <GoBackDialog
            rev={rev}
            skill={skill}
            onClose={() => setAsking(false)}
            onGoBack={(movePinned) => void restore(movePinned)}
          />
        ) : null}
      </div>
    </ScrollArea>
  );
}
