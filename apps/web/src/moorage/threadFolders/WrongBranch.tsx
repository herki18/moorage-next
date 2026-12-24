import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  ownCommitsText,
  putBackRefusalText,
  type WrongBranch,
  wrongBranchOf,
  wrongBranchText,
} from "@t3tools/client-runtime/moorage-main-folder";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { TriangleAlertIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import type { ProjectEntry } from "../products/data";
import { defaultCheckout, useCheckouts } from "../products/scope";
import { threadFoldersEnvironment } from "./folderWork";

type Checkout = Pick<EnvironmentProject, "environmentId" | "id">;

/** What a Project's own folder is on when that is not the Project's branch, else null. */
function useWrongBranch(
  project: ProjectEntry,
  checkout: Checkout | undefined,
): { readonly wrong: WrongBranch | null; readonly refresh: () => void } {
  const config = useAtomValue(serverEnvironment.configValueAtom(checkout?.environmentId ?? null));
  const { data, refresh } = useEnvironmentQuery(
    checkout !== undefined &&
      project.branch !== "" &&
      config?.environment.capabilities.moorageThreadFolders === true
      ? threadFoldersEnvironment.main({
          environmentId: checkout.environmentId,
          input: { projectId: checkout.id, branch: project.branch },
        })
      : null,
  );
  const wrong =
    checkout === undefined
      ? null
      : wrongBranchOf(data, project.branch, checkout.id, config?.settings);
  return { wrong, refresh };
}

function PutBackButton({
  project,
  checkout,
  onDone,
}: {
  readonly project: ProjectEntry;
  readonly checkout: Checkout;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const mayChange = useEnvironmentScope(checkout.environmentId, AuthSourceControlWriteScope);
  const [working, setWorking] = useState(false);
  const { branch, name } = project;
  const putBack = async () => {
    setWorking(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadFoldersEnvironment.putBack,
      { environmentId: checkout.environmentId, input: { projectId: checkout.id, branch } },
      { reportFailure: false, reportDefect: false },
    );
    setWorking(false);
    onDone();
    // The answer to a second try takes the place of the first one's.
    const id = `put-back:${checkout.environmentId}:${checkout.id}`;
    if (result._tag === "Failure") {
      toastManager.add({
        id,
        type: "warning",
        title: gt`${{ name }} was not put back on ${{ branch }}`,
        description: putBackRefusalText(squashAtomCommandFailure(result), branch, m),
      });
      return;
    }
    const own = ownCommitsText(result.value.ownCommits, m);
    toastManager.add({
      id,
      type: own === null ? "success" : "warning",
      title: gt`${{ name }} is back on ${{ branch }}`,
      ...(own === null ? {} : { description: own }),
    });
  };
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={!mayChange || working}
      onClick={() => void putBack()}
    >
      {working ? (
        <T>Putting back…</T>
      ) : (
        <T>
          Put back on <Var>{branch}</Var>
        </T>
      )}
    </Button>
  );
}

/** Says that a Project's own folder is on another branch, with a way to put it back. */
export function WrongBranchNotice({
  project,
  checkout,
}: {
  readonly project: ProjectEntry;
  readonly checkout: Checkout;
}) {
  const m = useMessages();
  const { wrong, refresh } = useWrongBranch(project, checkout);
  if (wrong === null) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pb-2 text-xs text-warning-foreground">
      <p role="status" className="flex min-w-0 flex-1 basis-60 items-start gap-1.5">
        <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0 wrap-anywhere">{wrongBranchText(wrong, m)}</span>
      </p>
      <PutBackButton project={project} checkout={checkout} onDone={refresh} />
    </div>
  );
}

/** The Project's folder on the computer where its new threads start by default. */
function useWrongBranchHere(project: ProjectEntry) {
  const checkout = defaultCheckout(useCheckouts(project), usePrimaryEnvironmentId(), [project]);
  return useWrongBranch(project, checkout).wrong;
}

/** The same in a few words, for a list of Projects: null when nothing is wrong. */
export function useWrongBranchHint(project: ProjectEntry): string | null {
  const gt = useGT();
  const wrong = useWrongBranchHere(project);
  if (wrong === null) return null;
  return wrong.branch === null ? gt`on no branch` : gt`on ${{ branch: wrong.branch }}`;
}

/** A sign beside the Project's name wherever the app shows which Project is chosen. */
export function WrongBranchMark({ project }: { readonly project: ProjectEntry }) {
  const gt = useGT();
  const wrong = useWrongBranchHere(project);
  if (wrong === null) return null;
  const label =
    wrong.branch === null
      ? gt`Its folder is on no branch instead of ${{ expected: project.branch }}. Project settings can put it back.`
      : gt`Its folder is on ${{ branch: wrong.branch }} instead of ${{ expected: project.branch }}. Project settings can put it back.`;
  return (
    <SharedTooltipTrigger render={<span className="flex shrink-0" />} label={label}>
      <TriangleAlertIcon aria-label={label} className="size-3.5 text-warning-foreground" />
    </SharedTooltipTrigger>
  );
}
