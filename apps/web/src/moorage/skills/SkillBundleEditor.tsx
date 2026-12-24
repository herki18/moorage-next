/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import {
  uniformLineEndings,
  type File as FileInstance,
  type FileContents,
  type PostRenderPhase,
} from "@pierre/diffs";
import {
  Editor,
  type EditorChangeEvent,
  type EditorFactory,
  type EditorOptions,
} from "@pierre/diffs/edit";
import { EditProvider, File, Virtualizer } from "@pierre/diffs/react";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MoorageSkillFile, MoorageSkillNotice } from "@t3tools/contracts/moorageSkills";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import {
  AlertTriangleIcon,
  Code2Icon,
  EyeIcon,
  FileCode2Icon,
  FileTextIcon,
  GitCompareArrowsIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  TerminalIcon,
  Trash2Icon,
  WrapTextIcon,
} from "lucide-react";
import { useId, useState } from "react";

import { DiffWorkerPoolProvider } from "~/components/DiffWorkerPoolProvider";
import { ChunkedMarkdown } from "~/components/files/ChunkedMarkdown";
import { projectFileCacheKey } from "~/components/files/fileContentRevision";
import ReadOnlySourcePreview from "~/components/files/ReadOnlySourcePreview";
import { useEditableAfterHighlight } from "~/components/files/useEditableAfterHighlight";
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
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { useDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn } from "~/lib/utils";
import { SkillBundleDiffView } from "./bundleDiff";
import { isLikelyExecutableScript } from "./bundleHelpers";
import { formatSkillActor } from "./data";
import type { SkillDraft, SkillDraftState } from "./skillDraft";

const MARKDOWN_VIEW_STORAGE_KEY = "moorage:skill-markdown-view";

type MarkdownViewMode = "source" | "rendered";

function readMarkdownViewPreference(): MarkdownViewMode | null {
  try {
    const raw = globalThis.localStorage?.getItem(MARKDOWN_VIEW_STORAGE_KEY);
    return raw === "source" || raw === "rendered" ? raw : null;
  } catch {
    return null;
  }
}

function writeMarkdownViewPreference(mode: MarkdownViewMode): void {
  try {
    globalThis.localStorage?.setItem(MARKDOWN_VIEW_STORAGE_KEY, mode);
  } catch {
    // Ignore storage write errors.
  }
}

const createSkillEditor: EditorFactory<undefined, undefined> = (
  editorType,
  options,
  editStateKey,
) => new Editor(editorType, options, editStateKey);

type SkillFilePostRender = (
  fileContainer: HTMLElement,
  instance: FileInstance<undefined, undefined>,
  phase: PostRenderPhase,
) => void;

function editableSkillFileContents(
  skillName: string,
  filePath: string,
  contents: string,
): FileContents {
  return {
    name: filePath,
    contents,
    cacheKey: `skill-editor:${projectFileCacheKey(`skill:${skillName}`, filePath, contents)}`,
  };
}

function EditableSkillFile({
  skillName,
  filePath,
  contents,
  resolvedTheme,
  wordWrap,
  onChange,
}: {
  readonly skillName: string;
  readonly filePath: string;
  readonly contents: string;
  readonly resolvedTheme: "light" | "dark";
  readonly wordWrap: boolean;
  readonly onChange: (nextContents: string) => void;
}) {
  const diffThemeName = useDiffThemeName(resolvedTheme);
  // Retain FileContents identity across echoed editor changes; only external reloads replace it.
  const [externalFile, setExternalFile] = useState(() =>
    editableSkillFileContents(skillName, filePath, contents),
  );
  const [editedContents, setEditedContents] = useState<string | null>(null);
  if (contents !== (editedContents ?? externalFile.contents)) {
    setExternalFile(editableSkillFileContents(skillName, filePath, contents));
    setEditedContents(null);
  }

  const { ready: editable, onPostRender: onEditablePostRender } =
    useEditableAfterHighlight(externalFile);
  const editorOptions: EditorOptions<"file", undefined, undefined> = {};
  const editorBaseline = uniformLineEndings(externalFile.contents);

  const handleEditChange = ({ file, editor }: EditorChangeEvent<"file", undefined, undefined>) => {
    const atBaseline = file.contents === editorBaseline;
    if (editedContents === null && atBaseline) {
      editor.getEditState()?.document?.clearHistory();
      return;
    }
    const nextContents = atBaseline ? externalFile.contents : file.contents;
    if (nextContents === (editedContents ?? externalFile.contents)) return;
    setEditedContents(nextContents);
    onChange(nextContents);
  };

  const handlePostRender: SkillFilePostRender = (_fileContainer, instance, phase) => {
    onEditablePostRender(instance.file, phase);
  };

  return (
    <EditProvider createEditor={createSkillEditor}>
      <div className="flex min-h-0 flex-1">
        <Virtualizer
          className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
          config={{
            overscrollSize: 600,
            intersectionObserverMargin: 1200,
          }}
        >
          <File<undefined>
            file={externalFile}
            edit={editable}
            editorOptions={editorOptions}
            onEditChange={handleEditChange}
            options={{
              disableFileHeader: true,
              overflow: wordWrap ? "wrap" : "scroll",
              theme: diffThemeName,
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              themeType: resolvedTheme,
              onPostRender: handlePostRender,
            }}
            className="min-h-full"
          />
        </Virtualizer>
      </div>
    </EditProvider>
  );
}

