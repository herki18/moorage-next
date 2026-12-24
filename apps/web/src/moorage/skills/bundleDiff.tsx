import { parseDiffFromFile } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import { diffSkillFiles } from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { useGT } from "gt-react";
import {
  ColumnsIcon,
  FileCode2Icon,
  FileMinusIcon,
  FilePlusIcon,
  RowsIcon,
  TerminalIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { DiffWorkerPoolProvider } from "~/components/DiffWorkerPoolProvider";
import { Badge } from "~/components/ui/badge";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { useDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";

type Layout = "unified" | "split";

/** What differs between two versions of a skill, file by file. */
export function SkillBundleDiffView({
  oldFiles,
  newFiles,
  emptyLabel,
  paths,
  renderActions,
}: {
  readonly oldFiles: ReadonlyArray<MoorageSkillFile>;
  readonly newFiles: ReadonlyArray<MoorageSkillFile>;
  readonly emptyLabel?: string;
  /** Only these files; all when left out. */
  readonly paths?: ReadonlyArray<string>;
  /** What can be done with one file, beside its name. */
  readonly renderActions?: (path: string) => ReactNode;
}) {
  const gt = useGT();
  const appearance = useRenderedAppearance();
  const theme = useDiffThemeName(appearance);
  const wide = useMediaQuery("lg");
  const [chosen, setChosen] = useState<Layout | null>(null);
  const layout: Layout = wide ? (chosen ?? "split") : "unified";
  const entries = diffSkillFiles(oldFiles, newFiles)
    .filter(({ path }) => paths === undefined || paths.includes(path))
    .map((entry) => ({
      ...entry,
      fileDiff:
        entry.before === entry.after
          ? null
          : parseDiffFromFile(
              { name: entry.path, contents: entry.before ?? "" },
              { name: entry.path, contents: entry.after ?? "" },
            ),
    }));
  const kinds = {
    added: { label: gt`Added`, variant: "success", Icon: FilePlusIcon },
    removed: { label: gt`Removed`, variant: "error", Icon: FileMinusIcon },
    changed: { label: gt`Changed`, variant: "outline", Icon: FileCode2Icon },
  } as const;

  if (entries.length === 0) {
    return (
      <p className="rounded-lg border border-dashed px-4 py-6 text-center text-xs text-muted-foreground">
        {emptyLabel ?? gt`There is no difference.`}
      </p>
    );
  }

  return (
    <DiffWorkerPoolProvider>
      <div className="flex flex-col gap-3">
        {wide ? (
          <div className="flex justify-end">
            <ToggleGroup
              aria-label={gt`How changes are shown`}
              value={[layout]}
              onValueChange={([next]) => {
                if (next === "split" || next === "unified") setChosen(next);
              }}
            >
              <ToggleGroupItem value="split">
                <ColumnsIcon />
                {gt`Side by side`}
              </ToggleGroupItem>
              <ToggleGroupItem value="unified">
                <RowsIcon />
                {gt`One column`}
              </ToggleGroupItem>
            </ToggleGroup>
          </div>
        ) : null}
        {entries.map(({ path, kind, executable, fileDiff }) => {
          const { label, variant, Icon } = kinds[kind];
          return (
            <section
              key={path}
              aria-label={path}
              className="overflow-hidden rounded-lg border bg-background"
            >
              <div className="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs">
                <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 font-mono break-all text-foreground">{path}</span>
                {executable !== null ? (
                  <Badge size="sm" variant="warning">
                    <TerminalIcon />
                    {executable === "added" ? gt`Now executable` : gt`No longer executable`}
                  </Badge>
                ) : null}
                <Badge size="sm" variant={variant}>
                  {label}
                </Badge>
                {renderActions?.(path)}
              </div>
              {fileDiff === null ? (
                <p className="px-3 py-2 text-xs text-muted-foreground">
                  {kind === "changed" ? gt`The text is the same.` : gt`The file is empty.`}
                </p>
              ) : (
                <div className="max-h-[32rem] overflow-auto">
                  <FileDiff
                    fileDiff={fileDiff}
                    options={{
                      diffStyle: layout,
                      disableFileHeader: true,
                      theme,
                      themeType: appearance,
                      overflow: "wrap",
                      preferredHighlighter: PREFERRED_HIGHLIGHTER,
                    }}
                  />
                </div>
              )}
            </section>
          );
        })}
      </div>
    </DiffWorkerPoolProvider>
  );
}
