import { skillBundleProblemText } from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { checkSkillBundle, isSkillScript } from "@t3tools/shared/moorageSkillBundle";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { FileArchiveIcon, FolderUpIcon, UploadIcon } from "lucide-react";
import { memo, useRef, useState } from "react";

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
import { toastManager } from "~/components/ui/toast";
import { useStableCallback } from "~/hooks/useStableCallback";
import { formatBytes } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";
import { send, skillsEnvironment } from "../products/store";
import { skillProblem } from "./data";
import { ReplaceOwnField } from "./FoundSkills";
import {
  entriesOfDrop,
  entriesOfPicker,
  entriesOfZip,
  readSkillImport,
  type ImportEntry,
  type ImportedSkill,
  type LeftOutFile,
} from "./importFiles";
import { filesWithHead, headOf, ImportSeveral, skillToImport } from "./ImportSeveral";
import { LEFT_OUT, LeftOutFiles } from "./LeftOutFiles";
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
  hidesOwn,
  onClose,
  onOpenSkill,
}: AddSkillDialogProps & {
  /** Whether the server can hide agents' own skills. */
  readonly hidesOwn: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const folderInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  /** The files being read. Cancel forgets them, so they do not show up afterwards. */
  const taken = useRef<Promise<unknown> | null>(null);
  const [read, setRead] = useState<ImportedSkill | null>(null);
  /** Set instead of `read` when what was chosen holds more than one skill. */
  const [several, setSeveral] = useState<ReadonlyArray<ImportedSkill> | null>(null);
  const [outside, setOutside] = useState<ReadonlyArray<LeftOutFile>>([]);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [refused, setRefused] = useState<ReadonlyMap<string, string>>(new Map());
  const [replacesOwn, setReplacesOwn] = useState(true);
  const [typed, setTyped] = useState(NOTHING);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<"reading" | "saving" | null>(null);
  const [dragging, setDragging] = useState(false);

  const { name } = typed;
  const description = typed.description.trim();
  const place = typed.place ?? { scope: scopeOfPage(page), mode: "listed" };
  const nameProblem = skillNameProblem(name, names, m);
  const files = read === null ? [] : filesWithHead(read.files, { name, description });
  const nothing = read === null && several === null;
  const complete = name !== "" && description !== "";
  const check = read === null ? null : checkSkillBundle(name, files);
  const reason = check?.problem?.reason;
  // Nothing typed here helps against these.
  const tooLarge = reason === "too-many-files" || reason === "bundle-too-large";
  const blocked =
    check?.problem && (complete || tooLarge) ? skillBundleProblemText(check.problem, m) : null;

  const toImport = several?.map((skill) => skillToImport(skill, names, m)) ?? [];
  const picked = toImport.filter(
    ({ from, problem: why }) => why === null && chosen.has(from.folder),
  );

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
    const [only, more] = found.skills;
    if (only === undefined)
      return setProblem(gt`There is no SKILL.md in there, so it is not a skill.`);
    setOutside(found.outside);
    setChosen(new Set());
    setRefused(new Map());
    setSeveral(more === undefined ? null : found.skills);
    setRead(more === undefined ? only : null);
    if (more === undefined) setTyped({ ...typed, ...headOf(only) });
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
    setSeveral(null);
    setChosen(new Set());
    setRefused(new Map());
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
  /** One by one, for together they can be larger than one message may be. */
  const addSeveral = async () => {
    setBusy("saving");
    const problems = new Map<string, string>();
    for (const skill of picked) {
      const sent = await send(skillsEnvironment.create, {
        name: skill.name,
        scope: place.scope,
        initialMode: place.mode,
        ...(place.mode === "off" || !hidesOwn ? {} : { replacesOwn }),
        files: skill.files.map(skillFileInput),
      });
      if ("problem" in sent) problems.set(skill.from.folder, skillProblem(sent, m));
    }
    setBusy(null);
    const count = picked.length - problems.size;
    if (count > 0)
      toastManager.add({
        type: "success",
        title: gt`${plural(
          { count },
          { one: part`Added ${{ count }} skill`, other: part`Added ${{ count }} skills` },
        )}`,
      });
    if (problems.size === 0) return clear();
    const added = new Set(
      picked.flatMap(({ from }) => (problems.has(from.folder) ? [] : [from.folder])),
    );
    setSeveral(several?.filter(({ folder }) => !added.has(folder)) ?? null);
    setChosen(new Set(problems.keys()));
    setRefused(problems);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next || busy === "saving" ? undefined : onClose())}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Import skills</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Choose the folder of a skill or a zip of it, or a folder with several skills. Each has
              a SKILL.md at its top, and at most 250 files and 5 MB.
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
                nothing ? "py-8" : "py-3",
                dragging && "border-ring bg-accent/40",
              )}
            >
              <p className="flex items-center gap-2 text-sm">
                <UploadIcon aria-hidden className="size-4 text-muted-foreground" />
                {busy === "reading" ? (
                  <T>Reading the files…</T>
                ) : nothing ? (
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
                  files={[...read.leftOut, ...outside].map(({ reason, ...file }) => ({
                    ...file,
                    why: m(LEFT_OUT[reason]),
                  }))}
                />
                <SkillNotices notices={check?.notices ?? []} />
              </>
            )}
            {several === null ? null : (
              <>
                <ImportSeveral
                  skills={toImport}
                  chosen={chosen}
                  refused={refused}
                  onChoose={setChosen}
                />
                <SkillPlaceFields
                  place={place}
                  onChange={(next) => setTyped({ ...typed, place: next })}
                />
                {place.mode === "off" || !hidesOwn ? null : (
                  <ReplaceOwnField checked={replacesOwn} onChange={setReplacesOwn} />
                )}
                <LeftOutFiles
                  files={outside.map(({ reason, ...file }) => ({
                    ...file,
                    why: m(LEFT_OUT[reason]),
                  }))}
                />
              </>
            )}
            <Problem text={problem ?? blocked} />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={busy === "saving"} onClick={clear}>
            <T>Cancel</T>
          </Button>
          {several === null ? (
            <Button
              size="sm"
              disabled={
                busy !== null || !complete || nameProblem !== null || blocked !== null || !read
              }
              onClick={() => void add()}
            >
              {busy === "saving" ? gt`Importing…` : gt`Import skill`}
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={busy !== null || picked.length === 0}
              onClick={() => void addSeveral()}
            >
              {busy === "saving" ? (
                gt`Importing…`
              ) : (
                <T>
                  Import <Var>{picked.length}</Var> of <Var>{several.length}</Var>
                </T>
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
