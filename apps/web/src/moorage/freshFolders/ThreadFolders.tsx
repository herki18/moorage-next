import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  runAtomCommand,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { LocalApi } from "@t3tools/contracts/ipc";
import type { MoorageFreshFolder } from "@t3tools/contracts/moorageFreshFolders";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, part, plural, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { readLocalApi } from "~/localApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useThreadShell } from "~/state/entities";
import { vcsEnvironment } from "~/state/vcs";
import { buildThreadRouteParams } from "~/threadRoutes";
import {
  couldNotCheck,
  freshFolderDeleteQuestion,
  freshFoldersEnvironment,
  inspectFolder,
} from "./freshFolders";

function FolderRow({
  environmentId,
  workspaceRoot,
  folder,
  onDeleted,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly folder: MoorageFreshFolder;
  readonly onDeleted: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const threadRef =
    folder.threadId === null ? null : scopeThreadRef(environmentId, folder.threadId);
  const thread = useThreadShell(threadRef);
  const title =
    thread?.title ??
    (folder.threadId === null
      ? gt`Thread deleted`
      : folder.archived
        ? gt`Archived thread`
        : gt`Thread`);
  const canDelete = useAtomValue(vcsEnvironment.removeWorktree.permissionAtom(environmentId));
  const [deleting, setDeleting] = useState(false);
  const count = folder.unpushedCommits ?? 0;
  const stashes = folder.stashes ?? 0;
  const worktrees = folder.worktrees ?? 0;
  const state = [
    ...(folder.archived ? [gt`Archived`] : []),
    ...(folder.localChanges === true ? [gt`Changes not committed`] : []),
    ...(count > 0
      ? [
          gt`${plural({ count }, { one: part`1 commit not pushed`, other: part`${{ count }} commits not pushed` })}`,
        ]
      : []),
    ...(folder.halfDone === true ? [gt`Merge or rebase not finished`] : []),
    ...(folder.submoduleWork === true ? [gt`Work in a submodule`] : []),
    ...(stashes > 0
      ? [
          gt`${plural({ count: stashes }, { one: part`1 stashed change`, other: part`${{ count: stashes }} stashed changes` })}`,
        ]
      : []),
    ...(worktrees > 0
      ? [
          gt`${plural({ count: worktrees }, { one: part`1 other worktree needs it`, other: part`${{ count: worktrees }} other worktrees need it` })}`,
        ]
      : []),
    couldNotCheck(folder)
      ? gt`Could not check for unsaved work`
      : count > 0 ||
          stashes > 0 ||
          worktrees > 0 ||
          folder.localChanges ||
          folder.halfDone ||
          folder.submoduleWork
        ? null
        : folder.merged
          ? gt`Merged`
          : gt`Everything pushed`,
  ].filter((part) => part !== null);

  const remove = async () => {
    const api = readLocalApi();
    if (!api || deleting) return;
    setDeleting(true);
    await confirmAndRemove(api).finally(() => setDeleting(false));
  };

  const confirmAndRemove = async (api: LocalApi) => {
    // What the page showed may be stale: ask again what the folder holds and who works in it.
    const inspection = await inspectFolder(environmentId, folder.path);
    // Without an answer nobody can tell whether an agent is working there.
    if (inspection === null || !inspection.freshFolder) {
      toastManager.add({
        type: "error",
        title: gt`The folder was not deleted`,
        description: gt`Could not check which threads use this folder. Try again.`,
      });
      // It is gone or no longer a fresh folder: show the list as it is now.
      if (inspection !== null) onDeleted();
      return;
    }
    const working = inspection.threads.find((user) => user.working);
    if (working) {
      toastManager.add({
        type: "error",
        title: gt`The folder was not deleted`,
        description: gt`${{ title: working.title }} is working in this folder. Delete it when the agent is done.`,
      });
      return;
    }
    const question = freshFolderDeleteQuestion(folder.path, inspection, m);
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(question.message, {
        variant: "destructive",
        confirmLabel: question.confirmLabel,
        cancelLabel: question.cancelLabel,
      }),
    );
    if (!(confirmed._tag === "Success" && confirmed.value)) return;
    // The question can stay open for long. It was only about what it named.
    const latest = await inspectFolder(environmentId, folder.path);
    if (
      latest === null ||
      latest.threads.some((user) => user.working) ||
      freshFolderDeleteQuestion(folder.path, latest, m).message !== question.message
    ) {
      toastManager.add({
        type: "error",
        title: gt`The folder was not deleted`,
        description: gt`It changed while the question was open. Look at it again and delete it then.`,
      });
      onDeleted();
      return;
    }
    const removed = await runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.removeWorktree,
      { environmentId, input: { cwd: workspaceRoot, path: folder.path, force: true } },
      { reportFailure: false, reportDefect: false },
    );
    if (removed._tag === "Failure") {
      const error = squashAtomCommandFailure(removed);
      toastManager.add({
        type: "error",
        title: gt`The folder was not deleted`,
        description:
          error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : undefined,
      });
    }
    onDeleted();
  };

  return (
    <SettingsRow
      title={
        <SharedTooltipTrigger
          render={<span className="block min-w-0 truncate font-mono text-xs" dir="ltr" />}
          label={folder.path}
        >
          {folder.path}
        </SharedTooltipTrigger>
      }
      description={`${title} · ${state.join(" · ")}`}
      control={
        <div className="flex shrink-0 gap-2">
          {threadRef !== null && thread !== null ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(threadRef),
                })
              }
            >
              <T>Open thread</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={!canDelete || deleting}
            onClick={() => void remove()}
          >
            <T context="verb, deletes a thread's folder from disk">Delete</T>
          </Button>
        </div>
      }
    />
  );
}

/**
 * Settings → Products → a Project: the fresh folders a computer made for the threads of one of
 * its checkouts, with what each holds, and a way to open its thread or delete it.
 */
export function ThreadFolders({
  environmentId,
  computer,
  projectId,
  workspaceRoot,
}: {
  readonly environmentId: EnvironmentId;
  readonly computer: string;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
}) {
  const gt = useGT();
  const atom = freshFoldersEnvironment.list({ environmentId, input: { projectId } });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const folders = Option.getOrNull(AsyncResult.value(result))?.folders ?? [];
  if (folders.length === 0) return null;
  const count = folders.length;
  return (
    <SettingsSection
      title={gt`Thread folders on ${{ computer }}`}
      description={gt`${plural({ count }, { one: part`1 folder`, other: part`${{ count }} folders` })}`}
    >
      {folders.map((folder) => (
        <FolderRow
          key={folder.path}
          environmentId={environmentId}
          workspaceRoot={workspaceRoot}
          folder={folder}
          onDeleted={refresh}
        />
      ))}
    </SettingsSection>
  );
}
