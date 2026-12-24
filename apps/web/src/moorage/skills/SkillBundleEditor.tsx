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
import {
  skillBundleProblemText,
  skillMdHead,
  skillNoticeText,
} from "@t3tools/client-runtime/moorage-skills";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import {
  isLikelyExecutableScript,
  isSkillScript,
  type SkillBundleCheck,
} from "@t3tools/shared/moorageSkillBundle";
import { part, plural, useGT, useMessages } from "gt-react";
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
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { useDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn } from "~/lib/utils";
import { SkillBundleDiffView } from "./bundleDiff";
import type { SkillDraft, SkillDraftState, SkillPathOutcome } from "./skillDraft";
import { useOfferUndo } from "./SkillWorkspaceNotices";
import { DescriptionSeen } from "./SkillFields";

const SKILL_MD = "SKILL.md";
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

/** The skill's own file that a link in the file at `from` leads to. */
function linkedPath(link: HTMLAnchorElement, from: string): string | null {
  const url = URL.parse(link.getAttribute("href") ?? "", `skill://files/${from}`);
  if (url?.protocol !== "skill:") return null;
  try {
    return decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null;
  }
}

type FileFolder = "references" | "scripts";

function FilePathDialog({
  title,
  initial,
  submitLabel,
  onSubmit,
  onClose,
}: {
  readonly title: string;
  readonly initial: string;
  readonly submitLabel: string;
  readonly onSubmit: (path: string) => SkillPathOutcome;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const inputId = useId();
  const [path, setPath] = useState(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const empty = path.trim() === "" || path.trim().endsWith("/");

  const submit = () => {
    if (empty) return;
    const result = onSubmit(path.trim());
    if ("problem" in result) setProblem(m(result.problem));
    else onClose();
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <Label htmlFor={inputId}>{gt`Folder and name`}</Label>
            <Input
              id={inputId}
              font="mono"
              autoFocus
              value={path}
              aria-invalid={problem !== null}
              onChange={(event) => {
                setPath(event.target.value);
                setProblem(null);
              }}
            />
            {problem !== null ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {problem}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            {gt`Cancel`}
          </Button>
          <Button size="sm" type="submit" form={formId} disabled={empty}>
            {submitLabel}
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
  const gt = useGT();
  const isScript = isSkillScript(file);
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
            role="img"
            aria-label={gt`Changed in the draft`}
            className="size-1.5 shrink-0 rounded-full bg-warning-foreground"
          />
        ) : null}
      </button>
      {canEdit && !isSkillMd ? (
        <div className="shrink-0 pr-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-micro"
                  variant="ghost"
                  aria-label={gt`More for ${{ file: file.path }}`}
                >
                  <MoreHorizontalIcon />
                </Button>
              }
            />
            <MenuPopup align="end">
              {onRename ? (
                <MenuItem onClick={onRename}>
                  <PencilIcon />
                  <MenuItemLabel>{gt({
                    context: "verb, gives a file another name",
                  })`Rename`}</MenuItemLabel>
                </MenuItem>
              ) : null}
              {isScript && onToggleExecutable ? (
                <MenuItem onClick={onToggleExecutable}>
                  <TerminalIcon />
                  <MenuItemLabel>
                    {file.executable ? gt`Make not executable` : gt`Make executable`}
                  </MenuItemLabel>
                </MenuItem>
              ) : null}
              {onDelete ? (
                <MenuItem variant="destructive" onClick={onDelete}>
                  <Trash2Icon />
                  <MenuItemLabel>{gt({ context: "verb, removes a file" })`Delete`}</MenuItemLabel>
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        </div>
      ) : null}
    </div>
  );
}

/** The draft against its version, or against the newer one; first the files a person has to choose. */
function DraftComparison({
  draft,
  state,
  onClose,
}: {
  readonly draft: SkillDraft;
  readonly state: SkillDraftState;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const offerUndo = useOfferUndo();
  const version = state.other ?? state.base;
  const choosing = state.other === null && state.clashes.length > 0;
  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="flex flex-col gap-3 p-4">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <p>
            {choosing
              ? gt`Both changed the same lines in these files. Keep yours, take version ${{ version: version.rev }}, or edit the file first and then keep it.`
              : gt`What your draft changes compared with version ${{ version: version.rev }}.`}
          </p>
          <Button size="xs" variant="outline" onClick={onClose}>
            {gt`Back to the editor`}
          </Button>
        </div>
        <SkillBundleDiffView
          oldFiles={version.files}
          newFiles={state.files}
          {...(choosing
            ? {
                paths: state.clashes,
                renderActions: (path: string) => (
                  <>
                    <Button size="xs" variant="outline" onClick={() => draft.choose(path, "mine")}>
                      {gt`Keep mine`}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        offerUndo({
                          title: gt`Took ${{ file: path }} from version ${{ version: version.rev }}`,
                          undo: draft.choose(path, "theirs"),
                        })
                      }
                    >
                      {gt`Take version ${{ version: version.rev }}`}
                    </Button>
                  </>
                ),
              }
            : {})}
        />
      </div>
    </ScrollArea>
  );
}

export function SkillBundleEditor({
  environmentId,
  skillName,
  files,
  check,
  canEdit,
  draft,
  state,
  comparing,
  onComparing,
  onPublish,
}: {
  readonly environmentId: EnvironmentId;
  readonly skillName: string;
  /** The draft's, or for someone who can't edit the version's in use. */
  readonly files: ReadonlyArray<MoorageSkillFile>;
  readonly check: SkillBundleCheck;
  readonly canEdit: boolean;
  readonly draft: SkillDraft;
  readonly state: SkillDraftState;
  readonly comparing: boolean;
  readonly onComparing: (comparing: boolean) => void;
  readonly onPublish: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const offerUndo = useOfferUndo();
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
  const [addingTo, setAddingTo] = useState<FileFolder | null>(null);
  const [renamingPath, setRenamingPath] = useState<string | null>(null);

  const activeFile =
    files.find((file) => file.path === selectedPath) ??
    files.find((file) => file.path === "SKILL.md") ??
    files[0];
  const activePath = activeFile?.path ?? "SKILL.md";

  const skillMdFile = files.find((file) => file.path === "SKILL.md");
  const referenceFiles = files.filter((file) => file.path.startsWith("references/"));
  const scriptFiles = files.filter((file) => file.path.startsWith("scripts/"));
  const otherFiles = files.filter(
    (file) => file !== skillMdFile && !referenceFiles.includes(file) && !scriptFiles.includes(file),
  );

  const markdownView: MarkdownViewMode = markdownViewPref ?? (canEdit ? "source" : "rendered");
  const isMarkdown = /\.(?:md|markdown)$/i.test(activePath);
  const showingRendered = isMarkdown && markdownView === "rendered";
  const showingComparison = comparing && canEdit && (state.dirty || state.other !== null);

  const setMarkdownView = (next: MarkdownViewMode) => {
    setMarkdownViewPref(next);
    writeMarkdownViewPreference(next);
  };

  const isDirtyPath = (path: string) =>
    canEdit && state.changes.some((change) => change.path === path);

  const select = (path: string) => {
    onComparing(false);
    setSelectedPath(path);
  };

  const addFile = (path: string) => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const text = path.startsWith("scripts/")
      ? "#!/usr/bin/env bash\nset -euo pipefail\n\n"
      : `# ${name.replace(/\.[^.]+$/, "")}\n\n`;
    const result = draft.addFile(path, text, isLikelyExecutableScript(path, text));
    if ("path" in result) select(result.path);
    return result;
  };

  const renameFile = (from: string, to: string) => {
    const result = draft.renameFile(from, to);
    if ("path" in result && activePath === from) setSelectedPath(result.path);
    return result;
  };

  const deleteFile = (path: string) => {
    offerUndo({ title: gt`Deleted ${{ file: path }}`, undo: draft.deleteFile(path) });
    if (activePath === path) setSelectedPath("SKILL.md");
  };

  const syntheticThreadRef = {
    environmentId,
    threadId: ThreadId.make(`moorage-skill:${skillName}`),
  };

  const { problem, notices } = check;
  const noticeCount = notices.length + (problem === null ? 0 : 1);
  const noticeVariant =
    problem !== null
      ? "error"
      : notices.some((notice) => notice.severity === "warning")
        ? "warning"
        : "info";

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          // React also passes on keys from the windows for adding and renaming a file.
          if (event.currentTarget.contains(event.target as Node)) onPublish();
        }
      }}
    >
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!narrow ? (
          <aside
            aria-label={gt`Files of the skill`}
            className="flex w-56 shrink-0 flex-col border-r bg-muted/15"
          >
            <ScrollArea className="min-h-0 flex-1">
              <div className="flex flex-col gap-3 p-2">
                {skillMdFile ? (
                  <FileRailRow
                    file={skillMdFile}
                    label={skillMdFile.path}
                    active={activePath === "SKILL.md"}
                    dirty={isDirtyPath("SKILL.md")}
                    canEdit={canEdit}
                    onSelect={() => select("SKILL.md")}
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
                        onClick={() => setAddingTo("references")}
                      >
                        <PlusIcon />
                        {gt`Reference`}
                      </Button>
                    ) : null}
                  </div>
                  {referenceFiles.length === 0 ? (
                    <p className="px-2 py-1 text-xs text-muted-foreground/70">{gt`No references`}</p>
                  ) : (
                    referenceFiles.map((file) => (
                      <FileRailRow
                        key={file.path}
                        file={file}
                        label={file.path.slice("references/".length)}
                        active={activePath === file.path}
                        dirty={isDirtyPath(file.path)}
                        canEdit={canEdit}
                        onSelect={() => select(file.path)}
                        onRename={() => setRenamingPath(file.path)}
                        onDelete={() => deleteFile(file.path)}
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
                        onClick={() => setAddingTo("scripts")}
                      >
                        <PlusIcon />
                        {gt`Script`}
                      </Button>
                    ) : null}
                  </div>
                  {scriptFiles.length === 0 ? (
                    <p className="px-2 py-1 text-xs text-muted-foreground/70">{gt`No scripts`}</p>
                  ) : (
                    scriptFiles.map((file) => (
                      <FileRailRow
                        key={file.path}
                        file={file}
                        label={file.path.slice("scripts/".length)}
                        active={activePath === file.path}
                        dirty={isDirtyPath(file.path)}
                        canEdit={canEdit}
                        onSelect={() => select(file.path)}
                        onRename={() => setRenamingPath(file.path)}
                        onToggleExecutable={() => draft.setExecutable(file.path, !file.executable)}
                        onDelete={() => deleteFile(file.path)}
                      />
                    ))
                  )}
                </div>

                {otherFiles.length > 0 ? (
                  <div className="flex flex-col gap-0.5">
                    <span className="px-2 py-1 text-2xs font-medium text-muted-foreground">
                      {gt`Other files`}
                    </span>
                    {otherFiles.map((file) => (
                      <FileRailRow
                        key={file.path}
                        file={file}
                        label={file.path}
                        active={activePath === file.path}
                        dirty={isDirtyPath(file.path)}
                        canEdit={canEdit}
                        onSelect={() => select(file.path)}
                        onRename={() => setRenamingPath(file.path)}
                        onToggleExecutable={() => draft.setExecutable(file.path, !file.executable)}
                        onDelete={() => deleteFile(file.path)}
                      />
                    ))}
                  </div>
                ) : null}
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
                      if (next !== null) select(next);
                    }}
                  >
                    <SelectTrigger size="xs" aria-label={gt`Shown file`}>
                      <SelectValue>
                        <span className="font-mono text-xs">{activePath}</span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      <SelectItem value={SKILL_MD}>
                        <span className="font-mono text-xs">{SKILL_MD}</span>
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
                      {otherFiles.length > 0 ? (
                        <SelectGroup>
                          <SelectGroupLabel>{gt`Other files`}</SelectGroupLabel>
                          {otherFiles.map((file) => (
                            <SelectItem key={file.path} value={file.path}>
                              <span className="font-mono text-xs">{file.path}</span>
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
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt`Add, rename or delete files`}
                        >
                          <PlusIcon />
                        </Button>
                      }
                    />
                    <MenuPopup align="start">
                      <MenuItem onClick={() => setAddingTo("references")}>
                        <FileCode2Icon />
                        <MenuItemLabel>{gt`Add reference`}</MenuItemLabel>
                      </MenuItem>
                      <MenuItem onClick={() => setAddingTo("scripts")}>
                        <TerminalIcon />
                        <MenuItemLabel>{gt`Add script`}</MenuItemLabel>
                      </MenuItem>
                      {activePath !== "SKILL.md" ? (
                        <>
                          <MenuItem onClick={() => setRenamingPath(activePath)}>
                            <PencilIcon />
                            <MenuItemLabel>{gt`Rename ${{ file: activePath }}`}</MenuItemLabel>
                          </MenuItem>
                          <MenuItem variant="destructive" onClick={() => deleteFile(activePath)}>
                            <Trash2Icon />
                            <MenuItemLabel>{gt`Delete ${{ file: activePath }}`}</MenuItemLabel>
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
                  <span className="text-2xs text-warning-foreground">
                    {gt({ context: "a file that differs from the published one" })`Changed`}
                  </span>
                ) : null}
              </div>
            )}

            {activeFile && isSkillScript(activeFile) && !showingComparison ? (
              <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                <span>{gt({ context: "a file that can be run" })`Executable`}</span>
                <Switch
                  size="sm"
                  disabled={!canEdit}
                  checked={activeFile.executable}
                  onCheckedChange={(checked) => draft.setExecutable(activePath, checked)}
                />
              </label>
            ) : null}

            {canEdit && state.dirty ? (
              <Button
                size="xs"
                variant={showingComparison ? "secondary" : "ghost-muted"}
                aria-pressed={showingComparison}
                onClick={() => onComparing(!showingComparison)}
              >
                <GitCompareArrowsIcon />
                {gt`Compare`}
              </Button>
            ) : null}

            {noticeCount > 0 ? (
              <Popover>
                <PopoverTrigger
                  render={
                    <button type="button" className="inline-flex shrink-0 cursor-pointer">
                      <Badge size="sm" variant={noticeVariant}>
                        <AlertTriangleIcon />
                        {gt`${plural({ count: noticeCount }, { one: part`${{ count: noticeCount }} notice`, other: part`${{ count: noticeCount }} notices` })}`}
                      </Badge>
                    </button>
                  }
                />
                <PopoverPopup align="end" width="md" padding="compact">
                  <div className="flex flex-col gap-2 text-xs">
                    {problem !== null ? (
                      <div className="flex flex-col gap-0.5 rounded-md border border-destructive/30 bg-destructive/8 px-2.5 py-1.5">
                        <span className="font-medium text-destructive-foreground">
                          {gt`This can't be published yet`}
                        </span>
                        <span className="text-foreground">
                          {skillBundleProblemText(problem, m)}
                        </span>
                      </div>
                    ) : null}
                    {notices.map((notice) => (
                      <div
                        key={`${notice.code}:${notice.path}`}
                        className="flex flex-col gap-0.5 rounded-md border bg-muted/30 px-2.5 py-1.5"
                      >
                        <span className="font-mono text-2xs break-all text-muted-foreground">
                          {notice.path}
                        </span>
                        <span className="text-foreground">{skillNoticeText(notice, m)}</span>
                      </div>
                    ))}
                  </div>
                </PopoverPopup>
              </Popover>
            ) : null}

            {!showingComparison && !showingRendered ? (
              <Button
                size="icon-xs"
                variant={wordWrap ? "secondary" : "ghost-muted"}
                aria-label={wordWrap ? gt`Do not wrap long lines` : gt`Wrap long lines`}
                aria-pressed={wordWrap}
                onClick={() => setWordWrapOverride(!wordWrap)}
              >
                <WrapTextIcon />
              </Button>
            ) : null}

            {isMarkdown && !showingComparison ? (
              <ToggleGroup
                aria-label={gt`How the file is shown`}
                value={[markdownView]}
                onValueChange={([next]) => {
                  if (next === "source" || next === "rendered") setMarkdownView(next);
                }}
              >
                <ToggleGroupItem value="source" aria-label={gt`Source`}>
                  <Code2Icon />
                  <span className="max-sm:sr-only">{gt`Source`}</span>
                </ToggleGroupItem>
                <ToggleGroupItem value="rendered" aria-label={gt`Rendered`}>
                  <EyeIcon />
                  <span className="max-sm:sr-only">{gt`Rendered`}</span>
                </ToggleGroupItem>
              </ToggleGroup>
            ) : null}
          </div>

          {activePath === "SKILL.md" && activeFile !== undefined && !showingComparison ? (
            <DescriptionSeen
              className="border-b px-4 py-2"
              description={skillMdHead(activeFile.text)?.description ?? ""}
            />
          ) : null}

          {showingComparison ? (
            <DraftComparison draft={draft} state={state} onClose={() => onComparing(false)} />
          ) : activeFile === undefined ? null : showingRendered ? (
            <div
              className="contents"
              onClickCapture={(event) => {
                const link = (event.target as Element).closest("a");
                const path = link === null ? null : linkedPath(link, activePath);
                if (path === null || path === activePath) return;
                if (!files.some((file) => file.path === path)) return;
                event.preventDefault();
                event.stopPropagation();
                select(path);
              }}
            >
              <ChunkedMarkdown
                {...splitMarkdown(activeFile.text, undefined, { math, mathHtmlBlocks: true })}
                cwd=""
                relativePath={activePath}
                threadRef={syntheticThreadRef}
                workspaceMutationId={null}
                onTaskListChange={
                  canEdit
                    ? ({ markerOffset, checked }) => {
                        const next = setMarkdownTaskChecked(activeFile.text, markerOffset, checked);
                        if (next !== activeFile.text) draft.updateFile(activePath, next);
                      }
                    : undefined
                }
              />
            </div>
          ) : !canEdit ? (
            <ReadOnlySourcePreview
              key={`${skillName}:${activePath}:${state.replaced}`}
              name={activePath}
              text={activeFile.text}
              cacheKey={projectFileCacheKey(`skill:${skillName}`, activePath, activeFile.text)}
              wordWrap={wordWrap}
            />
          ) : (
            <DiffWorkerPoolProvider>
              <EditableSkillFile
                key={`${skillName}:${activePath}:${state.replaced}:${resolvedTheme}`}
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

      {addingTo !== null ? (
        <FilePathDialog
          title={addingTo === "scripts" ? gt`Add script` : gt`Add reference`}
          initial={`${addingTo}/`}
          submitLabel={gt({ context: "verb, adds a file" })`Add`}
          onSubmit={addFile}
          onClose={() => setAddingTo(null)}
        />
      ) : null}
      {renamingPath !== null ? (
        <FilePathDialog
          title={gt`Rename file`}
          initial={renamingPath}
          submitLabel={gt({ context: "verb, gives a file another name" })`Rename`}
          onSubmit={(path) => renameFile(renamingPath, path)}
          onClose={() => setRenamingPath(null)}
        />
      ) : null}
    </div>
  );
}