interface AddFileDialogState {
  readonly kind: "references" | "scripts";
}

function AddBundleFileDialog({
  target,
  onClose,
  onAdd,
}: {
  readonly target: AddFileDialogState | null;
  readonly onClose: () => void;
  readonly onAdd: (
    path: string,
    text: string,
    executable: boolean,
  ) =>
    | { readonly ok: true; readonly path: string }
    | { readonly ok: false; readonly reason: string };
}) {
  const inputId = useId();
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  if (target === null) return null;
  const prefix = `${target.kind}/`;
  const isScript = target.kind === "scripts";

  const close = () => {
    setName("");
    setProblem(null);
    onClose();
  };

  const submit = () => {
    const trimmed = name.trim().replace(/^\/+/, "");
    if (trimmed === "") return;
    const fullPath = trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
    const starter = isScript
      ? "#!/usr/bin/env bash\nset -euo pipefail\n\n"
      : `# ${trimmed.replace(/\.[^.]+$/, "")}\n\n`;
    const executable = isScript ? isLikelyExecutableScript(fullPath, starter) : false;
    const result = onAdd(fullPath, starter, executable);
    if (!result.ok) {
      setProblem(result.reason);
      return;
    }
    close();
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : close())}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{isScript ? "Add script" : "Add reference"}</DialogTitle>
          <DialogDescription>
            {isScript
              ? "Scripts live under scripts/ and can be marked executable (+x)."
              : "Reference docs live under references/ and are loaded on demand."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-2">
            <Label htmlFor={inputId}>Path under {prefix}</Label>
            <Input
              id={inputId}
              font="mono"
              autoFocus
              value={name}
              placeholder={isScript ? "verify.sh" : "checklist.md"}
              onChange={(event) => {
                setName(event.target.value);
                setProblem(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  submit();
                }
              }}
            />
            {problem ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {problem}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={close}>
            Cancel
          </Button>
          <Button size="sm" disabled={name.trim() === ""} onClick={submit}>
            Add file
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function RenameBundleFileDialog({
  path,
  onClose,
  onRename,
}: {
  readonly path: string | null;
  readonly onClose: () => void;
  readonly onRename: (
    oldPath: string,
    newPath: string,
  ) =>
    | { readonly ok: true; readonly path: string }
    | { readonly ok: false; readonly reason: string };
}) {
  const inputId = useId();
  const [nextPath, setNextPath] = useState(path ?? "");
  const [prevPath, setPrevPath] = useState(path);
  const [problem, setProblem] = useState<string | null>(null);
  if (path !== prevPath) {
    setPrevPath(path);
    setNextPath(path ?? "");
    setProblem(null);
  }

  if (path === null) return null;

  const close = () => {
    setProblem(null);
    onClose();
  };

  const submit = () => {
    const trimmed = nextPath.trim();
    if (trimmed === "") return;
    const result = onRename(path, trimmed);
    if (!result.ok) {
      setProblem(result.reason);
      return;
    }
    close();
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : close())}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>Rename file</DialogTitle>
          <DialogDescription>Keep files under references/ or scripts/.</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-2">
            <Label htmlFor={inputId}>New path</Label>
            <Input
              id={inputId}
              font="mono"
              autoFocus
              value={nextPath}
              onChange={(event) => {
                setNextPath(event.target.value);
                setProblem(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  submit();
                }
              }}
            />
            {problem ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {problem}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={close}>
            Cancel
          </Button>
          <Button size="sm" disabled={nextPath.trim() === ""} onClick={submit}>
            Rename
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function FileRailRow({
  file,
  label,
  active,
  dirty,
  canEdit,
  onSelect,
  onRename,
  onToggleExecutable,
  onDelete,
}: {
  readonly file: MoorageSkillFile;
  readonly label: string;
  readonly active: boolean;
  readonly dirty: boolean;
  readonly canEdit: boolean;
  readonly onSelect: () => void;
  readonly onRename?: () => void;
  readonly onToggleExecutable?: () => void;
  readonly onDelete?: () => void;
}) {
  const isScript = file.path.startsWith("scripts/");
  const isSkillMd = file.path === "SKILL.md";
  return (
    <div
      className={cn(
        "group relative flex items-center rounded-md",
        active ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-accent/50",
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-current={active ? "true" : undefined}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {isSkillMd ? (
          <FileTextIcon aria-hidden className="size-3.5 shrink-0 opacity-80" />
        ) : isScript ? (
          <TerminalIcon aria-hidden className="size-3.5 shrink-0 opacity-80" />
        ) : (
          <FileCode2Icon aria-hidden className="size-3.5 shrink-0 opacity-80" />
        )}
        <span className={cn("min-w-0 flex-1 truncate font-mono", active && "text-foreground")}>
          {label}
        </span>
        {file.executable ? (
          <span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-3xs text-muted-foreground">
            +x
          </span>
        ) : null}
        {dirty ? (
          <span
            aria-label="Unsaved changes"
            className="size-1.5 shrink-0 rounded-full bg-warning-foreground"
          />
        ) : null}
      </button>
      {canEdit && !isSkillMd ? (
        <div className="shrink-0 pr-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-micro" variant="ghost" aria-label={`Actions for ${file.path}`}>
                  <MoreHorizontalIcon />
                </Button>
              }
            />
            <MenuPopup align="end">
              {onRename ? (
                <MenuItem onClick={onRename}>
                  <PencilIcon />
                  <MenuItemLabel>Rename</MenuItemLabel>
                </MenuItem>
              ) : null}
              {isScript && onToggleExecutable ? (
                <MenuItem onClick={onToggleExecutable}>
                  <TerminalIcon />
                  <MenuItemLabel>
                    {file.executable ? "Remove +x executable" : "Mark +x executable"}
                  </MenuItemLabel>
                </MenuItem>
              ) : null}
              {onDelete ? (
                <MenuItem variant="destructive" onClick={onDelete}>
                  <Trash2Icon />
                  <MenuItemLabel>Delete</MenuItemLabel>
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        </div>
      ) : null}
    </div>
  );
}

export function SkillBundleEditor({
  environmentId,
  skillName,
  notices,
  canEdit,
  draft,
  draftState,
  onPublish,
}: {
  readonly environmentId: EnvironmentId;
  readonly skillName: string;
  readonly notices: ReadonlyArray<MoorageSkillNotice>;
  readonly canEdit: boolean;
  readonly draft: SkillDraft;
  readonly draftState: SkillDraftState;
  readonly onPublish: () => void;
}) {
  const narrow = useMediaQuery("max-md");
  const { resolvedTheme } = useTheme();
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? defaultWordWrap;

  const [selectedPath, setSelectedPath] = useState("SKILL.md");
  const [markdownViewPref, setMarkdownViewPref] = useState<MarkdownViewMode | null>(
    readMarkdownViewPreference,
  );
  const [addingFile, setAddingFile] = useState<AddFileDialogState | null>(null);
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [comparingConflict, setComparingConflict] = useState(false);

  const activeFile =
    draftState.files.find((file) => file.path === selectedPath) ??
    draftState.files.find((file) => file.path === "SKILL.md") ??
    draftState.files[0];
  const activePath = activeFile?.path ?? "SKILL.md";

  const skillMdFile = draftState.files.find((file) => file.path === "SKILL.md");
  const referenceFiles = draftState.files.filter((file) => file.path.startsWith("references/"));
  const scriptFiles = draftState.files.filter((file) => file.path.startsWith("scripts/"));

  const markdownView: MarkdownViewMode = markdownViewPref ?? (canEdit ? "source" : "rendered");
  const showingRendered = activePath === "SKILL.md" && markdownView === "rendered";
  const showingConflictDiff = comparingConflict && draftState.other !== null;

  const setMarkdownView = (next: MarkdownViewMode) => {
    setMarkdownViewPref(next);
    writeMarkdownViewPreference(next);
  };

  const isDirtyPath = (path: string) =>
    draftState.changedPaths.has(path) || draftState.addedPaths.has(path);

  const handleAddFile = (path: string, text: string, executable: boolean) => {
    const result = draft.addFile(path, text, executable);
    if (result.ok) setSelectedPath(result.path);
    return result;
  };

  const handleRenameFile = (oldPath: string, newPath: string) => {
    const result = draft.renameFile(oldPath, newPath);
    if (result.ok && activePath === oldPath) setSelectedPath(result.path);
    return result;
  };

  const handleDeleteFile = (path: string) => {
    const result = draft.deleteFile(path);
    if (result.ok && activePath === path) setSelectedPath("SKILL.md");
  };

  const handleRebase = () => {
    const { conflictedPaths } = draft.rebase();
    setComparingConflict(false);
    if (conflictedPaths.length > 0) {
      toastManager.add({
        type: "info",
        title: "Rebased with local edits kept",
        description: `Review ${conflictedPaths.join(", ")} before publishing.`,
      });
    } else {
      toastManager.add({
        type: "success",
        title: "Rebased cleanly onto latest revision",
      });
    }
  };

  const syntheticThreadRef = {
    environmentId,
    threadId: ThreadId.make(`moorage-skill:${skillName}`),
  };

  const noticeSummaryVariant = notices.some((notice) => notice.severity === "warning")
    ? "warning"
    : "info";

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          if (canEdit && draftState.dirty && draftState.status !== "changed") {
            onPublish();
          }
        }
      }}
    >
      {draftState.status === "changed" && draftState.other !== null ? (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warning/30 bg-warning-surface px-3 py-1.5 text-xs"
        >
          <span className="font-medium text-warning-foreground">
            v{draftState.other.headRev} published by {formatSkillActor(draftState.other.actor)}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              variant={showingConflictDiff ? "secondary" : "outline"}
              onClick={() => setComparingConflict((current) => !current)}
            >
              <GitCompareArrowsIcon />
              {showingConflictDiff ? "Editor" : "Compare"}
            </Button>
            <Button size="xs" variant="outline" onClick={handleRebase}>
              Rebase
            </Button>
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setComparingConflict(false);
                draft.takeOther();
              }}
            >
              Take latest
            </Button>
            <Button
              size="xs"
              variant="warning-outline"
              onClick={() => {
                setComparingConflict(false);
                draft.keepMine();
              }}
            >
              Keep mine
            </Button>
          </div>
        </div>
      ) : null}

      {draftState.problem !== null ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/8 px-3 py-1.5 text-xs text-destructive-foreground"
        >
          <span>{draftState.problem}</span>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!narrow ? (
          <aside
            aria-label="Skill bundle files"
            className="flex w-56 shrink-0 flex-col border-r bg-muted/15"
          >
            <ScrollArea className="min-h-0 flex-1">
              <div className="flex flex-col gap-3 p-2">
                {skillMdFile ? (
                  <FileRailRow
                    file={skillMdFile}
                    label="SKILL.md"
                    active={activePath === "SKILL.md"}
                    dirty={isDirtyPath("SKILL.md")}
                    canEdit={canEdit}
                    onSelect={() => {
                      setComparingConflict(false);
                      setSelectedPath("SKILL.md");
                    }}
                  />
                ) : null}

                <div className="flex flex-col gap-0.5">
                  <div className="flex items-center justify-between px-2 py-1">
                    <span className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                      references/
                    </span>
                    {canEdit ? (
                      <Button
                        size="micro"
                        variant="ghost-muted"
                        onClick={() => setAddingFile({ kind: "references" })}
                      >
                        <PlusIcon />
                        Reference
                      </Button>
                    ) : null}
                  </div>
                  {referenceFiles.length === 0 ? (
                    <p className="px-2 py-1 text-xs text-muted-foreground/70">No references</p>
                  ) : (
                    referenceFiles.map((file) => (
                      <FileRailRow
                        key={file.path}
                        file={file}
                        label={file.path.slice("references/".length)}
                        active={activePath === file.path}
                        dirty={isDirtyPath(file.path)}
                        canEdit={canEdit}
                        onSelect={() => {
                          setComparingConflict(false);
                          setSelectedPath(file.path);
                        }}
                        onRename={() => setRenamingPath(file.path)}
                        onDelete={() => handleDeleteFile(file.path)}
                      />
                    ))
                  )}
                </div>

                <div className="flex flex-col gap-0.5">
                  <div className="flex items-center justify-between px-2 py-1">
                    <span className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                      scripts/
                    </span>
                    {canEdit ? (
                      <Button
                        size="micro"
                        variant="ghost-muted"
                        onClick={() => setAddingFile({ kind: "scripts" })}
                      >
                        <PlusIcon />
                        Script
                      </Button>
                    ) : null}
                  </div>
                  {scriptFiles.length === 0 ? (
                    <p className="px-2 py-1 text-xs text-muted-foreground/70">No scripts</p>
                  ) : (
                    scriptFiles.map((file) => (
                      <FileRailRow
                        key={file.path}
                        file={file}
                        label={file.path.slice("scripts/".length)}
                        active={activePath === file.path}
                        dirty={isDirtyPath(file.path)}
                        canEdit={canEdit}
                        onSelect={() => {
                          setComparingConflict(false);
                          setSelectedPath(file.path);
                        }}
                        onRename={() => setRenamingPath(file.path)}
                        onToggleExecutable={() => draft.setExecutable(file.path, !file.executable)}
                        onDelete={() => handleDeleteFile(file.path)}
                      />
                    ))
                  )}
                </div>
              </div>
            </ScrollArea>
          </aside>
        ) : null}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
          <div className="flex h-9 shrink-0 items-center gap-2 border-b px-3">
            {narrow ? (
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <div className="min-w-0 max-w-56 flex-1">
                  <Select
                    value={activePath}
                    onValueChange={(next) => {
                      if (next !== null) {
                        setComparingConflict(false);
                        setSelectedPath(next);
                      }
                    }}
                  >
                    <SelectTrigger size="xs" aria-label="Active file">
                      <SelectValue>
                        <span className="font-mono text-xs">{activePath}</span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      <SelectItem value="SKILL.md">
                        <span className="font-mono text-xs">SKILL.md</span>
                      </SelectItem>
                      {referenceFiles.length > 0 ? (
                        <SelectGroup>
                          <SelectGroupLabel>references/</SelectGroupLabel>
                          {referenceFiles.map((file) => (
                            <SelectItem key={file.path} value={file.path}>
                              <span className="font-mono text-xs">{file.path}</span>
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      ) : null}
                      {scriptFiles.length > 0 ? (
                        <SelectGroup>
                          <SelectGroupLabel>scripts/</SelectGroupLabel>
                          {scriptFiles.map((file) => (
                            <SelectItem key={file.path} value={file.path}>
                              <span className="font-mono text-xs">
                                {file.path}
                                {file.executable ? " (+x)" : ""}
                              </span>
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      ) : null}
                    </SelectPopup>
                  </Select>
                </div>
                {canEdit ? (
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button size="icon-xs" variant="ghost" aria-label="Manage files">
                          <PlusIcon />
                        </Button>
                      }
                    />
                    <MenuPopup align="start">
                      <MenuItem onClick={() => setAddingFile({ kind: "references" })}>
                        <FileCode2Icon />
                        <MenuItemLabel>Add reference</MenuItemLabel>
                      </MenuItem>
                      <MenuItem onClick={() => setAddingFile({ kind: "scripts" })}>
                        <TerminalIcon />
                        <MenuItemLabel>Add script</MenuItemLabel>
                      </MenuItem>
                      {activePath !== "SKILL.md" ? (
                        <>
                          <MenuItem onClick={() => setRenamingPath(activePath)}>
                            <PencilIcon />
                            <MenuItemLabel>Rename {activePath}</MenuItemLabel>
                          </MenuItem>
                          <MenuItem
                            variant="destructive"
                            onClick={() => handleDeleteFile(activePath)}
                          >
                            <Trash2Icon />
                            <MenuItemLabel>Delete {activePath}</MenuItemLabel>
                          </MenuItem>
                        </>
                      ) : null}
                    </MenuPopup>
                  </Menu>
                ) : null}
              </div>
            ) : (
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="truncate font-mono text-xs text-muted-foreground">
                  {activePath}
                </span>
                {isDirtyPath(activePath) ? (
                  <span className="text-2xs text-warning-foreground">Modified</span>
                ) : null}
              </div>
            )}

            {activeFile && activePath.startsWith("scripts/") && !showingConflictDiff ? (
              <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                <span className="font-mono">+x</span>
                <Switch
                  size="sm"
                  disabled={!canEdit}
                  checked={activeFile.executable}
                  onCheckedChange={(checked) => draft.setExecutable(activePath, checked)}
                />
              </label>
            ) : null}

            {notices.length > 0 ? (
              <Popover>
                <PopoverTrigger
                  render={
                    <button type="button" className="inline-flex shrink-0 cursor-pointer">
                      <Badge size="sm" variant={noticeSummaryVariant}>
                        <AlertTriangleIcon />
                        {notices.length} {notices.length === 1 ? "notice" : "notices"}
                      </Badge>
                    </button>
                  }
                />
                <PopoverPopup align="end" width="md" padding="compact">
                  <div className="flex flex-col gap-2 text-xs">
                    <p className="font-medium text-foreground">Portability notices</p>
                    {notices.map((notice) => (
                      <div
                        key={`${notice.code}:${notice.path}`}
                        className="flex flex-col gap-0.5 rounded-md border bg-muted/30 px-2.5 py-1.5"
                      >
                        <span className="font-mono text-2xs text-muted-foreground">
                          {notice.path}
                        </span>
                        <span className="text-foreground">{notice.message}</span>
                      </div>
                    ))}
                  </div>
                </PopoverPopup>
              </Popover>
            ) : null}

            {!showingConflictDiff && !showingRendered ? (
              <Button
                size="icon-xs"
                variant={wordWrap ? "secondary" : "ghost-muted"}
                aria-label={wordWrap ? "Disable word wrap" : "Enable word wrap"}
                aria-pressed={wordWrap}
                onClick={() => setWordWrapOverride(!wordWrap)}
              >
                <WrapTextIcon />
              </Button>
            ) : null}

            {activePath === "SKILL.md" && !showingConflictDiff ? (
              <ToggleGroup
                aria-label="SKILL.md view"
                value={[markdownView]}
                onValueChange={([next]) => {
                  if (next === "source" || next === "rendered") setMarkdownView(next);
                }}
              >
                <ToggleGroupItem value="source" aria-label="Source">
                  <Code2Icon />
                  <span className="max-sm:sr-only">Source</span>
                </ToggleGroupItem>
                <ToggleGroupItem value="rendered" aria-label="Rendered">
                  <EyeIcon />
                  <span className="max-sm:sr-only">Rendered</span>
                </ToggleGroupItem>
              </ToggleGroup>
            ) : null}
          </div>

          {showingConflictDiff && draftState.other !== null ? (
            <ScrollArea className="min-h-0 flex-1">
              <div className="mx-auto flex max-w-5xl flex-col gap-3 p-4">
                <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>
                    Showing differences from latest published v{draftState.other.headRev} to your
                    local draft.
                  </span>
                  <Button size="xs" variant="outline" onClick={() => setComparingConflict(false)}>
                    Back to editor
                  </Button>
                </div>
                <SkillBundleDiffView
                  oldFiles={draftState.other.files}
                  newFiles={draftState.files}
                />
              </div>
            </ScrollArea>
          ) : activeFile === undefined ? null : showingRendered ? (
            <ChunkedMarkdown
              {...splitMarkdown(activeFile.text, undefined, { math, mathHtmlBlocks: true })}
              cwd=""
              relativePath="SKILL.md"
              threadRef={syntheticThreadRef}
              workspaceMutationId={null}
              onTaskListChange={
                canEdit
                  ? ({ markerOffset, checked }) => {
                      const next = setMarkdownTaskChecked(activeFile.text, markerOffset, checked);
                      if (next !== activeFile.text) draft.updateFile("SKILL.md", next);
                    }
                  : undefined
              }
            />
          ) : !canEdit ? (
            <ReadOnlySourcePreview
              key={`${skillName}:${activePath}:${draftState.replaced}`}
              name={activePath}
              text={activeFile.text}
              cacheKey={projectFileCacheKey(`skill:${skillName}`, activePath, activeFile.text)}
              wordWrap={wordWrap}
            />
          ) : (
            <DiffWorkerPoolProvider>
              <EditableSkillFile
                key={`${skillName}:${activePath}:${draftState.replaced}:${resolvedTheme}`}
                skillName={skillName}
                filePath={activePath}
                contents={activeFile.text}
                resolvedTheme={resolvedTheme}
                wordWrap={wordWrap}
                onChange={(nextText) => draft.updateFile(activePath, nextText)}
              />
            </DiffWorkerPoolProvider>
          )}
        </div>
      </div>

      <AddBundleFileDialog
        target={addingFile}
        onClose={() => setAddingFile(null)}
        onAdd={handleAddFile}
      />
      <RenameBundleFileDialog
        path={renamingPath}
        onClose={() => setRenamingPath(null)}
        onRename={handleRenameFile}
      />
    </div>
  );
}
