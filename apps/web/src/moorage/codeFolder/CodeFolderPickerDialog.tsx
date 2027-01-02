import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  codeFolderDestination,
  codeFolderOf,
  codeFolderPatchForPath,
  codeFolderRefusalText,
} from "@t3tools/client-runtime/moorage-code-folder";
import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
  getFilesystemBrowseTabCompletion,
} from "@t3tools/client-runtime/state/filesystem";
import {
  appendBrowsePathSegment,
  ensureBrowseDirectoryPath,
  resolveProjectPathForDispatch,
} from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { FilesystemRoot } from "@t3tools/contracts/filesystem";
import { resolvePastedPath } from "@t3tools/shared/path";
import { T, useGT, useMessages, Var } from "gt-react";
import { FolderIcon, HardDriveIcon, HomeIcon } from "lucide-react";
import { useId, useState } from "react";

import { getEnvironmentBrowsePlatform } from "~/components/CommandPalette.logic";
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
import type { EnvironmentPresentation } from "~/state/environments";
import { filesystemEnvironment, useFilesystemReadAccess } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";

const BROWSE_SUGGESTION_LIMIT = 50;

function rootMatchesPath(rootPath: string, currentPath: string): boolean {
  const normalizedRoot = rootPath.replace(/[\\/]+$/, "");
  const normalizedCurrent = currentPath.replace(/[\\/]+$/, "");
  if (normalizedRoot.length === 0) {
    return currentPath.startsWith("/");
  }
  const lowerRoot = normalizedRoot.toLowerCase();
  const lowerCurrent = normalizedCurrent.toLowerCase();
  return (
    lowerCurrent === lowerRoot ||
    lowerCurrent.startsWith(`${lowerRoot}/`) ||
    lowerCurrent.startsWith(`${lowerRoot}\\`)
  );
}

function deepestMatchingRoot(
  roots: ReadonlyArray<FilesystemRoot>,
  currentPath: string,
): string | null {
  let best: FilesystemRoot | null = null;
  for (const root of roots) {
    if (!rootMatchesPath(root.path, currentPath)) continue;
    if (best === null || root.path.length > best.path.length) {
      best = root;
    }
  }
  return best?.path ?? null;
}

