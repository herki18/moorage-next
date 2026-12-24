import {
  skillBundleProblemText,
  skillMdHead,
  withSkillHead,
} from "@t3tools/client-runtime/moorage-skills";
import {
  MOORAGE_SKILL_NAME_MAX_LENGTH,
  type MoorageSkillFile,
} from "@t3tools/contracts/moorageSkills";
import { checkSkillBundle, isSkillScript } from "@t3tools/shared/moorageSkillBundle";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { FileArchiveIcon, FolderUpIcon, UploadIcon } from "lucide-react";
import { memo, useRef, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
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
import { Switch } from "~/components/ui/switch";
import { useStableCallback } from "~/hooks/useStableCallback";
import { formatBytes } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";
import { send, skillsEnvironment } from "../products/store";
import { skillProblem } from "./data";
import {
  entriesOfDrop,
  entriesOfPicker,
  entriesOfZip,
  readSkillImport,
  type ImportEntry,
  type LeftOutFile,
  type LeftOutReason,
} from "./importFiles";
import type { AddSkillDialogProps } from "./NewSkillDialog";
import { skillContentBytes, skillFileInput } from "./skillContent";
import {
  Problem,
  scopeOfPage,
  SkillDescriptionField,
  SkillNameField,
  skillNameProblem,
  SkillPlaceFields,
  type SkillPlace,
} from "./SkillFields";
import { SkillNotices } from "./SkillNotices";

const LEFT_OUT: Record<LeftOutReason, string> = {
  outside: msg("outside the skill's folder"),
  name: msg("its name starts with a dot, or some computers do not allow it"),
  second: msg("a skill has only one SKILL.md, at its top"),
  "too-large": msg("larger than 1 MB"),
  unreadable: msg("could not be read"),
  twice: msg("the same name twice, apart from capitals"),
};

/** The files a skill can't hold. Those it names come first, for it may not work without them. */
export function LeftOutFiles({
  files,
}: {
  readonly files: ReadonlyArray<{ readonly path: string; readonly why: string; named: boolean }>;
}) {
  if (files.length === 0) return null;
  const sorted = files.toSorted((left, right) => Number(right.named) - Number(left.named));
  const missed = files.filter(({ named }) => named).length;
  return (
    <Alert variant={missed > 0 ? "warning" : "default"} size="compact">
      <AlertTitle>
        <T>These do not come along</T>
      </AlertTitle>
      <AlertDescription>
        <p>
          {missed > 0 ? (
            <T>The skill mentions some of them, so parts of it may not work.</T>
          ) : (
            <T>The skill does not mention them, but may still need them.</T>
          )}
        </p>
        <ul className="max-h-32 overflow-y-auto">
          {sorted.map(({ path, why, named }) => (
            <li key={`${path}\n${why}`} className={cn("wrap-anywhere", named && "font-medium")}>
              <span className="font-mono">{path}</span>: {why}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

const nameFrom = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .slice(0, MOORAGE_SKILL_NAME_MAX_LENGTH)
    .replaceAll(/^-+|-+$/g, "");

interface Read {
  readonly files: ReadonlyArray<MoorageSkillFile>;
  readonly leftOut: ReadonlyArray<LeftOutFile>;
}

/** The files as they will be kept: SKILL.md says the name and description that stand in the dialog. */
function filesWithHead(
  files: ReadonlyArray<MoorageSkillFile>,
  head: { readonly name: string; readonly description: string },
): ReadonlyArray<MoorageSkillFile> {
  return files.map((file) => {
    if (file.path !== "SKILL.md") return file;
    const now = skillMdHead(file.text);
    return now?.name === head.name && now.description === head.description
      ? file
      : { ...file, text: withSkillHead(file.text, head) };
  });
}

/** Typing a name or a description draws the dialog again, and a skill can have hundreds of these. */
const FileListRow = memo(function FileListRow({
  file,
  onExecutable,
}: {
  readonly file: MoorageSkillFile;
  readonly onExecutable: (path: string, executable: boolean) => void;
}) {
  return (
    <li className="flex min-h-8 items-center gap-3 px-3 py-1 text-xs">
      <span className="min-w-0 flex-1 font-mono wrap-anywhere">{file.path}</span>
      {isSkillScript(file) ? (
        <label className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
          <T context="a file agents can run">Executable</T>
          <Switch
            size="sm"
            checked={file.executable}
            onCheckedChange={(checked) => onExecutable(file.path, checked)}
          />
        </label>
      ) : null}
      <span className="shrink-0 text-muted-foreground tabular-nums">
        {formatBytes(skillContentBytes(file))}
      </span>
    </li>
  );
});

function FileList({
  files,
  onExecutable,
}: {
  readonly files: ReadonlyArray<MoorageSkillFile>;
  readonly onExecutable: (path: string, executable: boolean) => void;
}) {
  const gt = useGT();
  return (
    <ul
      aria-label={gt`Files of the skill`}
      className="max-h-44 divide-y overflow-y-auto rounded-lg border"
    >
      {files.map((file) => (
        <FileListRow key={file.path} file={file} onExecutable={onExecutable} />
      ))}
    </ul>
  );
}

const NOTHING = { name: "", description: "", place: null as SkillPlace | null };

/** What was chosen and typed stays when the dialog closes by itself; only Cancel clears it. */
export function ImportSkillDialog({
  open,
  page,
  names,
  onClose,
  onOpenSkill,
}: AddSkillDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const folderInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  /** The files being read. Cancel forgets them, so they do not show up afterwards. */
  const taken = useRef<Promise<unknown> | null>(null);
  const [read, setRead] = useState<Read | null>(null);
  const [typed, setTyped] = useState(NOTHING);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<"reading" | "saving" | null>(null);
  const [dragging, setDragging] = useState(false);

  const { name } = typed;
  const description = typed.description.trim();
  const place = typed.place ?? { scope: scopeOfPage(page), mode: "listed" };
  const nameProblem = skillNameProblem(name, names, m);
  const files = read === null ? [] : filesWithHead(read.files, { name, description });
  const complete = name !== "" && description !== "";
  const check = read === null ? null : checkSkillBundle(name, files);
  const reason = check?.problem?.reason;
  // Nothing typed here helps against these.
  const tooLarge = reason === "too-many-files" || reason === "bundle-too-large";
  const blocked =
    check?.problem && (complete || tooLarge) ? skillBundleProblemText(check.problem, m) : null;

  const take = async (reading: Promise<ReadonlyArray<ImportEntry> | null>) => {
    taken.current = reading;
    setBusy("reading");
    setProblem(null);
    const entries = await reading;
    const found = entries === null ? null : await readSkillImport(entries);
    if (taken.current !== reading) return;
    setBusy(null);
    if (found === null)
      return setProblem(
        gt`This zip can't be opened. It is damaged, has a password or is larger than 20 MB.`,
      );
    if (found.problem !== null)
      return setProblem(
        found.problem === "no-skill"
          ? gt`There is no SKILL.md in there, so it is not a skill.`
          : gt`There are several skills in there. Choose the folder of one of them.`,
      );
    const head = skillMdHead(found.files.find(({ path }) => path === "SKILL.md")?.text ?? "");
    setRead(found);
    setTyped({
      ...typed,
      name: nameFrom(head?.name || found.folder),
      description: head?.description ?? "",
    });
  };
  const setExecutable = useStableCallback(
    (path: string, executable: boolean) =>
      read &&
      setRead({
        ...read,
        files: read.files.map((file) => (file.path === path ? { ...file, executable } : file)),
      }),
  );
  const clear = () => {
    taken.current = null;
    setBusy(null);
    setRead(null);
    setTyped(NOTHING);
    setProblem(null);
    onClose();
  };
  const add = async () => {
    setBusy("saving");
    setProblem(null);
    const sent = await send(skillsEnvironment.create, {
      name,
      scope: place.scope,
      initialMode: place.mode,
      files: files.map(skillFileInput),
    });
    setBusy(null);
    if ("problem" in sent) return setProblem(skillProblem(sent, m));
    clear();
    onOpenSkill(sent.value.name);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next || busy === "saving" ? undefined : onClose())}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Import a skill</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Choose the folder of a skill, or a zip of it. It has a SKILL.md at its top, and at
              most 250 files and 5 MB.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <div
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={(event) => {
                const to = event.relatedTarget;
                if (!(to instanceof Node && event.currentTarget.contains(to))) setDragging(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(false);
                if (busy === null) void take(entriesOfDrop(event.dataTransfer));
              }}
              className={cn(
                "flex flex-col items-center gap-3 rounded-lg border-2 border-dashed px-4 text-center",
                read === null ? "py-8" : "py-3",
                dragging && "border-ring bg-accent/40",
              )}
            >
              <p className="flex items-center gap-2 text-sm">
                <UploadIcon aria-hidden className="size-4 text-muted-foreground" />
                {busy === "reading" ? (
                  <T>Reading the files…</T>
                ) : read === null ? (
                  <T>Drop a folder or a zip here</T>
                ) : (
                  <T>Drop another one here to use it instead</T>
                )}
              </p>
              <div className="flex flex-wrap justify-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => folderInput.current?.click()}
                >
                  <FolderUpIcon />
                  <T>Choose a folder</T>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => zipInput.current?.click()}
                >
                  <FileArchiveIcon />
                  <T>Choose a zip</T>
                </Button>
              </div>
              <input
                ref={folderInput}
                type="file"
                aria-label={gt`Folder of a skill`}
                multiple
                hidden
                {...{ webkitdirectory: "" }}
                onChange={(event) => {
                  const chosen = [...(event.target.files ?? [])];
                  event.target.value = "";
                  if (chosen.length > 0) void take(Promise.resolve(entriesOfPicker(chosen)));
                }}
              />
              <input
                ref={zipInput}
                type="file"
                aria-label={gt`Zip of a skill`}
                accept=".zip,.skill,application/zip"
                hidden
                onChange={(event) => {
                  const [zip] = event.target.files ?? [];
                  event.target.value = "";
                  if (zip) void take(entriesOfZip(zip));
                }}
              />
            </div>

            {read === null ? null : (
              <>
                <SkillNameField
                  name={name}
                  problem={nameProblem}
                  onChange={(next) => setTyped({ ...typed, name: next.trim() })}
                />
                <SkillDescriptionField
                  description={typed.description}
                  onChange={(next) => setTyped({ ...typed, description: next })}
                />
                <SkillPlaceFields
                  place={place}
                  onChange={(next) => setTyped({ ...typed, place: next })}
                />
                <div className="flex flex-col gap-1.5">
                  <p className="text-xs text-muted-foreground">
                    {gt`${plural(
                      { count: files.length },
                      {
                        one: part`${{ count: files.length }} file`,
                        other: part`${{ count: files.length }} files`,
                      },
                    )}, ${{ size: formatBytes(check?.totalBytes ?? 0) }}`}
                  </p>
                  <FileList files={files} onExecutable={setExecutable} />
                </div>
                <LeftOutFiles
                  files={read.leftOut.map(({ reason, ...file }) => ({
                    ...file,
                    why: m(LEFT_OUT[reason]),
                  }))}
                />
                <SkillNotices notices={check?.notices ?? []} />
              </>
            )}
            <Problem text={problem ?? blocked} />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={busy === "saving"} onClick={clear}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            disabled={
              busy !== null || !complete || nameProblem !== null || blocked !== null || !read
            }
            onClick={() => void add()}
          >
            {busy === "saving" ? gt`Importing…` : gt`Import skill`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
