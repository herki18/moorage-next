import { parseDiffFromFile } from "@pierre/diffs";
import { FileDiff, Virtualizer } from "@pierre/diffs/react";
import { diffSkillFiles, type SkillFileDiff } from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillBinary, MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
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
import { Button } from "~/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { useDiffThemeName } from "~/lib/diffRendering";
import { formatBytes } from "~/lib/formatBytes";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { skillContentBytes } from "./skillContent";
import { SkillPicture } from "./SkillFileContent";

type Layout = "unified" | "split";

/** Past these a file starts closed: drawing hundreds of files or a very long one takes seconds. */
const OPEN_FILES = 25;
const OPEN_LENGTH = 200_000;

function TextDiff({ entry, layout }: { readonly entry: SkillFileDiff; readonly layout: Layout }) {
  const appearance = useRenderedAppearance();
  const theme = useDiffThemeName(appearance);
  const fileDiff = parseDiffFromFile(
    { name: entry.path, contents: entry.before ?? "" },
    { name: entry.path, contents: entry.after ?? "" },
  );
  const diff = (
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
  );
  return isLong(entry) ? (
    <Virtualizer className="h-[32rem] overflow-auto">{diff}</Virtualizer>
  ) : (
    <div className="max-h-[32rem] overflow-auto">{diff}</div>
  );
}

const isLong = ({ before, after }: SkillFileDiff) =>
  (before?.length ?? 0) + (after?.length ?? 0) > OPEN_LENGTH;

/** One side of a file that is not text on both. */
function BinarySide({
  label,
  path,
  text,
  binary,
  pictures,
}: {
  readonly label: string;
  readonly path: string;
  readonly text: string;
  readonly binary: MoorageSkillBinary | null;
  readonly pictures: boolean;
}) {
  const gt = useGT();
  const size = formatBytes(skillContentBytes(binary === null ? { text } : { text, binary }));
  return (
    <figure className="flex min-w-0 flex-1 flex-col gap-2">
      <figcaption className="text-xs text-muted-foreground">
        {label}: <span className="tabular-nums">{size}</span>
        {binary === null ? <> ({gt`text`})</> : null}
      </figcaption>
      {binary === null || !pictures ? null : (
        <SkillPicture file={{ path, binary }} className="max-h-80 self-start" />
      )}
    </figure>
  );
}

function BinaryDiff({
  entry: { path, before, after },
  binary,
  pictures,
}: {
  readonly entry: SkillFileDiff;
  readonly pictures: boolean;
  readonly binary: NonNullable<SkillFileDiff["binary"]>;
}) {
  const gt = useGT();
  const same = binary.before !== null && binary.before.digest === binary.after?.digest;
  return (
    <div className="flex flex-col gap-4 p-3 md:flex-row">
      {before === null || same ? null : (
        <BinarySide
          label={gt`Before`}
          path={path}
          text={before}
          binary={binary.before}
          pictures={pictures}
        />
      )}
      {after === null ? null : (
        <BinarySide
          label={same ? gt`The content is the same` : gt`After`}
          path={path}
          text={after}
          binary={binary.after}
          pictures={pictures}
        />
      )}
    </div>
  );
}

function DiffSection({
  entry,
  layout,
  startsOpen,
  pictures,
  actions,
}: {
  readonly entry: SkillFileDiff;
  readonly layout: Layout;
  readonly startsOpen: boolean;
  readonly pictures: boolean;
  readonly actions: ReactNode;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(startsOpen);
  const { path, kind, executable, binary } = entry;
  const kinds = {
    added: { label: gt`Added`, variant: "success", Icon: FilePlusIcon },
    removed: { label: gt`Removed`, variant: "error", Icon: FileMinusIcon },
    changed: { label: gt`Changed`, variant: "outline", Icon: FileCode2Icon },
  } as const;
  const { label, variant, Icon } = kinds[kind];
  return (
    <section aria-label={path} className="overflow-hidden rounded-lg border bg-background">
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
        {actions}
      </div>
      {!open ? (
        <div className="px-3 py-2">
          <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
            {gt`Show the content`}
          </Button>
        </div>
      ) : binary !== undefined ? (
        <BinaryDiff entry={entry} binary={binary} pictures={pictures} />
      ) : (entry.before ?? "") === (entry.after ?? "") ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          {kind === "changed" ? gt`The text is the same.` : gt`The file is empty.`}
        </p>
      ) : (
        <TextDiff entry={entry} layout={layout} />
      )}
    </section>
  );
}

/** What differs between two versions of a skill, file by file. */
export function SkillBundleDiffView({
  oldFiles,
  newFiles,
  emptyLabel,
  paths,
  pictures = true,
  renderActions,
}: {
  readonly oldFiles: ReadonlyArray<MoorageSkillFile>;
  readonly newFiles: ReadonlyArray<MoorageSkillFile>;
  readonly emptyLabel?: string;
  /** Only these files; all when left out. */
  readonly paths?: ReadonlyArray<string>;
  /** False while the server does not have the files yet, and so can't show them. */
  readonly pictures?: boolean;
  /** What can be done with one file, beside its name. */
  readonly renderActions?: (path: string) => ReactNode;
}) {
  const gt = useGT();
  const wide = useMediaQuery("lg");
  const [chosen, setChosen] = useState<Layout | null>(null);
  const layout: Layout = wide ? (chosen ?? "split") : "unified";
  const entries = diffSkillFiles(oldFiles, newFiles).filter(
    ({ path }) => paths === undefined || paths.includes(path),
  );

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
        {entries.map((entry, index) => (
          <DiffSection
            key={entry.path}
            entry={entry}
            layout={layout}
            startsOpen={index < OPEN_FILES && !isLong(entry)}
            pictures={pictures}
            actions={renderActions?.(entry.path)}
          />
        ))}
      </div>
    </DiffWorkerPoolProvider>
  );
}
