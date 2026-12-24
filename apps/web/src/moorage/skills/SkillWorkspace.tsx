import type { ProjectEntry } from "@t3tools/client-runtime/moorage-sample-work";
import {
  projectsAtNewest,
  skillHasStaleOrBrokenPin,
  skillScopeLabel,
  skillSourceLink,
  skillBundleProblemText,
  skillStateOnPage,
  skillTrialText,
} from "@t3tools/client-runtime/moorage-skills";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageSkillDetail,
  MoorageSkillProposalDetail,
  MoorageSkillSummary,
} from "@t3tools/contracts/moorageSkills";
import { checkSkillBundle } from "@t3tools/shared/moorageSkillBundle";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowLeftIcon,
  BookOpenIcon,
  DownloadIcon,
  FlaskConicalIcon,
  GitBranchIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SendIcon,
} from "lucide-react";
import { useId, useState } from "react";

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
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import type { WorkScope } from "../products/data";
import { send, skillsEnvironment, useProducts } from "../products/store";
import { downloadSkillZip } from "./bundleHelpers";
import {
  skillProblem,
  useMayChangeSkills,
  useSkillDetail,
  useSkillsHome,
  useSkillSuggestions,
} from "./data";
import { SkillBundleEditor } from "./SkillBundleEditor";
import { useSkillDraft } from "./skillDraft";
import { Field } from "./SkillFields";
import { SkillRevisionsTab } from "./SkillRevisionsTab";
import { SkillStateBadge } from "./SkillRow";
import { SkillScopeTab } from "./SkillScopeTab";
import { SkillWorkspaceNotices, useOfferUndo } from "./SkillWorkspaceNotices";
import { ChangeWithAgent, TrySkill } from "./TrySkill";

type WorkspaceTab = "edit" | "scope" | "versions";

