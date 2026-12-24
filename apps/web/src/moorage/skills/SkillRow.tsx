import {
  skillActorLabel,
  skillHasStaleOrBrokenPin,
  skillModeLabel,
  skillScopeLabel,
  skillSourceLink,
} from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillProposal, MoorageSkillSummary } from "@t3tools/contracts/moorageSkills";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { BookOpenIcon, PinIcon, TerminalIcon } from "lucide-react";
import type { ReactNode } from "react";

import { GitHubIcon } from "~/components/Icons";
import { Badge } from "~/components/ui/badge";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { ArtifactAge } from "../artifacts/ArtifactAge";
import { useProducts } from "../products/store";
import type { SkillStateOnPage } from "./skillPlaces";

const LINE = "flex w-full min-w-0 items-center gap-3 px-4 text-left";
const COLUMN = {
  state: "w-32 shrink-0",
  belongs: "hidden w-36 shrink-0 truncate @3xl/row:block",
  version: "hidden w-16 shrink-0 tabular-nums @2xl/row:block",
  changed: "hidden w-16 shrink-0 whitespace-nowrap tabular-nums @2xl/row:block",
} as const;

export function SkillHead() {
  return (
    <div className="@container/row sticky top-0 z-[1] bg-background">
      <div className={cn(LINE, "h-9 border-b text-xs text-muted-foreground @max-lg/row:hidden")}>
        <span className="min-w-0 flex-1">
          <T context="a skill's name">Name</T>
        </span>
        <span className={COLUMN.state}>
          <T context="whether agents here get a skill">For agents</T>
        </span>
        <span className={COLUMN.belongs}>
          <T>Belongs to</T>
        </span>
        <span className={COLUMN.version}>
          <T>Version</T>
        </span>
        <span className={COLUMN.changed}>
          <T context="when a skill was changed last">Changed</T>
        </span>
      </div>
    </div>
  );
}

function Row({
  name,
  description,
  marks,
  state,
  belongs,
  version,
  changedAt,
  selected = false,
  onOpen,
}: {
  readonly name: string;
  readonly description: string;
  readonly marks: ReactNode;
  readonly state: ReactNode;
  readonly belongs: string;
  readonly version: string;
  readonly changedAt: number;
  readonly selected?: boolean;
  readonly onOpen: () => void;
}) {
  return (
    <div className="@container/row">
      <button
        type="button"
        data-skill={name}
        aria-current={selected ? "true" : undefined}
        onClick={onOpen}
        className={cn(
          LINE,
          "h-10 border-b text-sm text-muted-foreground outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @max-lg/row:h-auto @max-lg/row:flex-wrap @max-lg/row:gap-y-1 @max-lg/row:py-2.5",
          selected && "bg-accent text-accent-foreground hover:bg-accent",
        )}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5 @max-lg/row:basis-full">
          <BookOpenIcon aria-hidden className="size-4 shrink-0" />
          <span className="shrink-0 font-mono text-foreground @max-lg/row:min-w-0 @max-lg/row:shrink @max-lg/row:truncate">
            {name}
          </span>
          {marks}
          <span dir="auto" className="min-w-0 truncate text-xs @max-lg/row:hidden">
            {description}
          </span>
        </span>
        <span className={cn(COLUMN.state, "@max-lg/row:w-auto")}>
          {/* On the selected row's colour a tint of its own would be too faint. */}
          <span className={cn("inline-flex rounded-sm", selected && "bg-background")}>{state}</span>
        </span>
        <span className={cn(COLUMN.belongs, "@max-lg/row:block @max-lg/row:w-auto")} dir="auto">
          {belongs}
        </span>
        <span className={COLUMN.version}>{version}</span>
        <span className={COLUMN.changed}>
          <ArtifactAge at={new Date(changedAt).toISOString()} />
        </span>
      </button>
    </div>
  );
}

