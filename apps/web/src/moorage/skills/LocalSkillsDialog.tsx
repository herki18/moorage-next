import type {
  MoorageLocalSkill,
  MoorageSkillActivationMode,
  MoorageSkillScope,
} from "@t3tools/contracts/moorageSkills";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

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
import { toastManager } from "~/components/ui/toast";
import type { WorkScope } from "../products/data";
import { send, skillsEnvironment } from "../products/store";
import { SkillBundleDiffView } from "./bundleDiff";
import { skillProblem, useLocalSkillFiles, useLocalSkills } from "./data";
import {
  ChooseAll,
  foundSkillProblem,
  FoundSkillRow,
  MOST_AT_ONCE,
  ReplaceOwnField,
} from "./FoundSkills";
import { LeftOutFiles } from "./LeftOutFiles";
import type { AddSkillDialogProps } from "./NewSkillDialog";
import { Problem, scopeOfPage, SkillModeField, SkillScopeSelect } from "./SkillFields";

const keyOf = ({ path, digest }: MoorageLocalSkill) => `${path}\n${digest}`;

interface Group {
  /** Null for a person's own folders. */
  readonly repository: string | null;
  readonly project: string | null;
  readonly skills: ReadonlyArray<MoorageLocalSkill>;
}

/** By where a skill is first, a person's own folders on top, then the repository of the page. */
function groupsOf(skills: ReadonlyArray<MoorageLocalSkill>, page: WorkScope): ReadonlyArray<Group> {
  const groups = new Map<string | null, Group>();
  for (const skill of skills) {
    const { repository = null, project = null } = skill.places[0] ?? {};
    const group = groups.get(repository) ?? { repository, project, skills: [] };
    groups.set(repository, { ...group, skills: [...group.skills, skill] });
  }
  const rank = ({ repository, project }: Group) =>
    repository === null ? 0 : project !== null && project === page.project?.slug ? 1 : 2;
  return [...groups.values()]
    .toSorted(
      (left, right) =>
        rank(left) - rank(right) || (left.repository ?? "").localeCompare(right.repository ?? ""),
    )
    .map((group) => ({
      ...group,
      // What can't be added comes last.
      skills: group.skills.toSorted(
        (left, right) =>
          Number(left.problem !== null) - Number(right.problem !== null) ||
          left.name.localeCompare(right.name),
      ),
    }));
}

function LocalSkillFiles({
  skill,
  onListAgain,
}: {
  readonly skill: MoorageLocalSkill;
  readonly onListAgain: () => void;
}) {
  const { path, digest, places, leftOut } = skill;
  const gt = useGT();
  const { files, error, retry } = useLocalSkillFiles({ path, digest });
  return (
    <div className="flex flex-col gap-2">
      {places.length > 1 ? (
        <ul className="font-mono text-xs text-muted-foreground">
          {places.map((place) => (
            <li key={place.path} className="wrap-anywhere">
              {place.path}
            </li>
          ))}
        </ul>
      ) : null}
      {error !== null ? (
        <div className="flex flex-wrap items-center gap-2">
          <Problem text={error} />
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              // The skill may have changed, and then only the new list has the one there is now.
              onListAgain();
              retry();
            }}
          >
            <T>Try again</T>
          </Button>
        </div>
      ) : files === null ? (
        <p role="status" className="text-xs text-muted-foreground">
          <T>Reading the files…</T>
        </p>
      ) : (
        <>
          <SkillBundleDiffView oldFiles={[]} newFiles={files} pictures={false} />
          <LeftOutFiles
            files={leftOut.map((left) => ({
              path: left,
              why: gt`a link, or a name that a skill can't have`,
              named: files.some(({ text }) => text.includes(left)),
            }))}
          />
        </>
      )}
    </div>
  );
}

