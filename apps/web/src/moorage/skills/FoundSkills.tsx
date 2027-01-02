import { skillBundleProblemText } from "@t3tools/client-runtime/moorage-skills";
import {
  type MoorageLocalSkill,
  MoorageSkillInvalidBundleReason,
  type MoorageSkillNotice,
} from "@t3tools/contracts/moorageSkills";
import * as Schema from "effect/Schema";
import { msg, part, plural, T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, TerminalIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { SkillNotices } from "./SkillNotices";

/** The most the server adds in one step. */
export const MOST_AT_ONCE = 50;
const isKnownRule = Schema.is(MoorageSkillInvalidBundleReason);

/** Why a skill that was found can't be added; null when it can. */
export function foundSkillProblem(
  entry: Pick<MoorageLocalSkill, "problem" | "detail">,
  resolve: MessageResolver,
): string | null {
  switch (entry.problem) {
    case null:
      return null;
    case "kept":
      return resolve(msg("It is here already."));
    case "name-taken":
      return resolve(msg("Another skill has this name already."));
    case "too-large":
      return resolve(msg("Too large: a skill has at most 250 files of 1 MB, and 5 MB together."));
    case "invalid":
      if (entry.detail === "skill-md-is-link")
        return resolve(
          msg("Its SKILL.md is a link to another file, which Moorage does not follow."),
        );
      return isKnownRule(entry.detail)
        ? skillBundleProblemText({ path: "SKILL.md", reason: entry.detail }, resolve)
        : resolve(msg("Its name in SKILL.md is not one a skill can have."));
  }
}

export interface FoundSkill {
  /** Its name, or what stands for it where it has none. */
  readonly label: string;
  readonly path: string;
  readonly description: string;
  readonly fileCount: number;
  readonly scripts: number | boolean;
  readonly notices: ReadonlyArray<MoorageSkillNotice>;
}

/** One skill of a list to choose from. Its files are asked for when it is opened. */
export function FoundSkillRow({
  skill: { label, path, description, fileCount, scripts, notices },
  problem,
  added = false,
  chosen,
  onChoose,
  renderFiles,
  children,
}: {
  readonly skill: FoundSkill;
  readonly problem: string | null;
  /** It is here already, which is no fault. */
  readonly added?: boolean;
  readonly chosen: boolean;
  readonly onChoose: (chosen: boolean) => void;
  readonly renderFiles: () => ReactNode;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const id = useId();
  const [open, setOpen] = useState(false);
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
            {scripts === false || scripts === 0 ? null : (
              <Badge size="sm" variant="warning">
                <TerminalIcon aria-hidden />
                {scripts === true
                  ? gt`Scripts`
                  : gt`${plural(
                      { count: scripts },
                      {
                        one: part`${{ count: scripts }} script`,
                        other: part`${{ count: scripts }} scripts`,
                      },
                    )}`}
              </Badge>
            )}
          </div>
          {description ? (
            <p dir="auto" className={cn("text-sm text-muted-foreground", !open && "line-clamp-2")}>
              {description}
            </p>
          ) : null}
          {path === "" || path === label ? null : (
            <p className="font-mono text-xs text-muted-foreground wrap-anywhere">{path}</p>
          )}
          {problem ? (
            <p
              className={cn(
                "text-xs",
                added ? "text-muted-foreground" : "text-destructive-foreground",
              )}
            >
              {problem}
            </p>
          ) : null}
          <SkillNotices notices={notices} />
        </div>
        <Button
          size="xs"
          variant="ghost-muted"
          aria-expanded={open}
          aria-label={gt`Files of ${{ name: label }}`}
          onClick={() => setOpen(!open)}
        >
          {gt`${plural(
            { count: fileCount },
            {
              one: part`${{ count: fileCount }} file`,
              other: part`${{ count: fileCount }} files`,
            },
          )}`}
          <Chevron aria-hidden />
        </Button>
      </div>
      {open ? renderFiles() : null}
      {children}
    </li>
  );
}

/** What stays when agents already have a skill of that name by themselves. */
export function ReplaceOwnField({
  checked,
  onChange,
}: {
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-start gap-3">
      <span className="flex h-5 items-center">
        <Checkbox
          id={id}
          aria-describedby={`${id}-under`}
          checked={checked}
          onCheckedChange={(next) => onChange(next)}
        />
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <label htmlFor={id} className="text-sm font-medium">
          <T>Hide the old copies from agents</T>
        </label>
        <p id={`${id}-under`} className="text-xs text-muted-foreground">
          <ReplaceOwnHint />
        </p>
      </div>
    </div>
  );
}

export const ReplaceOwnHint = () => (
  <T>
    Where Claude, Codex and OpenCode get the skill from Moorage, they no longer see their own one
    with the same name. Everywhere else they keep it. No file is deleted or changed.
  </T>
);

/** The skills to choose from, with a button for all that can be. */
export function ChooseAll({
  all,
  onChoose,
}: {
  readonly all: boolean;
  readonly onChoose: (all: boolean) => void;
}) {
  const gt = useGT();
  return (
    <Button size="xs" variant="ghost-muted" onClick={() => onChoose(!all)}>
      {all ? gt`Choose none` : gt`Choose all`}
    </Button>
  );
}
