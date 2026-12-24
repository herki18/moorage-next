/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { type FileDiffMetadata, parseDiffFromFile } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { FileCode2Icon, FileMinusIcon, FilePlusIcon, TerminalIcon } from "lucide-react";

import { DiffWorkerPoolProvider } from "~/components/DiffWorkerPoolProvider";
import { Badge } from "~/components/ui/badge";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { useDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";

const compareAscii = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export interface SkillFileDiffEntry {
  readonly path: string;
  readonly status: "added" | "modified" | "deleted" | "chmod";
  readonly oldExecutable: boolean;
  readonly newExecutable: boolean;
  readonly executableChanged: boolean;
  readonly fileDiff: FileDiffMetadata | null;
}

function buildBundleFileDiffs(
  oldFiles: ReadonlyArray<MoorageSkillFile>,
  newFiles: ReadonlyArray<MoorageSkillFile>,
): ReadonlyArray<SkillFileDiffEntry> {
  const oldByPath = new Map(oldFiles.map((file) => [file.path, file]));
  const newByPath = new Map(newFiles.map((file) => [file.path, file]));
  const paths = [...new Set([...oldByPath.keys(), ...newByPath.keys()])].toSorted(compareAscii);
  const entries: Array<SkillFileDiffEntry> = [];

  for (const path of paths) {
    const oldFile = oldByPath.get(path);
    const newFile = newByPath.get(path);
    if (oldFile === undefined && newFile !== undefined) {
      entries.push({
        path,
        status: "added",
        oldExecutable: false,
        newExecutable: newFile.executable,
        executableChanged: newFile.executable,
        fileDiff: parseDiffFromFile(
          { name: path, contents: "" },
          { name: path, contents: newFile.text },
        ),
      });
      continue;
    }
    if (oldFile !== undefined && newFile === undefined) {
      entries.push({
        path,
        status: "deleted",
        oldExecutable: oldFile.executable,
        newExecutable: false,
        executableChanged: oldFile.executable,
        fileDiff: parseDiffFromFile(
          { name: path, contents: oldFile.text },
          { name: path, contents: "" },
        ),
      });
      continue;
    }
    if (oldFile === undefined || newFile === undefined) continue;
    const textChanged = oldFile.text !== newFile.text;
    const executableChanged = oldFile.executable !== newFile.executable;
    if (!textChanged && !executableChanged) continue;
    entries.push({
      path,
      status: textChanged ? "modified" : "chmod",
      oldExecutable: oldFile.executable,
      newExecutable: newFile.executable,
      executableChanged,
      fileDiff: textChanged
        ? parseDiffFromFile(
            { name: path, contents: oldFile.text },
            { name: path, contents: newFile.text },
          )
        : null,
    });
  }

  return entries;
}

export function SkillBundleDiffView({
  oldFiles,
  newFiles,
  emptyLabel = "No differences between these versions.",
}: {
  readonly oldFiles: ReadonlyArray<MoorageSkillFile>;
  readonly newFiles: ReadonlyArray<MoorageSkillFile>;
  readonly emptyLabel?: string;
}) {
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const entries = buildBundleFileDiffs(oldFiles, newFiles);

  if (entries.length === 0) {
    return (
      <div className="rounded-lg border border-dashed px-4 py-6 text-center text-xs text-muted-foreground">
        {emptyLabel}
      </div>
    );
  }

  return (
    <DiffWorkerPoolProvider>
      <div className="flex flex-col gap-3">
        {entries.map((entry) => (
          <div key={entry.path} className="overflow-hidden rounded-lg border bg-background">
            <div className="flex items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs">
              {entry.status === "added" ? (
                <FilePlusIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />
              ) : entry.status === "deleted" ? (
                <FileMinusIcon
                  aria-hidden
                  className="size-3.5 shrink-0 text-destructive-foreground"
                />
              ) : (
                <FileCode2Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                {entry.path}
              </span>
              {entry.executableChanged ? (
                <Badge size="sm" variant="warning">
                  <TerminalIcon />
                  {entry.newExecutable ? "+x added" : "+x removed"}
                </Badge>
              ) : null}
              <Badge
                size="sm"
                variant={
                  entry.status === "added"
                    ? "success"
                    : entry.status === "deleted"
                      ? "error"
                      : "outline"
                }
              >
                {entry.status === "added"
                  ? "Added"
                  : entry.status === "deleted"
                    ? "Deleted"
                    : entry.status === "chmod"
                      ? "Mode changed"
                      : "Modified"}
              </Badge>
            </div>
            {entry.fileDiff ? (
              <div className="max-h-[32rem] overflow-auto">
                <FileDiff
                  fileDiff={entry.fileDiff}
                  options={{
                    diffStyle: "unified",
                    disableFileHeader: true,
                    theme: diffThemeName,
                    themeType: resolvedTheme,
                    overflow: "wrap",
                    preferredHighlighter: PREFERRED_HIGHLIGHTER,
                  }}
                />
              </div>
            ) : (
              <p className="px-3 py-2 text-xs text-muted-foreground">
                File contents unchanged; executable flag updated.
              </p>
            )}
          </div>
        ))}
      </div>
    </DiffWorkerPoolProvider>
  );
}