/** What was chosen stays when the dialog closes by itself; only Cancel clears it. */
export function LocalSkillsDialog({
  open,
  page,
  server,
  onClose,
  onOpenSkill,
}: Omit<AddSkillDialogProps, "names"> & { readonly server: string }) {
  const gt = useGT();
  const m = useMessages();
  const { skills, loading, refreshing, error, retry } = useLocalSkills(open);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  /** What was opened or closed by hand. The first group starts open. */
  const [toggled, setToggled] = useState<ReadonlyMap<string | null, boolean>>(new Map());
  const [placed, setPlaced] = useState<ReadonlyMap<string | null, MoorageSkillScope>>(new Map());
  const [mode, setMode] = useState<MoorageSkillActivationMode>("listed");
  const [replacesOwn, setReplacesOwn] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  // One that went or changed since it was ticked is no longer chosen.
  const picked = skills.filter((skill) => chosen.has(keyOf(skill)) && skill.problem === null);
  const pickedNames = new Map(picked.map((skill) => [skill.name, keyOf(skill)]));
  const words = query.trim().toLowerCase();
  const groups = groupsOf(
    skills.filter(
      ({ name, description }) =>
        words === "" ||
        name.toLowerCase().includes(words) ||
        description.toLowerCase().includes(words),
    ),
    page,
  );
  const scopeOf = ({ repository, project }: Pick<Group, "repository" | "project">) =>
    placed.get(repository) ??
    (project === null ? scopeOfPage(page) : ({ kind: "project", slug: project } as const));

  const clear = () => {
    setQuery("");
    setChosen(new Set());
    setPlaced(new Map());
    setProblem(null);
    onClose();
  };
  const choose = (some: ReadonlyArray<MoorageLocalSkill>, take: boolean) => {
    const next = new Set(picked.map(keyOf));
    const names = new Set(picked.map(({ name }) => name));
    for (const skill of some) {
      if (!take) next.delete(keyOf(skill));
      // Of two with one name, only one can be added.
      else if (skill.problem === null && !names.has(skill.name)) {
        next.add(keyOf(skill));
        names.add(skill.name);
      }
    }
    setChosen(next);
  };
  const add = async () => {
    setAdding(true);
    setProblem(null);
    const sent = await send(skillsEnvironment.localAdd, {
      skills: picked.map((skill) => ({
        path: skill.path,
        digest: skill.digest,
        scope: scopeOf(skill.places[0] ?? { repository: null, project: null }),
      })),
      initialMode: mode,
      ...(mode === "off" ? {} : { replacesOwn }),
    });
    setAdding(false);
    if ("problem" in sent) {
      retry();
      return setProblem(skillProblem(sent, m));
    }
    const added = sent.value.skills;
    clear();
    const [only] = added;
    if (added.length === 1 && only) return onOpenSkill(only.name);
    toastManager.add({
      type: "success",
      title: gt`${plural(
        { count: added.length },
        {
          one: part`Added ${{ count: added.length }} skill`,
          other: part`Added ${{ count: added.length }} skills`,
        },
      )}`,
    });
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next || adding ? undefined : onClose())}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            <T>Skills you already have</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Found on <Var>{server}</Var>, in your own folders and in the repositories of your
              projects. Adding one copies it here. The files there stay as they are.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            {error !== null ? (
              <div className="flex flex-wrap items-center gap-2">
                <Problem text={error} />
                <Button size="sm" variant="outline" onClick={retry}>
                  <T>Try again</T>
                </Button>
              </div>
            ) : loading ? (
              <p role="status" className="text-sm text-muted-foreground">
                <T>Looking for skills…</T>
              </p>
            ) : skills.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>
                  There are none. Moorage looks in folders such as .claude/skills and
                  .agents/skills, in your home folder and in each project.
                </T>
              </p>
            ) : (
              <>
                <Input
                  aria-label={gt`Find a skill by name or description`}
                  placeholder={gt`Find a skill`}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                <div
                  className="flex max-h-[50vh] flex-col gap-2 overflow-y-auto"
                  aria-busy={refreshing}
                >
                  {groups.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      <T>Nothing matches this search.</T>
                    </p>
                  ) : null}
                  {groups.map((group, index) => {
                    const label = group.repository ?? gt`Your own folders`;
                    const usable = new Set(
                      group.skills.flatMap((skill) => (skill.problem === null ? [skill.name] : [])),
                    );
                    const all =
                      usable.size > 0 && [...usable].every((name) => pickedNames.has(name));
                    const shown = words !== "" || (toggled.get(group.repository) ?? index === 0);
                    const picks = group.skills.filter(
                      (skill) => pickedNames.get(skill.name) === keyOf(skill),
                    ).length;
                    return (
                      <section key={group.repository ?? ""} aria-label={label}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="max-w-full">
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-expanded={shown}
                              onClick={() =>
                                setToggled(new Map(toggled).set(group.repository, !shown))
                              }
                            >
                              {shown ? <ChevronDownIcon /> : <ChevronRightIcon />}
                              <span className="truncate" dir="auto">
                                {label}
                              </span>
                              <span className="font-normal text-muted-foreground tabular-nums">
                                {picks === 0
                                  ? group.skills.length
                                  : gt`${{ chosen: picks }} of ${{ count: group.skills.length }} chosen`}
                              </span>
                            </Button>
                          </h3>
                          {usable.size > 0 ? (
                            <div className="flex flex-wrap items-center gap-2">
                              {usable.size > 1 ? (
                                <ChooseAll
                                  all={all}
                                  onChoose={(take) => choose(group.skills, take)}
                                />
                              ) : null}
                              <div className="w-52">
                                <SkillScopeSelect
                                  label={gt`Where the skills of ${{ place: label }} belong`}
                                  scope={scopeOf(group)}
                                  onChange={(scope) =>
                                    setPlaced(new Map(placed).set(group.repository, scope))
                                  }
                                />
                              </div>
                            </div>
                          ) : null}
                        </div>
                        {shown ? (
                          <ul className="mt-2 divide-y rounded-lg border">
                            {group.skills.map((skill) => {
                              const key = keyOf(skill);
                              const other = pickedNames.get(skill.name);
                              const more = skill.places.length - 1;
                              return (
                                <FoundSkillRow
                                  key={key}
                                  skill={{
                                    ...skill,
                                    label: skill.name || skill.path,
                                    path:
                                      more === 0
                                        ? skill.path
                                        : gt`${plural(
                                            { count: more },
                                            {
                                              one: part`${{ path: skill.path }} and ${{ count: more }} other place`,
                                              other: part`${{ path: skill.path }} and ${{ count: more }} other places`,
                                            },
                                          )}`,
                                    scripts: skill.hasScripts,
                                  }}
                                  added={skill.problem === "kept"}
                                  problem={
                                    foundSkillProblem(skill, m) ??
                                    (other === undefined || other === key
                                      ? null
                                      : gt`You chose another one with this name.`)
                                  }
                                  chosen={other === key}
                                  onChoose={(take) => choose([skill], take)}
                                  renderFiles={() => (
                                    <LocalSkillFiles skill={skill} onListAgain={retry} />
                                  )}
                                />
                              );
                            })}
                          </ul>
                        ) : null}
                      </section>
                    );
                  })}
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <SkillModeField mode={mode} onChange={setMode} />
                  {mode === "off" ? null : (
                    <ReplaceOwnField checked={replacesOwn} onChange={setReplacesOwn} />
                  )}
                </div>
              </>
            )}
            {picked.length > MOST_AT_ONCE ? (
              <Problem
                text={gt`At most ${{ most: MOST_AT_ONCE }} skills can be added in one go.`}
              />
            ) : (
              <Problem text={problem} />
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={adding} onClick={clear}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            disabled={adding || picked.length === 0 || picked.length > MOST_AT_ONCE}
            onClick={() => void add()}
          >
            {adding ? (
              gt`Adding…`
            ) : picked.length > 1 ? (
              <T>
                Add <Var>{picked.length}</Var> skills
              </T>
            ) : (
              gt`Add skill`
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
