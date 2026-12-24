/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { skillHasStaleOrBrokenPin } from "@t3tools/client-runtime/moorage-skills";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageSkillDetail } from "@t3tools/contracts/moorageSkills";
import {
  ArrowLeftIcon,
  BookOpenIcon,
  DownloadIcon,
  FileJsonIcon,
  MoreHorizontalIcon,
  PlayIcon,
  RotateCcwIcon,
  SendIcon,
} from "lucide-react";
import { useId, useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { PageEmptyState } from "~/components/PageEmptyState";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Menu,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { toastManager } from "~/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import type { WorkScope } from "../products/data";
import { checkoutsOf, defaultCheckout } from "../products/scope";
import { useProducts } from "../products/store";
import { downloadSkillJson, downloadSkillZip } from "./bundleHelpers";
import { formatSkillScope, useMayChangeSkills, useSkillDetail } from "./data";
import { SkillBundleEditor } from "./SkillBundleEditor";
import { useSkillDraft } from "./skillDraft";
import { SkillRevisionsTab } from "./SkillRevisionsTab";
import { SkillScopeTab } from "./SkillScopeTab";

type WorkspaceTab = "edit" | "scope" | "revisions";

function PublishWithNoteDialog({
  open,
  skillName,
  publishing,
  onClose,
  onPublish,
}: {
  readonly open: boolean;
  readonly skillName: string;
  readonly publishing: boolean;
  readonly onClose: () => void;
  readonly onPublish: (note: string) => void;
}) {
  const inputId = useId();
  const [note, setNote] = useState("");
  const close = () => {
    setNote("");
    onClose();
  };
  const submit = () => {
    onPublish(note);
    setNote("");
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>Publish ${skillName}</DialogTitle>
          <DialogDescription>Add an optional note describing this revision.</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={inputId}>Revision note</Label>
            <Input
              id={inputId}
              autoFocus
              value={note}
              placeholder="What changed in this revision?"
              onChange={(event) => setNote(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !publishing) {
                  event.preventDefault();
                  submit();
                }
              }}
            />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={close}>
            Cancel
          </Button>
          <Button size="sm" disabled={publishing} onClick={submit}>
            {publishing ? "Publishing…" : "Publish"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function LoadedSkillWorkspace({
  environmentId,
  detail,
  activeScope,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly detail: MoorageSkillDetail;
  readonly activeScope: WorkScope;
  readonly onBack: () => void;
}) {
  const { skill, proposals } = detail;
  const products = useProducts();
  const folders = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { handleNewThread, defaultProjectRef } = useHandleNewThread();
  const mayChange = useMayChangeSkills();
  const retired = skill.retiredAt !== null;
  const canEdit = mayChange && !retired;

  const { draft, state: draftState } = useSkillDraft(environmentId, detail);
  const [tab, setTab] = useState<WorkspaceTab>("edit");
  const [noteDialogOpen, setNoteDialogOpen] = useState(false);

  const pinStatus = skillHasStaleOrBrokenPin(skill);
  const pendingProposalCount = proposals.filter((entry) => entry.status === "pending").length;
  const scopeLabel = formatSkillScope(skill.scope, products);

  const handlePublish = async (note?: string) => {
    setNoteDialogOpen(false);
    const result = await draft.publish(note);
    if (result.ok) {
      if (result.changed && result.detail) {
        toastManager.add({
          type: "success",
          title: `Published $${skill.name} v${result.detail.skill.headRev}`,
        });
      }
      return;
    }
    if (!result.conflict) {
      toastManager.add({
        type: "error",
        title: `Could not publish $${skill.name}`,
        description: result.problem,
      });
    }
  };

  const handleTryInNewThread = () => {
    const prompt = `$moorage:${skill.name} `;
    const activeCheckouts = checkoutsOf(activeScope.projects, folders);
    const ownedProjectSlug = skill.scope.kind === "project" ? skill.scope.slug : null;
    const ownedProject =
      ownedProjectSlug !== null
        ? products
            .flatMap((product) => product.projects)
            .find((project) => project.slug === ownedProjectSlug)
        : undefined;
    const ownedCheckouts = ownedProject ? checkoutsOf([ownedProject], folders) : [];
    const targetCheckout =
      defaultCheckout(activeCheckouts, primaryEnvironmentId) ??
      defaultCheckout(ownedCheckouts, primaryEnvironmentId);
    const targetRef = targetCheckout
      ? scopeProjectRef(targetCheckout.environmentId, targetCheckout.id)
      : defaultProjectRef;

    if (targetRef === null) {
      openCommandPalette({ open: "new-thread-in" });
      return;
    }
    if (draftState.dirty) {
      toastManager.add({
        type: "info",
        title: `Testing published v${skill.headRev}`,
        description: "Publish your local edits to test changes in new threads.",
      });
    }
    void handleNewThread(targetRef, { prompt });
  };

  const sectionTabs = (
    <ToggleGroup
      aria-label="Skill workspace section"
      value={[tab]}
      onValueChange={([next]) => {
        if (next === "edit" || next === "scope" || next === "revisions") setTab(next);
      }}
    >
      <ToggleGroupItem value="edit">
        <span>Edit</span>
        {draftState.dirty ? (
          <span
            aria-label="Unsaved edits"
            className="size-1.5 rounded-full bg-warning-foreground"
          />
        ) : null}
      </ToggleGroupItem>
      <ToggleGroupItem value="scope">
        <span>Scope &amp; Pins</span>
        {pinStatus.broken ? (
          <span aria-label="Broken pin" className="size-1.5 rounded-full bg-destructive" />
        ) : pinStatus.stale ? (
          <span aria-label="Stale pin" className="size-1.5 rounded-full bg-warning-foreground" />
        ) : null}
      </ToggleGroupItem>
      <ToggleGroupItem value="revisions">
        <span>Revisions</span>
        {pendingProposalCount > 0 ? (
          <span
            aria-label={`${pendingProposalCount} pending proposals`}
            className="size-1.5 rounded-full bg-decision"
          />
        ) : null}
      </ToggleGroupItem>
    </ToggleGroup>
  );

  return (
    <article
      aria-label={`Skill ${skill.name}`}
      className="flex h-full min-h-0 flex-col overflow-hidden bg-background"
    >
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <Button size="sm" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon />
          <span className="max-sm:sr-only">Back</span>
        </Button>

        <div className="flex min-w-0 flex-1 items-center gap-2 md:flex-initial">
          <h2 className="truncate font-mono text-sm font-semibold text-foreground">
            ${skill.name}
          </h2>
          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
            v{skill.headRev}
          </span>
          <button
            type="button"
            onClick={() => setTab("scope")}
            className="hidden shrink-0 cursor-pointer sm:inline-flex"
          >
            <Badge size="sm" variant={retired ? "warning" : "outline"}>
              {retired ? "Retired" : scopeLabel}
            </Badge>
          </button>
        </div>

        <div className="mx-auto hidden shrink-0 md:block">{sectionTabs}</div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="sm" variant="outline" disabled={retired} onClick={handleTryInNewThread}>
            <PlayIcon />
            <span className="max-lg:sr-only">Try in new thread</span>
          </Button>

          {canEdit && draftState.dirty && draftState.status !== "changed" ? (
            <Button
              size="sm"
              disabled={draftState.status === "publishing"}
              onClick={() => void handlePublish()}
            >
              <SendIcon />
              {draftState.status === "publishing" ? "Publishing…" : "Publish"}
            </Button>
          ) : null}

          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-sm" variant="ghost" aria-label="Skill actions">
                  <MoreHorizontalIcon />
                </Button>
              }
            />
            <MenuPopup align="end">
              {canEdit && draftState.dirty && draftState.status !== "changed" ? (
                <>
                  <MenuItem onClick={() => setNoteDialogOpen(true)}>
                    <SendIcon />
                    <MenuItemLabel>Publish with note…</MenuItemLabel>
                  </MenuItem>
                  <MenuItem variant="destructive" onClick={draft.discard}>
                    <RotateCcwIcon />
                    <MenuItemLabel>Discard draft</MenuItemLabel>
                  </MenuItem>
                  <MenuSeparator />
                </>
              ) : null}
              <MenuItem
                onClick={() => downloadSkillZip(skill.name, skill.headRev, draftState.files)}
              >
                <DownloadIcon />
                <MenuItemLabel>Export bundle (.zip)</MenuItemLabel>
              </MenuItem>
              <MenuItem
                onClick={() =>
                  downloadSkillJson({
                    name: skill.name,
                    rev: skill.headRev,
                    scope: skill.scope,
                    description: skill.description,
                    files: draftState.files,
                  })
                }
              >
                <FileJsonIcon />
                <MenuItemLabel>Export JSON</MenuItemLabel>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </header>

      <div className="flex shrink-0 items-center justify-center border-b px-3 py-1.5 md:hidden">
        {sectionTabs}
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {tab === "edit" ? (
          <SkillBundleEditor
            environmentId={environmentId}
            skillName={skill.name}
            notices={skill.notices}
            canEdit={canEdit}
            draft={draft}
            draftState={draftState}
            onPublish={() => void handlePublish()}
          />
        ) : tab === "scope" ? (
          <SkillScopeTab detail={detail} activeScope={activeScope} mayChange={mayChange} />
        ) : (
          <SkillRevisionsTab environmentId={environmentId} detail={detail} mayChange={mayChange} />
        )}
      </div>

      <PublishWithNoteDialog
        open={noteDialogOpen}
        skillName={skill.name}
        publishing={draftState.status === "publishing"}
        onClose={() => setNoteDialogOpen(false)}
        onPublish={(note) => void handlePublish(note)}
      />
    </article>
  );
}

export function SkillWorkspace({
  environmentId,
  skillName,
  activeScope,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly skillName: string;
  readonly activeScope: WorkScope;
  readonly onBack: () => void;
}) {
  const { detail, loading, notFound, error, refresh } = useSkillDetail(skillName);

  if (detail !== null) {
    return (
      <LoadedSkillWorkspace
        key={skillName}
        environmentId={environmentId}
        detail={detail}
        activeScope={activeScope}
        onBack={onBack}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <Button size="sm" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon />
          <span>Back</span>
        </Button>
        <span className="truncate font-mono text-sm font-medium text-muted-foreground">
          ${skillName}
        </span>
      </header>
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        {notFound ? (
          <PageEmptyState
            icon={<BookOpenIcon />}
            title={`$${skillName} was not found`}
            description="It may have been removed or belongs to another server."
          >
            <Button size="sm" variant="outline" onClick={onBack}>
              Back to skills
            </Button>
          </PageEmptyState>
        ) : loading ? (
          <p role="status" className="text-sm text-muted-foreground">
            Loading skill…
          </p>
        ) : (
          <PageEmptyState
            icon={<BookOpenIcon />}
            title="Could not load skill"
            description={error ?? "Try again in a moment."}
          >
            <Button size="sm" variant="outline" onClick={refresh}>
              Retry
            </Button>
          </PageEmptyState>
        )}
      </div>
    </div>
  );
}
