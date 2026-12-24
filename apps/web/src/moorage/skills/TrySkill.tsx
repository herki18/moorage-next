import { checkoutsOf } from "@t3tools/client-runtime/moorage-project-start";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  askToEditSkillPrompt,
  projectsSeeingSkill,
  projectsWithSkill,
  skillScopeLabel,
} from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillSummary } from "@t3tools/contracts/moorageSkills";
import { useGT, useMessages } from "gt-react";
import { PencilIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { MenuItem, MenuItemLabel } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import type { ProjectEntry, WorkScope } from "../products/data";
import { defaultCheckout } from "../products/scope";
import { useProducts } from "../products/store";
import { readThreadSkillsOnce, useSkillsHome } from "./data";

/** The Projects' checkouts to start a thread in, those the page shows first. */
function useStartCheckouts(projects: ReadonlyArray<ProjectEntry>, activeScope: WorkScope) {
  const folders = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const shown = new Set(activeScope.projects.map(({ slug }) => slug));
  return projects
    .toSorted((left, right) => Number(shown.has(right.slug)) - Number(shown.has(left.slug)))
    .flatMap((project) => {
      const own = checkoutsOf([project], folders);
      const usual = defaultCheckout(own, primaryEnvironmentId, [project]);
      return usual ? [usual, ...own.filter((checkout) => checkout !== usual)] : own;
    });
}

/**
 * Opens a new thread that asks an agent to change the skill, on the server that keeps skills, the
 * only one that takes suggestions. The skill may be off there.
 */
export function ChangeWithAgent({
  skill,
  activeScope,
}: {
  readonly skill: MoorageSkillSummary;
  readonly activeScope: WorkScope;
}) {
  const gt = useGT();
  const m = useMessages();
  const products = useProducts();
  const { environmentId, home } = useSkillsHome();
  const { handleNewThread } = useHandleNewThread();
  const checkout = useStartCheckouts(projectsSeeingSkill(skill, products), activeScope).find(
    (candidate) => candidate.environmentId === environmentId,
  );

  const open = () => {
    if (checkout !== undefined)
      return void handleNewThread(scopeProjectRef(checkout.environmentId, checkout.id), {
        prompt: askToEditSkillPrompt(skill.name),
      });
    const server = home.server?.label ?? "";
    toastManager.add({
      type: "error",
      title: gt`No project to ask in`,
      description:
        skill.scope.kind === "shared"
          ? gt`An agent can change this skill only in one of your products' projects, checked out on ${{ server }}.`
          : gt`An agent can change this skill only in a project of ${{ place: skillScopeLabel(skill.scope, products, m) }}, checked out on ${{ server }}.`,
    });
  };

  return (
    <MenuItem onClick={open}>
      <PencilIcon />
      <MenuItemLabel>{gt`Change with an agent`}</MenuItemLabel>
    </MenuItem>
  );
}

/**
 * Opens a new thread that names the skill, in a Project whose agents get it. The computer that would
 * run the thread says whether it has the skill, since another one may hold no copy.
 */
export function TrySkill({
  skill,
  activeScope,
  dirty,
}: {
  readonly skill: MoorageSkillSummary;
  readonly activeScope: WorkScope;
  /** The editor holds changes a thread does not get yet. */
  readonly dirty: boolean;
}) {
  const gt = useGT();
  const products = useProducts();
  const { handleNewThread } = useHandleNewThread();
  const [asking, setAsking] = useState(false);

  const checkouts = useStartCheckouts(projectsWithSkill(skill, products), activeScope);

  const open = async () => {
    setAsking(true);
    for (const checkout of checkouts) {
      const gets = await readThreadSkillsOnce(checkout.environmentId, { projectId: checkout.id });
      const given = gets?.skills.find(({ name }) => name === skill.name);
      if (given === undefined) continue;
      setAsking(false);
      if (dirty || given.effectiveRev !== skill.headRev)
        toastManager.add({
          type: "info",
          title: gt`This thread gets version ${{ version: given.effectiveRev }}`,
          ...(dirty ? { description: gt`Publish your changes to try those.` } : {}),
        });
      return void handleNewThread(scopeProjectRef(checkout.environmentId, checkout.id), {
        prompt: `$moorage:${skill.name} `,
      });
    }
    setAsking(false);
    toastManager.add({
      type: "error",
      title: gt`No connected computer gives this skill to its agents yet`,
      description: gt`It has to be on for a project that is checked out there.`,
    });
  };

  const label = gt`Try in a new thread`;
  const reason =
    checkouts.length > 0
      ? label
      : gt`Turn it on for a project you have checked out, under “Where it is on”. Then you can try it.`;
  return (
    <SharedTooltipTrigger
      label={reason}
      render={
        <Button
          size="sm"
          variant="outline"
          aria-disabled={checkouts.length === 0 || asking}
          onClick={() => (checkouts.length === 0 || asking ? undefined : void open())}
        />
      }
    >
      <PlayIcon />
      <span className="max-lg:sr-only">{label}</span>
    </SharedTooltipTrigger>
  );
}
