import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatBuildBytes } from "@t3tools/client-runtime/state/builds";
import {
  askAboutStorage,
  canRemoveBuilds,
  describeStorageDisk,
  describeStorageEntry,
  describeStorageProgress,
  describeStorageSize,
  describeTemporaryDays,
  describeStorageAsides,
  describeTemporaryProblem,
  filterStorage,
  STORAGE_COPY,
  STORAGE_FILTERS,
  STORAGE_SHOWN,
  storageFailureText,
  type StorageFilter,
  storageMarks,
  type StorageQuestion,
  storageTotal,
  TEMPORARY_DAYS,
} from "@t3tools/client-runtime/state/moorage-storage";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  StorageEntry,
  StorageOverview,
  StorageRemovePart,
} from "@t3tools/contracts/moorageStorage";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { textDirection } from "@t3tools/shared/textDirection";
import { Link } from "@tanstack/react-router";
import { T, Var, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "../../lib/utils";
import { storageEnvironment } from "../../state/builds";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

interface Asked {
  readonly entry: StorageEntry;
  readonly part: StorageRemovePart;
  readonly proof: string;
  readonly question: StorageQuestion;
}

function Row(props: {
  readonly title: ReactNode;
  readonly hint: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5">
      <div className="min-w-0 flex-1 basis-64">
        <span className="block text-sm text-foreground">{props.title}</span>
        <span className="block text-xs text-muted-foreground">{props.hint}</span>
      </div>
      {props.children}
    </div>
  );
}

function DisksSection({ overview }: { readonly overview: StorageOverview }) {
  const m = useMessages();
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-medium text-foreground">
        <T>Room on the disks</T>
      </h2>
      {overview.disks.map((disk) => (
        <div key={disk.id} className="space-y-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">
              {disk.path === undefined ? null : (
                <span className="font-mono text-foreground">{disk.path} </span>
              )}
              {disk.isMain ? <T>holds the folder for what agents make</T> : null}
            </span>
            <span className="tabular-nums">{describeStorageDisk(disk, m)}</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/8">
            <div
              className={cn("h-full", disk.free / disk.total < 0.1 ? "bg-warning" : "bg-info")}
              style={{ width: `${(100 * (1 - disk.free / disk.total)).toFixed(1)}%` }}
            />
          </div>
        </div>
      ))}
    </section>
  );
}

