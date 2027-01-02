import {
  skillBundleProblemText,
  skillMdHead,
  withSkillHead,
} from "@t3tools/client-runtime/moorage-skills";
import {
  MOORAGE_SKILL_NAME_MAX_LENGTH,
  type MoorageSkillFile,
  type MoorageSkillNotice,
} from "@t3tools/contracts/moorageSkills";
import { checkSkillBundle, isSkillScript } from "@t3tools/shared/moorageSkillBundle";
import { useGT, useMessages } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { SkillBundleDiffView } from "./bundleDiff";
import { ChooseAll, FoundSkillRow } from "./FoundSkills";
import type { ImportedSkill } from "./importFiles";
import { LEFT_OUT, LeftOutFiles } from "./LeftOutFiles";
import { skillNameProblem } from "./SkillFields";

const nameFrom = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .slice(0, MOORAGE_SKILL_NAME_MAX_LENGTH)
    .replaceAll(/^-+|-+$/g, "");

/** The name and description a skill comes with: its folder's name where SKILL.md has none. */
export function headOf({ folder, files }: ImportedSkill) {
  const head = skillMdHead(files.find(({ path }) => path === "SKILL.md")?.text ?? "");
  return {
    name: nameFrom(head?.name || (folder.split("/").at(-2) ?? "")),
    description: head?.description ?? "",
  };
}

/** The files as they will be kept: SKILL.md says the name and description that stand in the dialog. */
export function filesWithHead(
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

export interface SkillToImport {
  readonly from: ImportedSkill;
  readonly name: string;
  readonly description: string;
  readonly files: ReadonlyArray<MoorageSkillFile>;
  readonly notices: ReadonlyArray<MoorageSkillNotice>;
  /** Null when it can be added. */
  readonly problem: string | null;
}

export function skillToImport(
  from: ImportedSkill,
  names: ReadonlySet<string>,
  resolve: MessageResolver,
): SkillToImport {
  const head = headOf(from);
  const files = filesWithHead(from.files, head);
  const { problem, notices } = checkSkillBundle(head.name, files);
  return {
    from,
    ...head,
    files,
    notices,
    problem:
      skillNameProblem(head.name, names, resolve) ??
      (problem === null ? null : skillBundleProblemText(problem, resolve)),
  };
}

/** The skills of a folder or zip that holds more than one, to choose from. */
export function ImportSeveral({
  skills,
  chosen,
  refused,
  onChoose,
}: {
  readonly skills: ReadonlyArray<SkillToImport>;
  /** By folder. */
  readonly chosen: ReadonlySet<string>;
  /** Why the server did not take one, by folder. */
  readonly refused: ReadonlyMap<string, string>;
  readonly onChoose: (chosen: ReadonlySet<string>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nameTaken = new Map(
    skills.flatMap(({ from, name }) =>
      chosen.has(from.folder) ? [[name, from.folder] as const] : [],
    ),
  );
  // Of two with one name, only one can be added.
  const usable = [
    ...new Map(
      skills
        .toReversed()
        .flatMap((skill) =>
          skill.problem === null
            ? [[skill.name, nameTaken.get(skill.name) ?? skill.from.folder] as const]
            : [],
        ),
    ).values(),
  ];
  const all = usable.length > 0 && usable.every((folder) => chosen.has(folder));
  return (
    <div className="flex flex-col gap-2">
      {usable.length > 1 ? (
        <div className="flex justify-end">
          <ChooseAll all={all} onChoose={(take) => onChoose(new Set(take ? usable : []))} />
        </div>
      ) : null}
      <ul
        aria-label={gt`Skills in there`}
        className="max-h-[45vh] divide-y overflow-y-auto rounded-lg border"
      >
        {skills.map(({ from, name, description, files, notices, problem }) => {
          const { folder, leftOut } = from;
          const other = nameTaken.get(name);
          return (
            <FoundSkillRow
              key={folder}
              skill={{
                label: name || folder,
                path: folder,
                description,
                fileCount: files.length,
                scripts: files.filter(isSkillScript).length,
                notices,
              }}
              problem={
                problem ??
                (other === undefined || other === folder
                  ? null
                  : gt`You chose another one with this name.`)
              }
              chosen={chosen.has(folder)}
              onChoose={(take) => {
                const next = new Set(chosen);
                if (take) next.add(folder);
                else next.delete(folder);
                onChoose(next);
              }}
              renderFiles={() => <SkillBundleDiffView oldFiles={[]} newFiles={files} />}
            >
              {refused.has(folder) ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {refused.get(folder)}
                </p>
              ) : null}
              <LeftOutFiles
                files={leftOut.map(({ reason, ...file }) => ({
                  ...file,
                  why: m(LEFT_OUT[reason]),
                }))}
              />
            </FoundSkillRow>
          );
        })}
      </ul>
    </div>
  );
}