export function CodeFolderPickerDialog({
  environment,
  open,
  onOpenChange,
}: {
  readonly environment: EnvironmentPresentation;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const inputId = useId();
  const settings = environment.serverConfig?.settings;
  const codeFolder = codeFolderOf(settings);
  const platform = getEnvironmentBrowsePlatform(environment.serverConfig?.environment.platform.os);
  const access = useFilesystemReadAccess(environment.environmentId);
  const canWrite = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const persistServer = useAtomCommand(serverEnvironment.updateSettings, {
    label: "code folder update",
    reportFailure: false,
  });

  const [query, setQuery] = useState(() =>
    codeFolder.isDefault
      ? codeFolder.folder
      : ensureBrowseDirectoryPath(settings?.addProjectBaseDirectory ?? ""),
  );
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const rootsQuery = useEnvironmentQuery(
    open && access.canReadFiles
      ? filesystemEnvironment.roots({
          environmentId: environment.environmentId,
          input: {},
        })
      : null,
  );
  const browsePath = getFilesystemBrowsePath(query, platform, open && access.canReadFiles);
  const browseQuery = useEnvironmentQuery(
    browsePath.isBrowsing && browsePath.directoryPath.length > 0
      ? filesystemEnvironment.browse({
          environmentId: environment.environmentId,
          input: { partialPath: browsePath.directoryPath },
        })
      : null,
  );

  const roots: ReadonlyArray<FilesystemRoot> =
    rootsQuery.data?.roots ?? (rootsQuery.error ? [{ kind: "home", path: "~/" }] : []);
  const activeRootPath = deepestMatchingRoot(roots, browseQuery.data?.parentPath ?? query);

  const { visibleEntries } = filterFilesystemBrowseEntries(
    browseQuery.data?.entries ?? [],
    browsePath.filterQuery,
  );
  const parentPath = browsePath.canBrowseUp ? browsePath.parentPath : null;
  const hiddenCount = Math.max(0, visibleEntries.length - BROWSE_SUGGESTION_LIMIT);

  const trimmedQuery = query.trim();
  const previewFolder =
    trimmedQuery.length === 0
      ? codeFolderOf({
          addProjectBaseDirectory: "",
          ghqCloneLayout: false,
          agentFolder: settings?.agentFolder,
        })
      : {
          folder: ensureBrowseDirectoryPath(trimmedQuery),
          hostFolders: codeFolder.hostFolders,
          isDefault: false,
        };
  const exampleDestination = codeFolderDestination(previewFolder, "github.com/owner/repo");

  const handleSave = async (rawValue: string) => {
    if (isSaving) return;
    if (!readEnvironmentScope(environment.environmentId, AuthSettingsWriteScope)) {
      setSaveError(
        gt`This connection lacks permission to change settings on ${{ environment: environment.label }}.`,
      );
      return;
    }
    const cleaned = rawValue.trim();
    const normalized =
      cleaned.length === 0 ? "" : resolveProjectPathForDispatch(cleaned, null, platform);
    const patch = codeFolderPatchForPath(codeFolder, normalized);

    setIsSaving(true);
    setSaveError(null);
    const result = await persistServer({
      environmentId: environment.environmentId,
      input: { patch },
    });
    setIsSaving(false);

    if (result._tag === "Success") {
      onOpenChange(false);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setSaveError(
        codeFolderRefusalText(failure, m) ??
          (failure instanceof Error ? thrownErrorMessage(failure, m) : null) ??
          gt`Could not save code folder.`,
      );
    }
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Tab" || !browsePath.isBrowsing) return;
    const completion = getFilesystemBrowseTabCompletion(visibleEntries, browsePath.filterQuery);
    if (completion === null) return;
    event.preventDefault();
    setSaveError(null);
    setQuery(
      completion.isComplete
        ? appendBrowsePathSegment(browsePath.directoryPath, completion.name)
        : `${browsePath.directoryPath}${completion.name}`,
    );
  };

  const rowClassName =
    "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm outline-none hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!isSaving) onOpenChange(nextOpen);
      }}
    >
      <DialogPopup>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSave(query);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>
                Code folder on <Var>{environment.label}</Var>
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Choose a disk or folder where Project repositories are cloned and new projects go on
                this computer, or type a path.
              </T>
            </DialogDescription>
            <div className="flex flex-col gap-2 pt-1">
              <Label htmlFor={inputId}>
                <T>Folder path</T>
              </Label>
              <Input
                id={inputId}
                font="mono"
                autoComplete="off"
                spellCheck={false}
                placeholder={codeFolder.folder}
                value={query}
                disabled={isSaving}
                onChange={(event) => {
                  setSaveError(null);
                  setQuery(resolvePastedPath(query, event.currentTarget.value));
                }}
                onKeyDown={handleInputKeyDown}
              />
              {exampleDestination ? (
                <p className="truncate text-xs text-muted-foreground">
                  {gt`Clones land in ${{ path: exampleDestination }}`}
                </p>
              ) : null}
              {saveError ? (
                <p role="alert" className="text-xs text-destructive">
                  {saveError}
                </p>
              ) : null}
            </div>
            {roots.length > 0 ? (
              <div
                role="group"
                aria-label={gt`Disks and locations on ${{ environment: environment.label }}`}
                className="flex flex-wrap gap-1.5 pt-2"
              >
                {roots.map((root) => {
                  const isActive = activeRootPath === root.path;
                  const targetPath = ensureBrowseDirectoryPath(root.path);
                  const rootLabel =
                    root.kind === "home"
                      ? gt`Home`
                      : root.label
                        ? gt`${{ label: root.label }} (${{ path: root.path }})`
                        : root.path;
                  return (
                    <Button
                      key={`${root.kind}:${root.path}`}
                      type="button"
                      size="xs"
                      variant={isActive ? "secondary" : "outline"}
                      disabled={isSaving}
                      onClick={() => {
                        setSaveError(null);
                        setQuery(targetPath);
                      }}
                    >
                      {root.kind === "home" ? (
                        <HomeIcon aria-hidden className="size-3" />
                      ) : (
                        <HardDriveIcon aria-hidden className="size-3" />
                      )}
                      {rootLabel}
                    </Button>
                  );
                })}
              </div>
            ) : null}
          </DialogHeader>
          <DialogPanel>
            <div className="-mx-2 flex min-h-44 flex-col">
              {parentPath !== null ? (
                <button
                  type="button"
                  className={rowClassName}
                  onClick={() => {
                    setSaveError(null);
                    setQuery(parentPath);
                  }}
                >
                  <FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  ..
                </button>
              ) : null}
              {visibleEntries.slice(0, BROWSE_SUGGESTION_LIMIT).map((entry) => (
                <button
                  key={entry.fullPath}
                  type="button"
                  className={rowClassName}
                  onClick={() => {
                    setSaveError(null);
                    setQuery(appendBrowsePathSegment(browsePath.directoryPath, entry.name));
                  }}
                >
                  <FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate" dir={textDirection(entry.name)}>
                    {entry.name}
                  </span>
                </button>
              ))}
              {browseQuery.error ? (
                <p role="status" className="px-2 py-1.5 text-sm text-muted-foreground">
                  {browseQuery.error}
                </p>
              ) : browseQuery.isPending && browseQuery.data === null ? (
                <p role="status" className="px-2 py-1.5 text-sm text-muted-foreground">
                  <T>Loading folders…</T>
                </p>
              ) : hiddenCount > 0 ? (
                <p className="px-2 py-1.5 text-xs text-muted-foreground">
                  <T>
                    <Var>{hiddenCount}</Var> more. Keep typing to narrow the list.
                  </T>
                </p>
              ) : !access.canReadFiles ? (
                <p className="px-2 py-1.5 text-sm text-muted-foreground">
                  <T>This connection cannot browse folders. Type or paste an absolute path.</T>
                </p>
              ) : browsePath.isBrowsing &&
                visibleEntries.length === 0 &&
                browseQuery.data !== null ? (
                <p className="px-2 py-1.5 text-sm text-muted-foreground">
                  <T>No subfolders here.</T>
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            {!codeFolder.isDefault ? (
              <Button
                type="button"
                variant="ghost"
                disabled={isSaving || !canWrite}
                onClick={() => void handleSave("")}
              >
                <T>Use default</T>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              disabled={isSaving}
              onClick={() => onOpenChange(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={isSaving || !canWrite}>
              {isSaving ? gt`Saving…` : gt`Save`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
