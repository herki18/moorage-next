/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageSkillDetail,
  MoorageSkillFile,
  MoorageSkillProposal,
} from "@t3tools/contracts/moorageSkills";
import {
  AlertTriangleIcon,
  CheckIcon,
  DownloadIcon,
  FileJsonIcon,
  HistoryIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import { cn } from "~/lib/utils";
import { ArtifactAge } from "../artifacts/ArtifactAge";
import { useProducts } from "../products/store";
import { SkillBundleDiffView } from "./bundleDiff";
import { downloadSkillJson, downloadSkillZip } from "./bundleHelpers";
import {
  approveSkillProposal,
  formatBytes,
  formatSkillActor,
  formatSkillError,
  publishSkill,
  readSkillRevisionOnce,
  rejectSkillProposal,
  useMayApproveProposals,
  useSkillRevision,
} from "./data";
import { computeBundleDiffChanges } from "./skillDraft";

function proposalChangesScripts(
  baseFiles: ReadonlyArray<MoorageSkillFile> | null,
  proposal: MoorageSkillProposal,
): boolean {
  if (proposal.isNew) return proposal.hasScripts;
  if (baseFiles === null) return proposal.hasScripts;
  const baseByPath = new Map(baseFiles.map((file) => [file.path, file]));
  const nextByPath = new Map(proposal.files.map((file) => [file.path, file]));
  for (const [filePath, nextFile] of nextByPath) {
    if (!filePath.startsWith("scripts/")) continue;
    const prev = baseByPath.get(filePath);
    if (!prev || prev.text !== nextFile.text || prev.executable !== nextFile.executable) {
      return true;
    }
  }
  for (const filePath of baseByPath.keys()) {
    if (filePath.startsWith("scripts/") && !nextByPath.has(filePath)) return true;
  }
  return false;
}

function ProposalCard({
  detail,
  proposal,
  mayChange,
  mayApprove,
}: {
  readonly detail: MoorageSkillDetail;
  readonly proposal: MoorageSkillProposal;
  readonly mayChange: boolean;
  readonly mayApprove: boolean;
}) {
  const products = useProducts();
  const baseRev = proposal.baseRevision;
  const headRev = detail.skill.headRev;
  const baseMoved = baseRev !== null && baseRev !== headRev;
  const [compareAgainst, setCompareAgainst] = useState<"base" | "head">("base");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const needsBaseFetch = compareAgainst === "base" && baseRev !== null && baseRev !== headRev;
  const baseRevisionQuery = useSkillRevision(
    needsBaseFetch ? detail.skill.name : null,
    needsBaseFetch ? baseRev : null,
  );

  const comparisonFiles: ReadonlyArray<MoorageSkillFile> | null =
    compareAgainst === "head" || baseRev === headRev
      ? detail.headFiles
      : baseRev === null
        ? []
        : (baseRevisionQuery.revision?.files ?? null);

  const approve = async () => {
    setBusy("approve");
    setProblem(null);
    const trimmed = note.trim();
    const sent = await approveSkillProposal({
      proposalId: proposal.id,
      ...(trimmed ? { note: trimmed } : {}),
    });
    setBusy(null);
    if ("problem" in sent) {
      setProblem(formatSkillError(sent.error, sent.problem, products));
      return;
    }
    toastManager.add({
      type: "success",
      title: `Approved proposal, published v${sent.value.detail.skill.headRev}`,
    });
  };

  const reject = async () => {
    setBusy("reject");
    setProblem(null);
    const trimmed = note.trim();
    const sent = await rejectSkillProposal({
      proposalId: proposal.id,
      ...(trimmed ? { note: trimmed } : {}),
    });
    setBusy(null);
    if ("problem" in sent) {
      setProblem(formatSkillError(sent.error, sent.problem, products));
      return;
    }
    toastManager.add({ type: "info", title: "Proposal rejected" });
  };

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-decision/30 bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge size="sm" variant="decision">
              Pending proposal
            </Badge>
            <span className="text-sm font-medium text-foreground">
              By {formatSkillActor(proposal.actor)}
            </span>
            <span className="text-xs text-muted-foreground">
              <ArtifactAge at={new Date(proposal.createdAt).toISOString()} full />
            </span>
            {baseRev !== null ? (
              <span className="text-xs text-muted-foreground tabular-nums">
                based on v{baseRev}
              </span>
            ) : null}
            {baseMoved ? (
              <Badge size="sm" variant="warning">
                Head moved to v{headRev}
              </Badge>
            ) : null}
          </div>
          {proposal.note ? <p className="text-xs text-muted-foreground">{proposal.note}</p> : null}
        </div>

        {baseMoved ? (
          <ToggleGroup
            aria-label="Compare proposal against"
            value={[compareAgainst]}
            onValueChange={([next]) => {
              if (next === "base" || next === "head") setCompareAgainst(next);
            }}
          >
            <ToggleGroupItem value="base">vs v{baseRev}</ToggleGroupItem>
            <ToggleGroupItem value="head">vs Head (v{headRev})</ToggleGroupItem>
          </ToggleGroup>
        ) : null}
      </div>

      {proposalChangesScripts(comparisonFiles, proposal) ? (
        <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-warning-foreground">
          <TerminalIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>
            This proposal changes files under <code className="font-mono">scripts/</code>. Review
            script changes carefully before approving.
          </span>
        </div>
      ) : null}

      {proposal.touchesAllowedTools ? (
        <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-warning-foreground">
          <ShieldAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>
            Modifies <code className="font-mono">allowed-tools</code> in frontmatter, which grants
            tool permissions in Claude Code.
          </span>
        </div>
      ) : null}

      {proposal.notices.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {proposal.notices.map((notice) => (
            <Badge
              key={`${notice.code}:${notice.path}`}
              size="sm"
              variant={notice.severity === "warning" ? "warning" : "info"}
            >
              <AlertTriangleIcon />
              {notice.message}
            </Badge>
          ))}
        </div>
      ) : null}

      {comparisonFiles === null ? (
        <p className="py-4 text-center text-xs text-muted-foreground">
          {baseRevisionQuery.error ?? "Loading base revision diff…"}
        </p>
      ) : (
        <SkillBundleDiffView oldFiles={comparisonFiles} newFiles={proposal.files} />
      )}

      {problem ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {problem}
        </p>
      ) : null}

      {mayChange ? (
        <div className="flex flex-wrap items-center gap-2 border-t pt-3">
          <div className="min-w-48 flex-1">
            <Input
              size="sm"
              value={note}
              placeholder="Optional review note"
              onChange={(event) => setNote(event.target.value)}
            />
          </div>
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={busy !== null}
            onClick={() => void reject()}
          >
            <XIcon />
            {busy === "reject" ? "Rejecting…" : "Reject"}
          </Button>
          <Button
            size="sm"
            disabled={busy !== null || !mayApprove || detail.skill.retiredAt !== null}
            title={
              detail.skill.retiredAt !== null
                ? "Unretire this skill before approving proposals."
                : mayApprove
                  ? undefined
                  : "Requires settings-write permission to approve proposals."
            }
            onClick={() => void approve()}
          >
            <CheckIcon />
            {busy === "approve" ? "Approving…" : "Approve & publish"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function SkillRevisionsTab({
  environmentId,
  detail,
  mayChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly detail: MoorageSkillDetail;
  readonly mayChange: boolean;
}) {
  const { skill, revisions, proposals } = detail;
  const products = useProducts();
  const mayApprove = useMayApproveProposals();
  const retired = skill.retiredAt !== null;
  const pendingProposals = proposals.filter((entry) => entry.status === "pending");

  const defaultToRev = skill.headRev;
  const defaultFromRev = revisions.find((entry) => entry.rev < defaultToRev)?.rev ?? null;

  const [toRevOverride, setToRevOverride] = useState<number | null>(null);
  const [fromRevOverride, setFromRevOverride] = useState<number | "empty" | null>(null);
  const [restoringRev, setRestoringRev] = useState<number | null>(null);

  const toRev =
    toRevOverride !== null && revisions.some((entry) => entry.rev === toRevOverride)
      ? toRevOverride
      : defaultToRev;
  const fromRev: number | null =
    fromRevOverride === "empty"
      ? null
      : fromRevOverride !== null && revisions.some((entry) => entry.rev === fromRevOverride)
        ? fromRevOverride
        : toRev === defaultToRev
          ? defaultFromRev
          : (revisions.find((entry) => entry.rev < toRev)?.rev ?? null);

  const toQuery = useSkillRevision(
    toRev === skill.headRev ? null : skill.name,
    toRev === skill.headRev ? null : toRev,
  );
  const fromQuery = useSkillRevision(
    fromRev === null || fromRev === skill.headRev ? null : skill.name,
    fromRev === null || fromRev === skill.headRev ? null : fromRev,
  );

  const toFiles: ReadonlyArray<MoorageSkillFile> | null =
    toRev === skill.headRev ? detail.headFiles : (toQuery.revision?.files ?? null);
  const fromFiles: ReadonlyArray<MoorageSkillFile> | null =
    fromRev === null
      ? []
      : fromRev === skill.headRev
        ? detail.headFiles
        : (fromQuery.revision?.files ?? null);

  const handleRestore = async (rev: number) => {
    if (restoringRev !== null || !mayChange || retired) return;
    const question = `Restore v${rev}?\nThis publishes v${skill.headRev + 1} with the exact files from v${rev}.`;
    const sure = await (requestConfirmDialog(question) ?? window.confirm(question));
    if (!sure) return;

    setRestoringRev(rev);
    const snapshot = await readSkillRevisionOnce(environmentId, skill.name, rev);
    if (snapshot === null) {
      setRestoringRev(null);
      toastManager.add({
        type: "error",
        title: `Could not load v${rev}`,
        description: "Try again in a moment.",
      });
      return;
    }
    const changes = computeBundleDiffChanges(detail.headFiles, snapshot.files);
    if (changes.length === 0) {
      setRestoringRev(null);
      toastManager.add({ type: "info", title: `v${rev} already matches current head` });
      return;
    }
    const sent = await publishSkill({
      name: skill.name,
      expectedRevision: skill.revision,
      changes,
      note: `Restore v${rev}`,
    });
    setRestoringRev(null);
    if ("problem" in sent) {
      toastManager.add({
        type: "error",
        title: `Could not restore v${rev}`,
        description: formatSkillError(sent.error, sent.problem, products),
      });
      return;
    }
    setToRevOverride(null);
    setFromRevOverride(null);
    toastManager.add({
      type: "success",
      title: `Restored v${rev} as v${sent.value.detail.skill.headRev}`,
    });
  };

  const handleExportZip = () => {
    if (!toFiles) return;
    downloadSkillZip(skill.name, toRev, toFiles);
  };

  const handleExportJson = () => {
    if (!toFiles) return;
    const revSummary = revisions.find((entry) => entry.rev === toRev);
    downloadSkillJson({
      name: skill.name,
      rev: toRev,
      scope: skill.scope,
      description: revSummary?.description ?? skill.description,
      files: toFiles,
    });
  };

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex max-w-5xl flex-col gap-6 p-5">
        {pendingProposals.length > 0 ? (
          <section aria-labelledby="skill-proposals-heading" className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <h2 id="skill-proposals-heading" className="text-sm font-semibold">
                Pending AI proposals ({pendingProposals.length})
              </h2>
            </div>
            {pendingProposals.map((proposal) => (
              <ProposalCard
                key={proposal.id}
                detail={detail}
                proposal={proposal}
                mayChange={mayChange}
                mayApprove={mayApprove}
              />
            ))}
          </section>
        ) : null}

        <section aria-labelledby="skill-revisions-heading" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <HistoryIcon aria-hidden className="size-4 text-muted-foreground" />
              <h2 id="skill-revisions-heading" className="text-sm font-semibold">
                Revision history
              </h2>
              <span className="text-xs text-muted-foreground tabular-nums">
                {revisions.length} {revisions.length === 1 ? "revision" : "revisions"}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="xs"
                variant="outline"
                disabled={toFiles === null}
                onClick={handleExportZip}
              >
                <DownloadIcon />
                Export .zip (v{toRev})
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={toFiles === null}
                onClick={handleExportJson}
              >
                <FileJsonIcon />
                Export JSON
              </Button>
            </div>
          </div>

          <div className="grid gap-4 lg:grid-cols-[17rem_minmax(0,1fr)]">
            <div className="flex flex-col overflow-hidden rounded-lg border bg-card divide-y self-start">
              {revisions.map((entry) => {
                const isHead = entry.rev === skill.headRev;
                const isSelected = entry.rev === toRev;
                return (
                  <div
                    key={entry.rev}
                    className={cn(
                      "flex flex-col gap-1.5 px-3 py-2.5 text-xs transition-colors",
                      isSelected ? "bg-accent/70" : "hover:bg-accent/30",
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setToRevOverride(entry.rev);
                          const previous = revisions.find((item) => item.rev < entry.rev);
                          setFromRevOverride(previous ? previous.rev : "empty");
                        }}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
                      >
                        <span className="font-mono font-semibold text-foreground tabular-nums">
                          v{entry.rev}
                        </span>
                        {isHead ? (
                          <Badge size="sm" variant="secondary">
                            Head
                          </Badge>
                        ) : null}
                        {entry.hasScripts ? (
                          <TerminalIcon
                            aria-label="Contains scripts"
                            className="size-3 shrink-0 text-muted-foreground"
                          />
                        ) : null}
                        <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
                          <ArtifactAge at={new Date(entry.createdAt).toISOString()} />
                        </span>
                      </button>
                    </div>
                    <p className="truncate text-muted-foreground">
                      {entry.note || "Published changes"}
                    </p>
                    <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
                      <span className="truncate">
                        {formatSkillActor(entry.actor)} · {entry.fileCount}{" "}
                        {entry.fileCount === 1 ? "file" : "files"} · {formatBytes(entry.totalBytes)}
                      </span>
                      {!isHead && mayChange && !retired ? (
                        <Button
                          size="micro"
                          variant="outline"
                          disabled={restoringRev !== null}
                          onClick={() => void handleRestore(entry.rev)}
                        >
                          <RotateCcwIcon />
                          {restoringRev === entry.rev ? "Restoring…" : "Restore"}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="flex min-w-0 flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/20 px-3 py-2 text-xs">
                <span className="text-muted-foreground">Compare</span>
                <div className="min-w-36">
                  <Select
                    value={fromRev === null ? "empty" : String(fromRev)}
                    onValueChange={(next) => {
                      if (next === null) return;
                      setFromRevOverride(next === "empty" ? "empty" : Number(next));
                    }}
                  >
                    <SelectTrigger size="xs" aria-label="Base revision">
                      <SelectValue>{fromRev === null ? "Empty" : `v${fromRev}`}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      <SelectItem value="empty">Empty (initial)</SelectItem>
                      {revisions.map((entry) => (
                        <SelectItem key={entry.rev} value={String(entry.rev)}>
                          v{entry.rev}
                          {entry.rev === skill.headRev ? " (Head)" : ""}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <span className="text-muted-foreground">→</span>
                <div className="min-w-36">
                  <Select
                    value={String(toRev)}
                    onValueChange={(next) => {
                      if (next !== null) setToRevOverride(Number(next));
                    }}
                  >
                    <SelectTrigger size="xs" aria-label="Target revision">
                      <SelectValue>v{toRev}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {revisions.map((entry) => (
                        <SelectItem key={entry.rev} value={String(entry.rev)}>
                          v{entry.rev}
                          {entry.rev === skill.headRev ? " (Head)" : ""}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              </div>

              {fromFiles === null || toFiles === null ? (
                <p role="status" className="py-8 text-center text-xs text-muted-foreground">
                  {fromQuery.error ?? toQuery.error ?? "Loading revision snapshot…"}
                </p>
              ) : (
                <SkillBundleDiffView
                  oldFiles={fromFiles}
                  newFiles={toFiles}
                  emptyLabel={
                    fromRev === toRev
                      ? "Pick two different revisions to compare changes."
                      : "No file differences between these revisions."
                  }
                />
              )}
            </div>
          </div>
        </section>
      </div>
    </ScrollArea>
  );
}