function Mark({
  icon: Icon,
  label,
  className,
}: {
  readonly icon: typeof GitHubIcon | typeof PinIcon;
  readonly label: string;
  readonly className?: string;
}) {
  return (
    <SharedTooltipTrigger
      label={label}
      render={<span role="img" aria-label={label} className={cn("shrink-0", className)} />}
    >
      <Icon aria-hidden className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

function SkillStateBadge({ state: { mode, projects } }: { readonly state: SkillStateOnPage }) {
  const gt = useGT();
  const m = useMessages();
  if (projects > 0)
    return (
      <Badge variant="outline">
        {gt`${plural(
          { count: projects },
          {
            one: part`On in ${{ count: projects }} project`,
            other: part`On in ${{ count: projects }} projects`,
          },
        )}`}
      </Badge>
    );
  return (
    <Badge variant={mode === "listed" ? "success" : mode === "on_request" ? "info" : "secondary"}>
      {skillModeLabel(mode, m)}
    </Badge>
  );
}

export function SkillRow({
  skill,
  state,
  drafted,
  selected,
  onOpen,
}: {
  readonly skill: MoorageSkillSummary;
  readonly state: SkillStateOnPage;
  /** This browser holds changes to it that are not published. */
  readonly drafted: boolean;
  readonly selected: boolean;
  readonly onOpen: (name: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const products = useProducts();
  const { name, headRev, pendingProposalCount: suggestions, source } = skill;
  const pin = skillHasStaleOrBrokenPin(skill);
  return (
    <Row
      name={name}
      description={skill.description}
      belongs={skillScopeLabel(skill.scope, products, m)}
      version={String(state.rev)}
      changedAt={skill.updatedAt}
      selected={selected}
      onOpen={() => onOpen(name)}
      state={
        skill.retiredAt === null ? (
          <SkillStateBadge state={state} />
        ) : (
          <Badge variant="warning">
            <T context="a skill taken out of use">Retired</T>
          </Badge>
        )
      }
      marks={
        <>
          {suggestions > 0 ? (
            <Badge variant="decision">
              {gt`${plural(
                { count: suggestions },
                {
                  one: part`${{ count: suggestions }} suggestion`,
                  other: part`${{ count: suggestions }} suggestions`,
                },
              )}`}
            </Badge>
          ) : null}
          {drafted ? (
            <Badge variant="info">
              <T context="unpublished changes to a skill">Draft</T>
            </Badge>
          ) : null}
          {pin.stale ? (
            <Mark
              icon={PinIcon}
              label={
                state.rev === headRev
                  ? gt`Somewhere it stays at an older version than ${{ version: headRev }}`
                  : gt`Version ${{ version: headRev }} is newer`
              }
              className="text-warning-foreground"
            />
          ) : null}
          {source === null ? null : (
            <Mark
              icon={GitHubIcon}
              label={gt`From GitHub: ${{ repository: skillSourceLink(source).label }}`}
            />
          )}
          {skill.hasScripts ? <Mark icon={TerminalIcon} label={gt`Has scripts`} /> : null}
        </>
      }
    />
  );
}

/** A new skill an agent suggested, which is not there until a person approves it. */
export function SuggestedSkillRow({
  proposal,
  onOpen,
}: {
  readonly proposal: MoorageSkillProposal;
  readonly onOpen: (proposal: MoorageSkillProposal) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const products = useProducts();
  return (
    <Row
      name={proposal.skillName}
      description={proposal.description}
      belongs={skillScopeLabel(proposal.scope, products, m)}
      version="–"
      changedAt={proposal.createdAt}
      onOpen={() => onOpen(proposal)}
      state={
        <SharedTooltipTrigger
          label={gt`Suggested by ${{ actor: skillActorLabel(proposal.actor, m) }}`}
          render={<Badge variant="decision" />}
        >
          <T>Suggested</T>
        </SharedTooltipTrigger>
      }
      marks={
        proposal.warnings.includes("scripts") ? (
          <Mark icon={TerminalIcon} label={gt`Has scripts`} />
        ) : null
      }
    />
  );
}
