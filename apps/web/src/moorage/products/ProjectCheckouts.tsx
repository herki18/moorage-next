import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { resolveEnvironmentMachineKind, type EnvironmentId } from "@t3tools/contracts";
import { T, part, plural, useGT } from "gt-react";
import { useState } from "react";

import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { settingsScopeEnvironmentLabel } from "~/components/settings/settingsScopeAxis";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { readLocalApi } from "~/localApi";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import type { ProjectEntry } from "./data";
import { FirstStartDialog } from "./FirstStartDialog";
import { checkoutsOf, isForgotten } from "./scope";
import {
  bringBackCheckout,
  chooseDefaultCheckout,
  forgetCheckout,
  useMayChangeProducts,
} from "./store";

const NAMED_THREADS = 5;

function Folder({ path }: { readonly path: string }) {
  return (
    <SharedTooltipTrigger
      render={<span className="block min-w-0 truncate font-mono text-xs" dir="ltr" />}
      label={path}
    >
      {path}
    </SharedTooltipTrigger>
  );
}

/**
 * Each connected computer with its checkouts of the Project: which one new threads start in, a
 * way to choose another, to forget one, and to bring a forgotten one back.
 */
export function ProjectCheckouts({ project }: { readonly project: ProjectEntry }) {
  const gt = useGT();
  const mayChange = useMayChangeProducts();
  const { environments } = useEnvironments();
  const folders = useProjects();
  const threads = useQuietThreadShells();
  const [gettingCode, setGettingCode] = useState<EnvironmentId | null>(null);
  const computers = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const listed = checkoutsOf([project], folders);

  const refusedToast = (title: string, refused: string | null) => {
    if (refused !== null) toastManager.add({ type: "error", title, description: refused });
  };

  const forget = async (checkout: EnvironmentProject, computer: string) => {
    const api = readLocalApi();
    if (!api) return;
    // Threads are named before anything happens: they stay, but leave this Project's views.
    const own = threads.filter(
      (thread) =>
        thread.environmentId === checkout.environmentId && thread.projectId === checkout.id,
    );
    const titles = own
      .slice(0, NAMED_THREADS)
      .map((thread) => `“${thread.title}”`)
      .join(", ");
    const more = own.length - NAMED_THREADS;
    const count = own.length;
    const named = more > 0 ? gt`${{ titles }} and ${{ more }} more` : titles;
    const message = [
      gt`Remove ${{ folder: checkout.workspaceRoot }} from ${{ project: project.name }}?`,
      gt`Its folder and files stay on ${{ computer }}. Get the code's Use it on the same folder brings it back.`,
      ...(count === 0
        ? []
        : [
            gt`${plural({ count }, { one: part`Its thread stays too, under All instead of this project: ${{ named }}.`, other: part`Its ${{ count }} threads stay too, under All instead of this project: ${{ named }}.` })}`,
          ]),
    ];
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(message.join("\n"), { variant: "destructive" }),
    );
    if (!(confirmed._tag === "Success" && confirmed.value)) return;
    refusedToast(
      gt`The checkout was not removed`,
      await forgetCheckout(project.slug, {
        environmentId: checkout.environmentId,
        projectId: checkout.id,
      }),
    );
  };

  return (
    <>
      {computers.map((computer) => {
        const name = settingsScopeEnvironmentLabel(computer, computers);
        const here = folders.filter((folder) => folder.environmentId === computer.environmentId);
        const kept = project.defaultCheckouts?.find(
          (entry) => entry.environmentId === computer.environmentId,
        );
        // A checkout still cloning has no repository yet, so it is known by the default kept for it.
        const checkouts = here.filter(
          (folder) =>
            listed.includes(folder) ||
            (kept?.projectId === folder.id && !isForgotten([project], folder)),
        );
        const forgotten = here.filter((folder) => isForgotten([project], folder));
        const isDefault = (folder: EnvironmentProject) => kept?.projectId === folder.id;
        return (
          <SettingsSection
            key={computer.environmentId}
            title={name}
            icon={
              <EnvironmentMachineIcon
                aria-hidden
                kind={resolveEnvironmentMachineKind(computer.serverConfig)}
                className="size-4 shrink-0 text-muted-foreground"
              />
            }
            description={
              checkouts.length > 0 && !checkouts.some(isDefault)
                ? gt`No default here. Choose the checkout new threads start in.`
                : undefined
            }
          >
            {checkouts.length === 0 ? (
              <SettingsRow
                title={gt`No code here yet`}
                control={
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!mayChange}
                    onClick={() => setGettingCode(computer.environmentId)}
                  >
                    <T>Get the code</T>
                  </Button>
                }
              />
            ) : null}
            {checkouts.map((checkout) => (
              <SettingsRow
                key={checkout.id}
                title={<Folder path={checkout.workspaceRoot} />}
                status={
                  isDefault(checkout) ? (
                    <Badge variant="secondary" size="sm">
                      <T context="the checkout new threads start in">Default</T>
                    </Badge>
                  ) : undefined
                }
                control={
                  <div className="flex shrink-0 gap-2">
                    {isDefault(checkout) ? null : (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!mayChange}
                        onClick={async () =>
                          refusedToast(
                            gt`The default was not changed`,
                            await chooseDefaultCheckout(project.slug, {
                              environmentId: checkout.environmentId,
                              projectId: checkout.id,
                              workspaceRoot: checkout.workspaceRoot,
                            }),
                          )
                        }
                      >
                        <T>Make default</T>
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      disabled={!mayChange}
                      onClick={() => void forget(checkout, name)}
                    >
                      <T context="verb, forgets a checkout and keeps its folder">Remove</T>
                    </Button>
                  </div>
                }
              />
            ))}
            {forgotten.map((checkout) => (
              <SettingsRow
                key={checkout.id}
                className="text-muted-foreground"
                title={<Folder path={checkout.workspaceRoot} />}
                description={gt`Removed from this project. The folder and its threads are still there.`}
                control={
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!mayChange}
                    onClick={async () =>
                      refusedToast(
                        gt`The checkout was not brought back`,
                        await bringBackCheckout(project.slug, {
                          environmentId: checkout.environmentId,
                          projectId: checkout.id,
                        }),
                      )
                    }
                  >
                    <T>Bring back</T>
                  </Button>
                }
              />
            ))}
          </SettingsSection>
        );
      })}
      {gettingCode === null ? null : (
        <FirstStartDialog
          projects={[project]}
          computer={gettingCode}
          open
          onOpenChange={(open) => (open ? undefined : setGettingCode(null))}
        />
      )}
    </>
  );
}
