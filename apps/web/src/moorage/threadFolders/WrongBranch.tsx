import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import {
  type MoorageMainFolder,
  MoorageMainFolderError,
} from "@t3tools/contracts/moorageThreadFolders";
import * as Schema from "effect/Schema";
import { TriangleAlertIcon } from "lucide-react";
import { type M, msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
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

const isMainFolderError = Schema.is(MoorageMainFolderError);

type Checkout = Pick<EnvironmentProject, "environmentId" | "id">;

interface WrongBranch extends MoorageMainFolder {
  /** Whether new threads get a folder of their own there, which starts from the right branch. */
  readonly threadsUnaffected: boolean;
}

/** What a Project's own folder is on when that is not the Project's branch, else null. */
function useWrongBranch(
  project: ProjectEntry,
  checkout: Checkout | undefined,
): { readonly wrong: WrongBranch | null; readonly refresh: () => void } {
  const environmentId = checkout?.environmentId ?? null;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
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
  if (checkout === undefined || data === null || data.branch === project.branch)
    return { wrong: null, refresh };
  const settings = config?.settings;
  const workspace =
    settings?.projectSettingsOverrides[checkout.id]?.defaultThreadEnvMode ??
    settings?.defaultThreadEnvMode;
  return { wrong: { ...data, threadsUnaffected: workspace === "worktree" }, refresh };
}

function refusalText(error: unknown, branch: string, m: M): string {
  if (!isMainFolderError(error))
    return thrownErrorMessage(error, m) ?? m(msg("An error occurred."));
  const { reason, detail } = error;
  switch (reason) {
    case "unsaved-files":
      return detail === ""
        ? m(msg("The computer could not check it for unsaved work."))
        : m(msg`These files are not committed: ${{ files: detail }}. Commit or remove them first.`);
    case "half-done":
      return m(msg("A merge or rebase in it is not finished. Finish or stop it first."));
    case "loose-commits":
      return m(msg("It has commits that are on no branch. Give them a branch first."));
    case "unreachable":
      return m(
        msg("The computer can't reach the repository's host. Check its network, then try again."),
      );
    case "branch-elsewhere":
      return m(msg`${{ branch }} is in use in another folder: ${{ folder: detail }}.`);
    case "agent-working":
    case "failed":
      return detail;
  }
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
        description: refusalText(squashAtomCommandFailure(result), branch, m),
      });
      return;
    }
    const { ownCommits } = result.value;
    toastManager.add({
      id,
      type: ownCommits > 0 ? "warning" : "success",
      title: gt`${{ name }} is back on ${{ branch }}`,
      ...(ownCommits > 0
        ? {
            description: gt`${plural({ count: ownCommits }, { one: part`It has 1 commit that was never pushed, so the newest version was not added.`, other: part`It has ${{ count: ownCommits }} commits that were never pushed, so the newest version was not added.` })}`,
          }
        : {}),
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
  const gt = useGT();
  const { wrong, refresh } = useWrongBranch(project, checkout);
  if (wrong === null) return null;
  const behind = wrong.behind ?? 0;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pb-2 text-xs text-warning-foreground">
      <p role="status" className="flex min-w-0 flex-1 basis-60 items-start gap-1.5">
        <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0 wrap-anywhere">
          {wrong.branch === null
            ? gt`On no branch instead of ${{ expected: project.branch }}.`
            : gt`On ${{ branch: wrong.branch }} instead of ${{ expected: project.branch }}.`}{" "}
          {behind > 0
            ? gt`${plural({ count: behind }, { one: part`1 commit behind.`, other: part`${{ count: behind }} commits behind.` })}`
            : null}{" "}
          {wrong.threadsUnaffected ? gt`New threads are not affected.` : null}
        </span>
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
