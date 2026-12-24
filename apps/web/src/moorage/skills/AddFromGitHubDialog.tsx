import { skillBundleProblemText, skillNoticeText } from "@t3tools/client-runtime/moorage-skills";
import {
  MoorageSkillInvalidBundleReason,
  type MoorageSkillLinkContent,
  type MoorageSkillLinkEntry,
} from "@t3tools/contracts/moorageSkills";
import { isSkillScript } from "@t3tools/shared/moorageSkillBundle";
import * as Schema from "effect/Schema";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, TerminalIcon, TriangleAlertIcon } from "lucide-react";
import { useId, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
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
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { send, skillsEnvironment } from "../products/store";
import { SkillBundleDiffView } from "./bundleDiff";
import { skillProblem } from "./data";
import { LeftOutFiles } from "./ImportSkillDialog";
import type { AddSkillDialogProps } from "./NewSkillDialog";
import { Field, Problem, scopeOfPage, SkillPlaceFields, type SkillPlace } from "./SkillFields";

/** The most the server adds in one step. */
const MOST = 50;
const SKILL_MD = "SKILL.md";
const isKnownRule = Schema.is(MoorageSkillInvalidBundleReason);

function entryProblem(entry: MoorageSkillLinkEntry, resolve: MessageResolver): string | null {
  switch (entry.problem) {
    case null:
      return null;
    case "name-taken":
      return resolve(msg("Another skill has this name already."));
    case "too-large":
      return resolve(msg("Too large: a skill has at most 64 files of 256 KB, and 1 MB together."));
    case "invalid":
      return isKnownRule(entry.detail)
        ? skillBundleProblemText({ path: SKILL_MD, reason: entry.detail }, resolve)
        : resolve(msg("Its name in SKILL.md is not one a skill can have."));
  }
}

function FoundSkill({
  entry,
  chosen,
  onChoose,
}: {
  readonly entry: MoorageSkillLinkEntry;
  readonly chosen: boolean;
  readonly onChoose: (chosen: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const [open, setOpen] = useState(false);
  const { name, path, description, files, notices, leftOut } = entry;
  const label = name || path || SKILL_MD;
  const problem = entryProblem(entry, m);
  const scripts = files.filter(isSkillScript).length;
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <li className="flex flex-col gap-2 px-3 py-3">
      <div className="flex items-start gap-3">
        <span className="flex h-5 items-center">
          <Checkbox
            id={id}
            checked={chosen}
            disabled={problem !== null}
            onCheckedChange={(checked) => onChoose(checked)}
          />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={id} className="font-mono text-sm font-medium wrap-anywhere">
              {label}
            </label>
            {scripts > 0 ? (
              <Badge size="sm" variant="warning">
                <TerminalIcon aria-hidden />
                {gt`${plural(
                  { count: scripts },
                  {
                    one: part`${{ count: scripts }} script`,
                    other: part`${{ count: scripts }} scripts`,
                  },
                )}`}
              </Badge>
            ) : null}
          </div>
          {description ? (
            <p dir="auto" className="text-sm text-muted-foreground">
              {description}
            </p>
          ) : null}
          {path !== "" && name !== "" ? (
            <p className="font-mono text-xs text-muted-foreground wrap-anywhere">{path}</p>
          ) : null}
          {problem ? <p className="text-xs text-destructive-foreground">{problem}</p> : null}
          {notices.map((notice) => (
            <p
              key={`${notice.code}:${notice.path}`}
              className={cn(
                "flex items-start gap-1.5 text-xs text-muted-foreground",
                notice.severity === "warning" && "text-warning-foreground",
              )}
            >
              <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
              <span>
                <span className="font-mono">{notice.path}</span>: {skillNoticeText(notice, m)}
              </span>
            </p>
          ))}
        </div>
        <Button
          size="xs"
          variant="ghost-muted"
          aria-expanded={open}
          aria-label={gt`Files of ${{ name: label }}`}
          onClick={() => setOpen(!open)}
        >
          {gt`${plural(
            { count: files.length },
            {
              one: part`${{ count: files.length }} file`,
              other: part`${{ count: files.length }} files`,
            },
          )}`}
          <Chevron aria-hidden />
        </Button>
      </div>
      {open ? <SkillBundleDiffView oldFiles={[]} newFiles={files} /> : null}
      <LeftOutFiles
        files={leftOut.map((left) => ({
          path: left,
          why: gt`not a text file, or a name that a skill can't have`,
          named: files.some(({ text }) => text.includes(left)),
        }))}
      />
    </li>
  );
}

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
  const place = placed ?? { scope: scopeOfPage(page), mode: "listed" };
  const usable = found?.skills.filter((entry) => entry.problem === null) ?? [];
  const allChosen = usable.length > 0 && usable.every(({ path }) => chosen.has(path));

  const clear = () => {
    setLink("");
    setFound(null);
    setChosen(new Set());
    setPlaced(null);
    setProblem(null);
    onClose();
  };
  const read = async () => {
    const asked = link.trim();
    setBusy("reading");
    setProblem(null);
    setFound(null);
    setChosen(new Set());
    const sent = await send(skillsEnvironment.linkRead, { link: asked });
    setBusy(null);
    if ("problem" in sent) return setProblem(skillProblem(sent, m));
    setFound({ ...sent.value, link: asked });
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
                {(id) => (
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <Input
                        id={id}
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
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        onClick={() =>
                          setChosen(new Set(allChosen ? [] : usable.map(({ path }) => path)))
                        }
                      >
                        {allChosen ? gt`Choose none` : gt`Choose all`}
                      </Button>
                    ) : null}
                  </div>
                  <ul
                    aria-label={gt`Skills behind the link`}
                    className="max-h-[50vh] divide-y overflow-y-auto rounded-lg border"
                  >
                    {found.skills.map((entry) => (
                      <FoundSkill
                        key={entry.path}
                        entry={entry}
                        chosen={chosen.has(entry.path)}
                        onChoose={(take) => {
                          const next = new Set(chosen);
                          if (take) next.add(entry.path);
                          else next.delete(entry.path);
                          setChosen(next);
                        }}
                      />
                    ))}
                  </ul>
                </div>
                {usable.length > 0 ? <SkillPlaceFields place={place} onChange={setPlaced} /> : null}
              </>
            )}
            {chosen.size > MOST ? (
              <Problem text={gt`At most ${{ most: MOST }} skills can be added in one go.`} />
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
            disabled={busy !== null || chosen.size === 0 || chosen.size > MOST}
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
