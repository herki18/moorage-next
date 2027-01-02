import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  codeFolderOf,
  codeFolderPatchForHostFolders,
  codeFolderPatchForPath,
  codeFolderRefusalText,
} from "@t3tools/client-runtime/moorage-code-folder";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { T, useGT, useMessages } from "gt-react";
import { FolderIcon } from "lucide-react";
import { useState } from "react";

import { EnvironmentRow, EnvironmentTransportLabel } from "~/components/settings/EnvironmentRow";
import { SettingResetButton, useSettingsSearchTarget } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import type { EnvironmentPresentation } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { MainServerMark } from "../products/MainServerMark";
import { CodeFolderPickerDialog } from "./CodeFolderPickerDialog";

/** The map shows a computer's code folder only once it is opened, so search lands on the map. */
export function codeFolderSearchInMap(mapTargetId: string): Readonly<Record<string, string>> {
  return { "add-project-starts-in": mapTargetId, "ghq-clone-layout": mapTargetId };
}

export function CodeFolderRow({
  environment,
  searchTarget = false,
}: {
  readonly environment: EnvironmentPresentation;
  /** Where settings search lands; one row on the page carries it. */
  readonly searchTarget?: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const folderTargetId = searchTarget ? searchableSetting("add-project-starts-in").id : undefined;
  const hostFoldersTargetId = searchTarget ? searchableSetting("ghq-clone-layout").id : undefined;
  const folderTargetRef = useSettingsSearchTarget<HTMLDivElement>(folderTargetId);
  const hostFoldersTargetRef = useSettingsSearchTarget<HTMLDivElement>(hostFoldersTargetId);
  const m = useMessages();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);

  const isConnected =
    environment.connection.phase === "connected" && environment.serverConfig !== null;
  const codeFolder = codeFolderOf(environment.serverConfig?.settings);
  const canWrite = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const policy = environment.serverConfig?.managedPolicy;
  const folderManaged =
    policy !== undefined && isManagedSettingPath(policy, "addProjectBaseDirectory");
  const hostFoldersManaged = policy !== undefined && isManagedSettingPath(policy, "ghqCloneLayout");
  const persistServer = useAtomCommand(serverEnvironment.updateSettings, {
    label: "code folder update",
    reportFailure: false,
  });

  const applyPatch = async (patch: {
    readonly addProjectBaseDirectory?: string;
    readonly ghqCloneLayout?: boolean;
  }) => {
    if (isUpdating || !isConnected) return;
    if (!readEnvironmentScope(environment.environmentId, AuthSettingsWriteScope)) {
      setInlineError(
        gt`This connection lacks permission to change settings on ${{ environment: environment.label }}.`,
      );
      return;
    }
    setIsUpdating(true);
    setInlineError(null);
    const result = await persistServer({
      environmentId: environment.environmentId,
      input: { patch },
    });
    setIsUpdating(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setInlineError(
        codeFolderRefusalText(failure, m) ??
          (failure instanceof Error ? thrownErrorMessage(failure, m) : null) ??
          gt`Could not save code folder.`,
      );
    }
  };

  return (
    <div
      id={folderTargetId}
      ref={folderTargetRef}
      tabIndex={folderTargetId ? -1 : undefined}
      className="border-t border-border/40 bg-muted/15 px-3 py-2.5 text-xs sm:px-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FolderIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-medium text-foreground">
            <T>Code folder</T>
          </span>
          <span
            className="min-w-0 truncate font-mono text-muted-foreground"
            dir={textDirection(codeFolder.folder)}
          >
            {codeFolder.folder}
          </span>
          {codeFolder.isDefault ? (
            <Badge variant="secondary" size="sm">
              <T>Default</T>
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {!codeFolder.isDefault && isConnected && canWrite && !folderManaged ? (
            <SettingResetButton
              ariaLabel={gt`Reset code folder to default for ${{ environment: environment.label }}`}
              onClick={() => void applyPatch(codeFolderPatchForPath(codeFolder, ""))}
            />
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!isConnected || !canWrite || folderManaged || isUpdating}
            onClick={() => {
              setInlineError(null);
              setPickerOpen(true);
            }}
          >
            <T>Choose…</T>
          </Button>
        </div>
      </div>

      <div
        id={hostFoldersTargetId}
        ref={hostFoldersTargetRef}
        tabIndex={hostFoldersTargetId ? -1 : undefined}
        className="mt-2 flex items-center justify-between gap-3"
      >
        <div className="min-w-0">
          <span className="font-medium text-foreground">
            <T>Host folders</T>
          </span>{" "}
          <span className="text-muted-foreground">
            {gt`Clone into ${{ pattern: "host/owner/name" }} folders.`}
          </span>
        </div>
        <Switch
          checked={codeFolder.hostFolders}
          disabled={!isConnected || !canWrite || hostFoldersManaged || isUpdating}
          aria-label={gt`Clone into host folders for ${{ environment: environment.label }}`}
          onCheckedChange={(checked) =>
            void applyPatch(codeFolderPatchForHostFolders(codeFolder, Boolean(checked)))
          }
        />
      </div>

      {!isConnected ? (
        <p className="mt-1.5 text-muted-foreground">
          <T>Connect to change this computer's code folder.</T>
        </p>
      ) : null}

      {inlineError ? (
        <p role="alert" className="mt-1.5 text-destructive">
          {inlineError}
        </p>
      ) : null}

      {pickerOpen ? (
        <CodeFolderPickerDialog
          environment={environment}
          open={pickerOpen}
          onOpenChange={setPickerOpen}
        />
      ) : null}
    </div>
  );
}

export function PrimaryEnvironmentCodeFolderRow({
  environment,
  searchTarget,
}: {
  readonly environment: EnvironmentPresentation;
  readonly searchTarget: boolean;
}) {
  const m = useMessages();
  return (
    <div>
      <EnvironmentRow
        kind={resolveEnvironmentMachineKind(environment.serverConfig)}
        label={environment.label}
        below={<MainServerMark environmentId={environment.environmentId} className="text-xs" />}
        subtitle={
          <>
            <EnvironmentTransportLabel environment={environment} />
            {" · "}
            {connectionStatusTitle(environment.connection, m)}
            {environment.serverConfig
              ? ` · ${environment.serverConfig.environment.serverVersion}`
              : ""}
          </>
        }
      />
      <CodeFolderRow environment={environment} searchTarget={searchTarget} />
    </div>
  );
}