function PublishDialog({
  skill,
  projects,
  note,
  mayPublish,
  onNote,
  onClose,
  onPublish,
}: {
  readonly skill: MoorageSkillSummary;
  /** To choose the one that gets it first from; null publishes for all. */
  readonly projects: ReadonlyArray<ProjectEntry> | null;
  readonly note: string;
  readonly mayPublish: boolean;
  readonly onNote: (note: string) => void;
  readonly onClose: () => void;
  readonly onPublish: (onlyFor: string | undefined) => void;
}) {
  const gt = useGT();
  const formId = useId();
  const inputId = useId();
  const [chosen, setChosen] = useState(projects?.[0]?.slug);
  const project = gt`Project`;
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{gt`Publish ${{ skill: skill.name }}`}</DialogTitle>
          <DialogDescription>
            {projects === null
              ? gt`The note is shown in the list of versions.`
              : gt`Only this project gets the new version. Everywhere else it stays at version ${{ version: skill.headRev }} until you choose “Now for all”.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (mayPublish) onPublish(chosen);
            }}
          >
            {projects === null ? null : (
              <Field label={project}>
                {(control) => (
                  <Select
                    value={chosen ?? null}
                    onValueChange={(next) => setChosen(next ?? undefined)}
                  >
                    <SelectTrigger {...control} size="sm" aria-label={project}>
                      <SelectValue>
                        {projects.find(({ slug }) => slug === chosen)?.name ?? ""}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {projects.map(({ slug, name }) => (
                        <SelectItem key={slug} value={slug}>
                          {name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                )}
              </Field>
            )}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={inputId}>{gt`What changed?`}</Label>
              <Input
                id={inputId}
                autoFocus
                value={note}
                onChange={(event) => onNote(event.target.value)}
              />
            </div>
            {mayPublish ? null : (
              <p role="status" className="text-xs text-muted-foreground">
                {gt`This can't be published right now. Close this window to see why; your note is kept.`}
              </p>
            )}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            {gt`Cancel`}
          </Button>
          <Button size="sm" type="submit" form={formId} disabled={!mayPublish}>
            {gt({ context: "verb, makes a new version of a skill" })`Publish`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function SkillSourceRow({
  skill,
  mayCheck,
  onFound,
}: {
  readonly skill: MoorageSkillSummary;
  readonly mayCheck: boolean;
  readonly onFound: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [checking, setChecking] = useState(false);
  const { source } = skill;
  if (source === null) return null;
  const { label, url } = skillSourceLink(source);

  const check = async () => {
    setChecking(true);
    const result = await send(skillsEnvironment.linkCheck, { name: skill.name });
    setChecking(false);
    if (!("value" in result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not check for a newer version`,
        description: skillProblem(result, m),
      });
      return;
    }
    if (result.value.proposal === null) {
      toastManager.add({ type: "success", title: gt`This is the newest version` });
      return;
    }
    toastManager.add({
      type: "info",
      title: gt`There is a newer version`,
      description: gt`Look at what it changes before you take it.`,
    });
    onFound();
  };

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-1 text-xs text-muted-foreground">
      <GitBranchIcon aria-hidden className="size-3.5 shrink-0" />
      <p className="min-w-0 flex-1">
        <T>
          From{" "}
          <Var>
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              dir="ltr"
              className="break-all text-foreground underline-offset-2 hover:underline"
            >
              {label} <span className="font-mono">{source.commit.slice(0, 7)}</span>
            </a>
          </Var>
        </T>
        {skill.headRev === source.takenRev ? null : <> · {gt`changed here since`}</>}
      </p>
      {mayCheck ? (
        <Button size="xs" variant="ghost" disabled={checking} onClick={() => void check()}>
          <RefreshCwIcon />
          {checking ? gt`Checking…` : gt`Check for a newer version`}
        </Button>
      ) : null}
    </div>
  );
}

function SkillTrialRow({
  skill,
  mayChange,
}: {
  readonly skill: MoorageSkillSummary;
  readonly mayChange: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const products = useProducts();
  const [ending, setEnding] = useState(false);
  const text = skillTrialText(skill, products, m);
  if (text === null) return null;

  const end = async () => {
    setEnding(true);
    const { name, revision: expectedRevision } = skill;
    const sent = await send(skillsEnvironment.endTrial, { name, expectedRevision });
    setEnding(false);
    toastManager.add(
      "problem" in sent
        ? {
            type: "error",
            title: gt`The version is still only for one project`,
            description: skillProblem(sent, m),
          }
        : { type: "success", title: gt`Version ${{ version: skill.headRev }} is now for all` },
    );
  };

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-1 text-xs">
      <FlaskConicalIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <p className="min-w-0 flex-1 basis-60">{text}</p>
      {mayChange ? (
        <Button size="xs" variant="outline" disabled={ending} onClick={() => void end()}>
          {gt`Now for all`}
        </Button>
      ) : null}
    </div>
  );
}

function TabDot({ label, className }: { readonly label: string; readonly className: string }) {
  return <span role="img" aria-label={label} className={`size-1.5 rounded-full ${className}`} />;
}

function LoadedSkillWorkspace({
  environmentId,
  detail,
  activeScope,
  onRetryRead,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly detail: MoorageSkillDetail;
  readonly activeScope: WorkScope;
  readonly onRetryRead: (() => void) | null;
  readonly onBack: () => void;
}) {
  const { skill, headFiles, proposals } = detail;
  const gt = useGT();
  const m = useMessages();
  const products = useProducts();
  const { home } = useSkillsHome();
  const offerUndo = useOfferUndo();
  const mayChange = useMayChangeSkills();
  const retired = skill.retiredAt !== null;
  const canEdit = mayChange && !retired;
  const mayChangeNow = mayChange && home.connected;

  const { draft, state } = useSkillDraft(environmentId, detail);
  const suggested = useSkillSuggestions();
  const opensAt: WorkspaceTab = (
    suggested.error === null
      ? suggested.suggestions.some(({ isNew, skillName }) => !isNew && skillName === skill.name)
      : proposals.length > 0
  )
    ? "versions"
    : "edit";
  const [chosenTab, setTab] = useState<WorkspaceTab | null>(null);
  // Decided once, on a fresh answer: a suggestion that comes later must not take the editor away.
  if (chosenTab === null && !suggested.refreshing) setTab(opensAt);
  const tab = chosenTab ?? opensAt;
  const [comparing, setComparing] = useState(false);
  const [dialog, setDialog] = useState<"note" | "first" | null>(null);
  const [note, setNote] = useState("");

  // Someone who can't edit sees what is in use, never a draft left behind.
  const files = canEdit ? state.files : headFiles;
  const check = checkSkillBundle(skill.name, files);
  const pinStatus = skillHasStaleOrBrokenPin(skill);
  const mayPublish = canEdit && home.connected && state.publishable;
  const whereItIsOn = gt`Where it is on`;
  // With fewer there is nobody to keep it from, and an older server would give it to all.
  const reached = skill.trial === null ? projectsAtNewest(skill, products) : [];
  const shown = new Set(activeScope.projects.map(({ slug }) => slug));
  const firstChoices = reached.toSorted(
    (left, right) => Number(shown.has(right.slug)) - Number(shown.has(left.slug)),
  );

  const publish = async (withNote?: string, onlyFor?: string) => {
    setDialog(null);
    if (!mayPublish) return;
    const title = gt`${{ skill: skill.name }} was not published`;
    if (check.problem !== null) {
      toastManager.add({
        type: "error",
        title,
        description: skillBundleProblemText(check.problem, m),
      });
      return;
    }
    const result = await draft.publish(withNote, onlyFor);
    if (result.state === "published") {
      setNote("");
      const published = gt`Published ${{ skill: skill.name }} version ${{ version: result.rev }}`;
      if (skill.bindings.some(({ mode }) => mode !== "off")) {
        toastManager.add({ type: "success", title: published });
        return;
      }
      const toastId = toastManager.add({
        type: "success",
        title: published,
        description: gt`It is off, so no agent gets it yet.`,
        actionProps: {
          children: gt`Turn it on…`,
          onClick: () => {
            toastManager.close(toastId);
            setTab("scope");
          },
        },
      });
    } else if (result.state === "changed-elsewhere")
      toastManager.add({
        type: "warning",
        title,
        description: gt`Someone published a newer version. Your draft is still here.`,
      });
    else if (result.state === "failed")
      toastManager.add({
        type: "error",
        title,
        description: skillProblem(result, m),
      });
  };

  const compare = () => {
    setTab("edit");
    setComparing(true);
  };

  const editSuggestion = ({
    proposal,
    files: suggested,
    baseFiles,
  }: MoorageSkillProposalDetail) => {
    const hadDraft = state.dirty;
    const undo = draft.open(suggested, {
      rev: proposal.baseRevision ?? skill.headRev,
      files: baseFiles,
    });
    setTab("edit");
    setComparing(false);
    if (hadDraft) offerUndo({ title: gt`The suggestion replaced your draft`, undo });
  };

  const sectionTabs = (
    <ToggleGroup
      aria-label={gt`Parts of the skill`}
      value={[tab]}
      onValueChange={([next]) => {
        if (next === "edit" || next === "scope" || next === "versions") setTab(next);
      }}
    >
      <ToggleGroupItem value="edit">
        <span>{canEdit ? gt({ context: "verb, tab" })`Edit` : gt`Files`}</span>
        {canEdit && state.dirty ? (
          <TabDot label={gt`Unpublished draft`} className="bg-warning-foreground" />
        ) : null}
      </ToggleGroupItem>
      <ToggleGroupItem value="scope">
        <span>{whereItIsOn}</span>
        {pinStatus.broken ? (
          <TabDot label={gt`Set to a version of a retired skill`} className="bg-destructive" />
        ) : pinStatus.stale ? (
          <TabDot label={gt`Set to an older version`} className="bg-warning-foreground" />
        ) : null}
      </ToggleGroupItem>
      <ToggleGroupItem value="versions">
        <span>{gt`Versions`}</span>
        {proposals.length > 0 ? (
          <TabDot label={gt`Suggestions are waiting`} className="bg-decision" />
        ) : null}
      </ToggleGroupItem>
    </ToggleGroup>
  );

  return (
    <article
      aria-label={gt`Skill ${{ skill: skill.name }}`}
      className="flex h-full min-h-0 flex-col overflow-hidden bg-background"
    >
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <Button size="sm" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon />
          <span className="max-sm:sr-only">{gt({ context: "go to the previous page" })`Back`}</span>
        </Button>

        <div className="flex min-w-0 flex-1 items-center gap-2 md:flex-initial">
          <h2 className="truncate font-mono text-sm font-semibold text-foreground">{skill.name}</h2>
          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
            v{skill.headRev}
          </span>
          <SharedTooltipTrigger
            label={whereItIsOn}
            render={
              <button
                type="button"
                onClick={() => setTab("scope")}
                className="inline-flex shrink-0 cursor-pointer items-center gap-2"
              />
            }
          >
            {retired ? (
              <Badge size="sm" variant="warning">
                {gt({ context: "a skill that is no longer in use" })`Retired`}
              </Badge>
            ) : (
              <>
                <SkillStateBadge state={skillStateOnPage(skill, activeScope, products)} />
                <Badge size="sm" variant="outline" className="max-sm:hidden">
                  {skillScopeLabel(skill.scope, products, m)}
                </Badge>
              </>
            )}
          </SharedTooltipTrigger>
        </div>

        <div className="mx-auto hidden shrink-0 md:block">{sectionTabs}</div>

        <div className="flex shrink-0 items-center gap-1.5">
          <TrySkill skill={skill} activeScope={activeScope} dirty={canEdit && state.dirty} />

          {canEdit && (state.dirty || state.publishing) ? (
            <Button size="sm" disabled={!mayPublish} onClick={() => void publish()}>
              <SendIcon />
              {state.publishing
                ? gt`Publishing…`
                : gt({ context: "verb, makes a new version of a skill" })`Publish`}
            </Button>
          ) : null}

          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-sm" variant="ghost" aria-label={gt`More for this skill`}>
                  <MoreHorizontalIcon />
                </Button>
              }
            />
            <MenuPopup align="end">
              {canEdit && state.dirty ? (
                <>
                  {firstChoices.length > 1 ? (
                    <MenuItem disabled={!mayPublish} onClick={() => setDialog("first")}>
                      <FlaskConicalIcon />
                      <MenuItemLabel>{gt`Publish for one project first…`}</MenuItemLabel>
                    </MenuItem>
                  ) : null}
                  <MenuItem disabled={!mayPublish} onClick={() => setDialog("note")}>
                    <SendIcon />
                    <MenuItemLabel>{gt`Publish with a note…`}</MenuItemLabel>
                  </MenuItem>
                  <MenuItem
                    variant="destructive"
                    disabled={state.publishing}
                    onClick={() => offerUndo({ title: gt`Draft discarded`, undo: draft.discard() })}
                  >
                    <RotateCcwIcon />
                    <MenuItemLabel>{gt`Discard draft`}</MenuItemLabel>
                  </MenuItem>
                  <MenuSeparator />
                </>
              ) : null}
              {canEdit ? <ChangeWithAgent skill={skill} activeScope={activeScope} /> : null}
              <MenuItem
                onClick={() => void downloadSkillZip(skill.name, `v${skill.headRev}`, headFiles)}
              >
                <DownloadIcon />
                <MenuItemLabel>
                  {gt`Export version ${{ version: skill.headRev }} (.zip)`}
                </MenuItemLabel>
              </MenuItem>
              {state.dirty ? (
                <MenuItem onClick={() => void downloadSkillZip(skill.name, "draft", state.files)}>
                  <DownloadIcon />
                  <MenuItemLabel>{gt`Export draft (.zip)`}</MenuItemLabel>
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        </div>
      </header>

      <div className="flex shrink-0 items-center justify-center border-b px-3 py-1.5 md:hidden">
        {sectionTabs}
      </div>

      <SkillSourceRow
        skill={skill}
        mayCheck={mayChangeNow && !retired}
        onFound={() => setTab("versions")}
      />
      {retired ? null : <SkillTrialRow skill={skill} mayChange={mayChangeNow} />}
      <SkillWorkspaceNotices
        draft={draft}
        state={state}
        canEdit={canEdit}
        awayServer={home.connected ? null : (home.server?.label ?? null)}
        headRev={skill.headRev}
        onRetryRead={onRetryRead}
        onCompare={compare}
      />

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {tab === "edit" ? (
          <SkillBundleEditor
            environmentId={environmentId}
            skillName={skill.name}
            files={files}
            check={check}
            canEdit={canEdit}
            draft={draft}
            state={state}
            comparing={comparing}
            onComparing={setComparing}
            onPublish={() => void publish()}
          />
        ) : tab === "scope" ? (
          <SkillScopeTab detail={detail} activeScope={activeScope} mayChange={mayChangeNow} />
        ) : (
          <SkillRevisionsTab
            environmentId={environmentId}
            detail={detail}
            mayChange={mayChangeNow}
            onEditSuggestion={editSuggestion}
            editor={canEdit ? { hasDraft: state.dirty, open: () => setTab("edit") } : null}
          />
        )}
      </div>

      {dialog !== null ? (
        <PublishDialog
          skill={skill}
          projects={dialog === "first" ? firstChoices : null}
          note={note}
          mayPublish={mayPublish}
          onNote={setNote}
          onClose={() => setDialog(null)}
          onPublish={(onlyFor) => void publish(note, onlyFor)}
        />
      ) : null}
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
  const gt = useGT();
  const { detail, loading, notFound, error, refresh } = useSkillDetail(skillName);

  if (detail !== null) {
    return (
      <LoadedSkillWorkspace
        key={`${environmentId}:${skillName}`}
        environmentId={environmentId}
        detail={detail}
        activeScope={activeScope}
        onRetryRead={error === null ? null : refresh}
        onBack={onBack}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <Button size="sm" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon />
          <span>{gt({ context: "go to the previous page" })`Back`}</span>
        </Button>
        <span className="truncate font-mono text-sm font-medium text-muted-foreground">
          {skillName}
        </span>
      </header>
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        {notFound ? (
          <PageEmptyState
            icon={<BookOpenIcon />}
            title={gt`There is no skill named ${{ skill: skillName }}`}
            description={gt`The link may be outdated, or for another server.`}
          >
            <Button size="sm" variant="outline" onClick={onBack}>
              {gt`Back to skills`}
            </Button>
          </PageEmptyState>
        ) : loading ? (
          <p role="status" className="text-sm text-muted-foreground">
            {gt`Loading skill…`}
          </p>
        ) : (
          <PageEmptyState
            icon={<BookOpenIcon />}
            title={gt`Could not load the skill`}
            description={error ?? gt`Try again in a moment.`}
          >
            <Button size="sm" variant="outline" onClick={refresh}>
              {gt`Try again`}
            </Button>
          </PageEmptyState>
        )}
      </div>
    </div>
  );
}
