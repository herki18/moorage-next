import { ComposerSelectControl } from "./chat/ComposerControl";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { FolderGit2Icon, FolderGitIcon, FolderIcon } from "lucide-react";
import { memo, type MouseEvent as ReactMouseEvent } from "react";
import { T, useGT, useMessages } from "gt-react";

import {
  resolveCurrentWorkspaceLabel,
  resolveEnvModeLabel,
  resolveLockedWorkspaceLabel,
  type EnvMode,
} from "./BranchToolbar.logic";
import { useComposerMenuProps } from "./chat/composerEventScope";
import { PreviousWorktreeItemContent } from "./PreviousWorktreeItemContent";
import { ContinueInSelectItems } from "~/moorage/freshFolders/ContinueInItems";
import {
  chosenSeedOf,
  type ContinueInSeed,
  continueInSeedOf,
  continueInValue,
  freshFolderLabel,
} from "~/moorage/freshFolders/freshFolders";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectValue,
} from "./ui/select";
import { useAtomValue } from "@effect/atom-react";
import { shortcutLabelForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

const PREVIOUS_WORKTREE_SELECT_VALUE = "previous-worktree";

interface BranchToolbarEnvModeSelectorProps {
  forceNewWorktree?: boolean;
  envLocked: boolean;
  effectiveEnvMode: EnvMode;
  activeWorktreePath: string | null;
  onEnvModeChange: (mode: EnvMode) => void;
  previousWorktreeLabel?: string | null;
  previousWorktreeBranch?: string | null;
  onUsePreviousWorktree?: () => void;
  freshFolders?: boolean;
  continueIn?: ReadonlyArray<ContinueInSeed>;
  onContinueIn?: (seed: ContinueInSeed) => void;
}

export const BranchToolbarEnvModeSelector = memo(function BranchToolbarEnvModeSelector({
  forceNewWorktree = false,
  envLocked,
  effectiveEnvMode,
  activeWorktreePath,
  onEnvModeChange,
  previousWorktreeLabel,
  previousWorktreeBranch = null,
  onUsePreviousWorktree,
  freshFolders = false,
  continueIn = [],
  onContinueIn,
}: BranchToolbarEnvModeSelectorProps) {
  const gt = useGT();
  const m = useMessages();
  const composerFloatingLayerProps = useComposerMenuProps();
  const shortcutLabel = shortcutLabelForCommand(
    useAtomValue(primaryServerKeybindingsAtom),
    "composer.workspace",
  );
  // Moorage Next: a folder picked under Continue in is its own choice, so the others stay as they are.
  const chosenSeed = freshFolders ? chosenSeedOf(continueIn, activeWorktreePath) : null;
  const currentWorktreePath = chosenSeed === null ? activeWorktreePath : null;
  const showPreviousWorktree =
    !freshFolders && Boolean(previousWorktreeLabel && onUsePreviousWorktree);
  const worktreeLabel = freshFolders ? freshFolderLabel(m) : resolveEnvModeLabel("worktree", m);
  const worktreeEntry = { value: "worktree", label: worktreeLabel };
  const envModeItems = [
    ...(freshFolders ? [worktreeEntry] : []),
    {
      value: "local",
      label: resolveCurrentWorkspaceLabel(currentWorktreePath, m),
    },
    ...(freshFolders ? [] : [worktreeEntry]),
    ...(showPreviousWorktree && previousWorktreeLabel
      ? [{ value: PREVIOUS_WORKTREE_SELECT_VALUE, label: previousWorktreeLabel }]
      : []),
    ...(freshFolders
      ? continueIn.map((seed) => ({ value: continueInValue(seed), label: seed.title }))
      : []),
  ];

  const worktreeItem = (
    <SelectItem value="worktree">
      <span className="inline-flex items-center gap-1.5">
        <FolderGit2Icon className="size-3" />
        {worktreeLabel}
      </span>
    </SelectItem>
  );

  const stopContextMenuMouseDown = (event: ReactMouseEvent) => {
    if (event.button !== 0 || event.ctrlKey) {
      event.stopPropagation();
    }
  };

  if (envLocked || forceNewWorktree) {
    const lockedRow = (
      <span
        className="inline-flex h-7 min-w-0 items-center gap-1.5 border border-transparent px-1.75 font-normal text-muted-foreground/70 text-sm sm:h-6 sm:text-xs"
        data-composer-context-control
      >
        {activeWorktreePath ? (
          <FolderGitIcon className="size-3" />
        ) : effectiveEnvMode === "worktree" ? (
          <FolderGit2Icon className="size-3" />
        ) : (
          <FolderIcon className="size-3" />
        )}
        <ComposerContextLabel>
          <bdi dir="ltr">
            {forceNewWorktree
              ? worktreeLabel
              : resolveLockedWorkspaceLabel(activeWorktreePath, effectiveEnvMode, m)}
          </bdi>
        </ComposerContextLabel>
      </span>
    );

    return (
      <SharedTooltipTrigger
        render={lockedRow}
        label={
          forceNewWorktree ? (
            gt`Each model starts in its own worktree.`
          ) : activeWorktreePath ? (
            <bdi dir="ltr">{activeWorktreePath}</bdi>
          ) : (
            resolveLockedWorkspaceLabel(activeWorktreePath, effectiveEnvMode, m)
          )
        }
      />
    );
  }

  return (
    <Select
      modal={false}
      value={chosenSeed === null ? effectiveEnvMode : continueInValue(chosenSeed)}
      onValueChange={(value: string | null) => {
        if (value === PREVIOUS_WORKTREE_SELECT_VALUE) {
          onUsePreviousWorktree?.();
          return;
        }
        const seed = value === null ? null : continueInSeedOf(value, continueIn);
        if (seed) {
          onContinueIn?.(seed);
          return;
        }
        onEnvModeChange(value as EnvMode);
      }}
      items={envModeItems}
    >
      <SharedTooltipTrigger
        render={
          <ComposerSelectControl
            size="xs"
            className="min-w-0 shrink"
            aria-label={gt`Workspace`}
            data-composer-shortcut="composer.workspace"
            data-composer-context-control
            onMouseDownCapture={stopContextMenuMouseDown}
          />
        }
        label={
          <>
            {chosenSeed?.title ??
              (effectiveEnvMode === "worktree"
                ? worktreeLabel
                : resolveCurrentWorkspaceLabel(activeWorktreePath, m))}
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        {effectiveEnvMode === "worktree" ? (
          <FolderGit2Icon className="size-3" />
        ) : activeWorktreePath ? (
          <FolderGitIcon className="size-3" />
        ) : (
          <FolderIcon className="size-3" />
        )}
        <ComposerContextLabel>
          <SelectValue />
        </ComposerContextLabel>
      </SharedTooltipTrigger>
      <SelectPopup
        alignItemWithTrigger={false}
        {...composerFloatingLayerProps}
        className={
          showPreviousWorktree || (freshFolders && continueIn.length > 0)
            ? "w-[min(21rem,calc(100vw-2rem))]"
            : undefined
        }
      >
        <SelectGroup>
          <SelectGroupLabel>
            <T>Workspace</T>
          </SelectGroupLabel>
          {freshFolders ? worktreeItem : null}
          <SelectItem value="local">
            <span className="inline-flex items-center gap-1.5">
              {currentWorktreePath ? (
                <FolderGitIcon className="size-3" />
              ) : (
                <FolderIcon className="size-3" />
              )}
              {resolveCurrentWorkspaceLabel(currentWorktreePath, m)}
            </span>
          </SelectItem>
          {freshFolders ? null : worktreeItem}
          {showPreviousWorktree && previousWorktreeLabel ? (
            <SelectItem value={PREVIOUS_WORKTREE_SELECT_VALUE}>
              <PreviousWorktreeItemContent branch={previousWorktreeBranch} />
            </SelectItem>
          ) : null}
          {freshFolders ? <ContinueInSelectItems seeds={continueIn} /> : null}
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
});