function SettingsPart(props: {
  readonly environmentId: EnvironmentId;
  readonly overview: StorageOverview;
}) {
  const { environmentId, overview } = props;
  const gt = useGT();
  const m = useMessages();
  const settings = useAtomValue(environmentPresentations.presentationsAtom).get(environmentId)
    ?.serverConfig?.settings;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const setFolder = useAtomCommand(storageEnvironment.setFolder);
  const [draft, setDraft] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [showsProjects, setShowsProjects] = useState(false);
  if (settings === undefined) return null;
  const saved = overview.isFolderChosen ? (overview.folder ?? "") : "";
  const problem = describeTemporaryProblem(overview, m);
  const change = (patch: Parameters<typeof updateSettings>[0]["input"]["patch"]) =>
    void updateSettings({ environmentId, input: { patch } });
  const handleSave = async () => {
    setIsSaving(true);
    const result = await setFolder({ environmentId, input: { folder: draft ?? "" } });
    setIsSaving(false);
    const description = storageFailureText(result, m);
    if (description === null) setDraft(null);
    else toastManager.add({ type: "error", title: m(STORAGE_COPY.notSaved), description });
  };
  const setProjectRust = (id: ProjectId, isInWorktree: boolean) =>
    change({
      projectSettingsOverrides: {
        [id]: {
          ...settings.projectSettingsOverrides[id],
          rustBuilds: isInWorktree ? "worktree" : "computer",
        },
      },
    });
  return (
    <section className="divide-y border-y">
      <div className="space-y-2 py-2.5">
        <div>
          <span className="block text-sm text-foreground">{m(STORAGE_COPY.folder)}</span>
          <span className="mb-2 block text-xs text-muted-foreground">
            {m(STORAGE_COPY.folderHint)}
          </span>
          <span className="flex items-center gap-2">
            <Input
              size="sm"
              aria-label={m(STORAGE_COPY.folder)}
              dir="ltr"
              spellCheck={false}
              autoCapitalize="none"
              placeholder={overview.folder}
              value={draft ?? saved}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={isSaving || draft === null || draft.trim() === saved}
              onClick={() => void handleSave()}
            >
              <T>Save</T>
            </Button>
          </span>
        </div>
        {overview.isFolderChosen ? null : (
          <p className="text-xs text-muted-foreground">{m(STORAGE_COPY.folderDefault)}</p>
        )}
        {problem === null ? null : <p className="text-xs text-warning-foreground">{problem}</p>}
      </div>
      {overview.temporary.clearsItself ? (
        <Row title={m(STORAGE_COPY.temporary)} hint={m(STORAGE_COPY.temporaryHint)}>
          <div className="w-full sm:w-44">
            <Select
              value={String(settings.temporaryFilesAfterDays)}
              onValueChange={(value) => {
                if (value !== null)
                  change({ temporaryFilesAfterDays: value === "null" ? null : Number(value) });
              }}
            >
              <SelectTrigger size="sm" aria-label={m(STORAGE_COPY.temporary)}>
                <SelectValue>
                  {(value: string) =>
                    describeTemporaryDays(value === "null" ? null : Number(value), m)
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {TEMPORARY_DAYS.map((days) => (
                  <SelectItem key={String(days)} value={String(days)} hideIndicator>
                    {describeTemporaryDays(days, m)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        </Row>
      ) : null}
      {overview.rust === null ? null : (
        <>
          <Row title={m(STORAGE_COPY.rust)} hint={m(STORAGE_COPY.rustHint)}>
            <Switch
              checked={settings.rustBuilds === "worktree"}
              aria-label={m(STORAGE_COPY.rust)}
              onCheckedChange={(checked) =>
                change({ rustBuilds: checked ? "worktree" : "computer" })
              }
            />
          </Row>
          {overview.rust.projects.length === 0 ? null : (
            <div className="py-1.5">
              <Button
                size="micro"
                variant="ghost-muted"
                aria-expanded={showsProjects}
                onClick={() => setShowsProjects(!showsProjects)}
              >
                {showsProjects ? <ChevronDownIcon /> : <ChevronRightIcon />}
                {m(STORAGE_COPY.rustProjects)}
              </Button>
            </div>
          )}
          {(showsProjects ? overview.rust.projects : []).map(({ id, name }) => (
            <div key={id} className="flex min-h-9 items-center justify-between gap-4 ps-4">
              <span className="truncate text-sm text-foreground" dir="auto">
                {name}
              </span>
              <Switch
                checked={resolveProjectSettings(settings, id).settings.rustBuilds === "worktree"}
                aria-label={gt`Rust builds of ${{ name }} in their worktree`}
                onCheckedChange={(checked) => setProjectRust(id, checked)}
              />
            </div>
          ))}
        </>
      )}
      <Row title={m(STORAGE_COPY.incremental)} hint={m(STORAGE_COPY.incrementalHint)}>
        <Switch
          checked={settings.rustIncremental}
          aria-label={m(STORAGE_COPY.incremental)}
          onCheckedChange={(checked) => change({ rustIncremental: checked })}
        />
      </Row>
    </section>
  );
}

function EntryRow(props: {
  readonly environmentId: EnvironmentId;
  readonly entry: StorageEntry;
  readonly now: number;
  readonly isAsking: boolean;
  readonly onAsk: ((entry: StorageEntry, part: StorageRemovePart) => void) | null;
}) {
  const { environmentId, entry, onAsk } = props;
  const gt = useGT();
  const m = useMessages();
  const { title, isThread, details } = describeStorageEntry(entry, m);
  const isBusy = props.isAsking || entry.now === "removing";
  return (
    <div className="space-y-1 py-3">
      <div className="flex items-baseline justify-between gap-4">
        <div className="min-w-0 truncate text-sm font-medium text-foreground">
          {isThread && entry.thread && entry.threadState !== "deleted" ? (
            <Link
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams(scopeThreadRef(environmentId, entry.thread.id))}
              dir={textDirection(title)}
              className="hover:underline"
            >
              {title}
            </Link>
          ) : (
            <span dir="auto">{title}</span>
          )}
        </div>
        <span className="shrink-0 text-sm tabular-nums text-foreground">
          {describeStorageSize(entry, m)}
        </span>
      </div>
      <p className="text-xs break-words text-muted-foreground">
        <bdi>{details}</bdi>
      </p>
      {entry.path === undefined ? null : (
        <p className="font-mono text-xs break-all text-muted-foreground">{entry.path}</p>
      )}
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <p className="flex min-w-0 flex-1 basis-64 flex-wrap gap-x-3 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
          {storageMarks(entry, props.now, m).map(({ text, isWarning }) => (
            <span key={text} className={cn(isWarning && "text-warning-foreground")}>
              {text}
            </span>
          ))}
        </p>
        {onAsk === null ? null : (
          <div className="flex gap-2">
            {canRemoveBuilds(entry) ? (
              <Button
                size="xs"
                variant="outline"
                disabled={isBusy}
                aria-label={gt`Remove the builds in ${{ name: title }}`}
                onClick={() => onAsk(entry, "builds")}
              >
                <T>Remove builds…</T>
              </Button>
            ) : null}
            {entry.canRemove ? (
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={isBusy}
                aria-label={gt`Remove ${{ name: title }}`}
                onClick={() => onAsk(entry, "all")}
              >
                <T>Remove…</T>
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

/** What agents left on the disks of a computer, and where new things go. */
export function StoragePart({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const view = useAtomValue(storageEnvironment.view(environmentId));
  const canChange = useAtomValue(storageEnvironment.remove.permissionAtom(environmentId));
  const ask = useAtomCommand(storageEnvironment.ask);
  const remove = useAtomCommand(storageEnvironment.remove);
  const [filter, setFilter] = useState<StorageFilter>("all");
  const [settingsChoice, setSettingsChoice] = useState<boolean | null>(null);
  const [shownCount, setShownCount] = useState(STORAGE_SHOWN);
  const [askingId, setAskingId] = useState<string | null>(null);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [now] = useState(() => Date.now() / 1000);
  if (view.state === "loading") {
    return (
      <div className="space-y-4">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }
  if (view.state !== "ok") {
    return (
      <p className="py-12 text-center text-sm text-muted-foreground">
        {m(STORAGE_COPY[view.state])}
      </p>
    );
  }

  const { overview } = view;
  // A server that started again gives new IDs, and a question about an old one means nothing.
  const isStillListed = view.entries.some(({ id }) => id === asked?.entry.id);
  const entries = filterStorage(view.entries, filter);
  const progress = describeStorageProgress(view.entries, filter, m);
  const shown = entries.slice(0, shownCount);
  const showsSettings = settingsChoice ?? overview.temporary.problem !== null;
  const report = (result: Parameters<typeof storageFailureText>[0]) => {
    const description = storageFailureText(result, m);
    if (description !== null)
      toastManager.add({ type: "error", title: m(STORAGE_COPY.notRemoved), description });
  };
  const handleAsk = async (entry: StorageEntry, part: StorageRemovePart) => {
    setAskingId(entry.id);
    const result = await ask({ environmentId, input: { id: entry.id, part } });
    setAskingId(null);
    if (result._tag !== "Success") return report(result);
    const answer = result.value;
    setAsked({
      entry,
      part,
      proof: answer.proof,
      question: askAboutStorage(entry, part, answer, m),
    });
    setIsOpen(true);
  };
  const handleRemove = async ({ entry, part, proof }: Asked) => {
    setIsOpen(false);
    report(await remove({ environmentId, input: { id: entry.id, part, proof } }));
  };
  return (
    <>
      <DisksSection overview={overview} />
      {describeStorageAsides(overview, m).map((line) => (
        <p key={line} className="text-xs break-words text-warning-foreground">
          {line}
        </p>
      ))}
      {canChange ? (
        <div className="space-y-2">
          <Button
            size="xs"
            variant="ghost-muted"
            aria-expanded={showsSettings}
            onClick={() => setSettingsChoice(!showsSettings)}
          >
            {showsSettings ? <ChevronDownIcon /> : <ChevronRightIcon />}
            {m(STORAGE_COPY.settings)}
          </Button>
          {showsSettings ? (
            <SettingsPart environmentId={environmentId} overview={overview} />
          ) : null}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{m(STORAGE_COPY.viewer)}</p>
      )}
      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <ToggleGroup
            aria-label={gt`What to show`}
            value={[filter]}
            onValueChange={([value]) => {
              const next = STORAGE_FILTERS.find((one) => one.value === value);
              if (next !== undefined) setFilter(next.value);
            }}
          >
            {STORAGE_FILTERS.map(({ value, label }) => (
              <Toggle key={value} value={value}>
                {m(label)}
              </Toggle>
            ))}
          </ToggleGroup>
          <span className="text-xs tabular-nums text-muted-foreground">
            {overview.isSearching ? (
              m(STORAGE_COPY.searching)
            ) : (
              <>
                {progress === null ? null : `${progress} · `}
                <T>
                  Together <Var>{formatBuildBytes(storageTotal(entries))}</Var>
                </T>
              </>
            )}
          </span>
        </div>
        <div className="divide-y border-t">
          {shown.length === 0 && !overview.isSearching && progress === null ? (
            <p className="py-3 text-xs text-muted-foreground">{m(STORAGE_COPY.nothing)}</p>
          ) : null}
          {shown.map((entry) => (
            <EntryRow
              key={entry.id}
              environmentId={environmentId}
              entry={entry}
              now={now}
              isAsking={askingId !== null}
              onAsk={canChange ? (one, part) => void handleAsk(one, part) : null}
            />
          ))}
        </div>
        {entries.length > shown.length ? (
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => setShownCount(shownCount + STORAGE_SHOWN)}
          >
            <T>Show more</T>
          </Button>
        ) : null}
      </section>
      <AlertDialog open={isOpen && isStillListed} onOpenChange={setIsOpen}>
        <AlertDialogPopup>
          {asked === null ? null : (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>{asked.question.title}</AlertDialogTitle>
                <AlertDialogDescription render={<div className="space-y-2 break-words" />}>
                  {asked.question.lines.map((line) => (
                    <p key={line}>{line}</p>
                  ))}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" />}>
                  {asked.question.confirm === null ? <T>Close</T> : <T>Cancel</T>}
                </AlertDialogClose>
                {asked.question.confirm === null ? null : (
                  <Button variant="destructive" onClick={() => void handleRemove(asked)}>
                    {asked.question.confirm}
                  </Button>
                )}
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
