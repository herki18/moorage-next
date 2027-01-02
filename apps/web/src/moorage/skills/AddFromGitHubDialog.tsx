import type { MoorageSkillLinkContent } from "@t3tools/contracts/moorageSkills";
import { isSkillScript } from "@t3tools/shared/moorageSkillBundle";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { useRef, useState } from "react";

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
import { send, skillsEnvironment } from "../products/store";
import { SkillBundleDiffView } from "./bundleDiff";
import { skillProblem } from "./data";
import { ChooseAll, foundSkillProblem, FoundSkillRow, MOST_AT_ONCE } from "./FoundSkills";
import { LeftOutFiles } from "./LeftOutFiles";
import type { AddSkillDialogProps } from "./NewSkillDialog";
import { Field, Problem, scopeOfPage, SkillPlaceFields, type SkillPlace } from "./SkillFields";

const SKILL_MD = "SKILL.md";

/** The link, what was found and what was chosen stay when the dialog closes by itself. */
export function AddFromGitHubDialog({
  open,
  page,
  onClose,
  onOpenSkill,
}: Omit<AddSkillDialogProps, "names">) {
  const gt = useGT();
  const m = useMessages();
  const [link, setLink] = useState("");
  const [found, setFound] = useState<(MoorageSkillLinkContent & { link: string }) | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [placed, setPlaced] = useState<SkillPlace | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<"reading" | "adding" | null>(null);
  /** The link being looked at. Cancel forgets it, so its late answer does not show. */
  const asked = useRef<{ readonly link: string } | null>(null);
  const place = placed ?? { scope: scopeOfPage(page), mode: "listed" };
  const usable = found?.skills.filter((entry) => entry.problem === null) ?? [];
  const allChosen = usable.length > 0 && usable.every(({ path }) => chosen.has(path));

  const clear = () => {
    asked.current = null;
    setBusy(null);
    setLink("");
    setFound(null);
    setChosen(new Set());
    setPlaced(null);
    setProblem(null);
    onClose();
  };
  const read = async () => {
    const request = { link: link.trim() };
    asked.current = request;
    setBusy("reading");
    setProblem(null);
    setFound(null);
    setChosen(new Set());
    const sent = await send(skillsEnvironment.linkRead, request);
    if (asked.current !== request) return;
    setBusy(null);
    if ("problem" in sent) return setProblem(skillProblem(sent, m));
    setFound({ ...sent.value, ...request });
    const [only, more] = sent.value.skills;
    if (only?.problem === null && more === undefined) setChosen(new Set([only.path]));
  };
  const add = async () => {
    if (found === null) return;
    setBusy("adding");
    setProblem(null);
    const sent = await send(skillsEnvironment.linkAdd, {
      link: found.link,
      commit: found.commit,
      paths: [...chosen],
      scope: place.scope,
      initialMode: place.mode,
    });
    setBusy(null);
    if ("problem" in sent) return setProblem(skillProblem(sent, m));
    const { skills } = sent.value;
    clear();
    const [only] = skills;
    if (skills.length === 1 && only) return onOpenSkill(only.name);
    toastManager.add({
      type: "success",
      title: gt`${plural(
        { count: skills.length },
        {
          one: part`Added ${{ count: skills.length }} skill`,
          other: part`Added ${{ count: skills.length }} skills`,
        },
      )}`,
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next || busy === "adding" ? undefined : onClose())}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            <T>Add from GitHub</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Paste a link to a public repository, a folder in it or one SKILL.md. You see every
              file before anything is added.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (busy === null && link.trim() !== "") void read();
              }}
            >
              <Field label={gt`Link`}>
                {(control) => (
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <Input
                        {...control}
                        autoFocus
                        dir="ltr"
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={2048}
                        value={link}
                        placeholder="https://github.com/owner/repository"
                        onChange={(event) => setLink(event.target.value)}
                      />
                    </div>
                    <Button
                      type="submit"
                      variant="outline"
                      disabled={busy !== null || link.trim() === ""}
                    >
                      {busy === "reading" ? gt`Looking…` : gt`Show skills`}
                    </Button>
                  </div>
                )}
              </Field>
            </form>

            {found === null ? null : (
              <>
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="wrap-anywhere" dir="ltr">
                      {found.repository} · {found.ref} · {found.commit.slice(0, 7)}
                    </span>
                    {usable.length > 1 ? (
                      <ChooseAll
                        all={allChosen}
                        onChoose={(all) =>
                          setChosen(new Set(all ? usable.map(({ path }) => path) : []))
                        }
                      />
                    ) : null}
                  </div>
                  <ul
                    aria-label={gt`Skills behind the link`}
                    className="max-h-[50vh] divide-y overflow-y-auto rounded-lg border"
                  >
                    {found.skills.map((entry) => (
                      <FoundSkillRow
                        key={entry.path}
                        skill={{
                          ...entry,
                          label: entry.name || entry.path || SKILL_MD,
                          fileCount: entry.files.length,
                          scripts: entry.files.filter(isSkillScript).length,
                        }}
                        problem={foundSkillProblem(entry, m)}
                        chosen={chosen.has(entry.path)}
                        onChoose={(take) => {
                          const next = new Set(chosen);
                          if (take) next.add(entry.path);
                          else next.delete(entry.path);
                          setChosen(next);
                        }}
                        renderFiles={() => (
                          <SkillBundleDiffView
                            oldFiles={[]}
                            newFiles={entry.files}
                            pictures={false}
                          />
                        )}
                      >
                        <LeftOutFiles
                          files={entry.leftOut.map((path) => ({
                            path,
                            why: gt`a link, or a name that a skill can't have`,
                            named: entry.files.some(({ text }) => text.includes(path)),
                          }))}
                        />
                      </FoundSkillRow>
                    ))}
                  </ul>
                </div>
                {usable.length > 0 ? <SkillPlaceFields place={place} onChange={setPlaced} /> : null}
              </>
            )}
            {chosen.size > MOST_AT_ONCE ? (
              <Problem
                text={gt`At most ${{ most: MOST_AT_ONCE }} skills can be added in one go.`}
              />
            ) : (
              <Problem text={problem} />
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={busy === "adding"} onClick={clear}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            disabled={busy !== null || chosen.size === 0 || chosen.size > MOST_AT_ONCE}
            onClick={() => void add()}
          >
            {busy === "adding" ? (
              gt`Adding…`
            ) : chosen.size > 1 ? (
              <T>
                Add <Var>{chosen.size}</Var> skills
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
