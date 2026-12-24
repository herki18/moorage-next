import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { projectsWithSkill } from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillSummary } from "@t3tools/contracts/moorageSkills";
import { useGT } from "gt-react";
import { PlayIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import type { WorkScope } from "../products/data";
import { checkoutsOf, defaultCheckout } from "../products/scope";
import { useProducts } from "../products/store";
import { readThreadSkillsOnce } from "./data";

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
  const folders = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { handleNewThread } = useHandleNewThread();
  const [asking, setAsking] = useState(false);

  const shown = new Set(activeScope.projects.map(({ slug }) => slug));
  const checkouts = projectsWithSkill(skill, products)
    .toSorted((left, right) => Number(shown.has(right.slug)) - Number(shown.has(left.slug)))
    .flatMap((project) => {
      const own = checkoutsOf([project], folders);
      const usual = defaultCheckout(own, primaryEnvironmentId);
      return usual ? [usual, ...own.filter((checkout) => checkout !== usual)] : own;
    });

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
