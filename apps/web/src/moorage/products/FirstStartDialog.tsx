import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { projectCloneProgressSummary } from "@t3tools/client-runtime/contract-labels";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { codeFolderDestination, codeFolderOf } from "@t3tools/client-runtime/moorage-code-folder";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { CheckoutFailure } from "@t3tools/contracts/moorageCheckout";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { expandHomePath } from "@t3tools/shared/fileLinks";
import { normalizeProjectPathForComparison, resolvePastedPath } from "@t3tools/shared/path";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT, useMessages } from "gt-react";
import { CircleAlertIcon } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";

import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { settingsScopeEnvironmentLabel } from "~/components/settings/settingsScopeAxis";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { useRemoveClonedProject } from "~/hooks/useRemoveClonedProject";
import { cn, newProjectId } from "~/lib/utils";
import { readProjects, useProject } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import {
  holdProjectCloneToasts,
  silenceProjectCloneToasts,
  unsilenceProjectCloneToasts,
  useProjectClone,
} from "~/state/projectClones";
import { projectEnvironment } from "~/state/projects";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { useAtomCommand } from "~/state/use-atom-command";
import { STATUS_LOOK } from "../shared/look";
import { CrumbIcon } from "./Crumbs";
import type { ProjectEntry } from "./data";
import { adoptCheckout, claimDefault, type OpenThread, projectClone } from "./firstStart";
import { chooseScope } from "./scope";
import { bringBackCheckout } from "./store";

/** Where the dialog is: what Start began, or why it was refused before any clone. */
type Run =
  | { readonly kind: "idle" }
  | { readonly kind: "starting" }
  | {
      readonly kind: "refused";
      readonly failure: CheckoutFailure | undefined;
      readonly detail: string | null;
    }
  | { readonly kind: "cloning"; readonly ref: ScopedProjectRef }
  /** An existing checkout in the folder, added as it is. */
  | { readonly kind: "adopted"; readonly ref: ScopedProjectRef };

function refusalOf(error: unknown): { failure: CheckoutFailure | undefined } {
  if (typeof error !== "object" || error === null || !("reason" in error)) {
    return { failure: undefined };
  }
  return { failure: error.reason as CheckoutFailure | undefined };
}

function Choice({
  label,
  value,
  disabled,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly options: ReadonlyArray<{
    readonly value: string;
    readonly label: string;
    readonly icon: ReactNode;
  }>;
  readonly onChange: (value: string) => void;
}) {
  const chosen = options.find((option) => option.value === value);
  return (
    <div className="flex min-w-0 flex-col gap-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => (next === null ? undefined : onChange(next))}
      >
        <SelectTrigger aria-label={label}>
          <SelectValue>
            <span className="flex min-w-0 items-center gap-2">
              {chosen?.icon}
              <span className="truncate">{chosen?.label}</span>
            </span>
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="start" alignItemWithTrigger={false}>
          {options.map((option) => (
            <SelectItem key={option.value} hideIndicator value={option.value}>
              <span className="flex min-w-0 items-center gap-2">
                {option.icon}
                <span className="truncate">{option.label}</span>
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

const DoneIcon = STATUS_LOOK.done.icon;

function Step({
  state,
  children,
}: {
  readonly state: "running" | "done" | "failed";
  readonly children: ReactNode;
}) {
  return (
    <div className="flex items-start gap-2 text-sm">
      <span className="flex h-5 shrink-0 items-center">
        {state === "running" ? (
          <Spinner size="md" tone="muted" />
        ) : state === "done" ? (
          <DoneIcon aria-hidden className={cn("size-4", STATUS_LOOK.done.text)} />
        ) : (
          <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 wrap-anywhere">{children}</div>
    </div>
  );
}

function Output({ lines }: { readonly lines: ReadonlyArray<string> }) {
  if (lines.length === 0) return null;
  return (
    <pre className="max-h-40 overflow-auto rounded-md bg-muted px-2 py-1.5 font-mono text-muted-foreground text-xs whitespace-pre-wrap">
      {lines.join("\n")}
    </pre>
  );
}

function Detail({ text }: { readonly text: string | null }) {
  if (!text) return null;
  return (
    <details className="text-muted-foreground text-xs">
      <summary className="cursor-pointer">
        <T>What Git said</T>
      </summary>
      <p className="mt-1 font-mono whitespace-pre-wrap">{text}</p>
    </details>
  );
}

function FailureText({ failure }: { readonly failure: CheckoutFailure | undefined }) {
  switch (failure) {
    case "no-access":
      return (
        <T>
          The computer has no access to this repository. Sign in on it with an account that can see
          the repository, then try again.
        </T>
      );
    case "unreachable":
      return (
        <T>The computer can't reach the repository's host. Check its network, then try again.</T>
      );
    case "no-space":
      return <T>There isn't enough room on the computer. Free up some space, then try again.</T>;
    case "destination-taken":
      return <T>Something is already in this folder. Choose another folder, then try again.</T>;
    case "existing-checkout":
      return (
        <T>This folder already holds a checkout of this repository. You can use it as it is.</T>
      );
    case undefined:
      return <T>The code could not be fetched.</T>;
  }
}

function SetupStep({ setup }: { readonly setup: NonNullable<ProjectCloneSnapshot["setup"]> }) {
  const command = <code className="font-mono text-xs">{setup.command}</code>;
  return (
    <Step
      state={setup.phase === "running" ? "running" : setup.phase === "done" ? "done" : "failed"}
    >
      <span>
        {setup.phase === "running" ? (
          <T>
            Running setup: <Var>{command}</Var>
          </T>
        ) : setup.phase === "done" ? (
          <T>
            Setup finished: <Var>{command}</Var>
          </T>
        ) : setup.phase === "cancelled" ? (
          <T>Setup was stopped. The code stays in place.</T>
        ) : setup.exitCode !== null ? (
          <T>
            Setup failed with exit code <Var>{setup.exitCode}</Var>. The code stays in place.
          </T>
        ) : (
          <T>Setup could not run. The code stays in place.</T>
        )}
      </span>
      <Output lines={setup.output} />
      {setup.error ? <p className="text-muted-foreground text-xs">{setup.error}</p> : null}
    </Step>
  );
}

/** The T3 Code project already in `folder` on the computer, such as a forgotten checkout. */
function projectInFolder(
  environmentId: EnvironmentId,
  folder: string,
  homeDirectory: string | undefined,
) {
  const path =
    homeDirectory !== undefined && /^~(?:$|[\\/])/.test(folder)
      ? (expandHomePath(folder, homeDirectory, homeDirectory) ?? folder)
      : folder;
  const key = normalizeProjectPathForComparison(path);
  return readProjects().find(
    (entry) =>
      entry.environmentId === environmentId &&
      normalizeProjectPathForComparison(entry.workspaceRoot) === key,
  );
}

export function FirstStartDialog({
  projects,
  computer: initialComputer,
  waiting,
  refusal,
  open,
  onOpenChange,
}: {
  /** More than one for a whole Product, to choose from. */
  readonly projects: ReadonlyArray<ProjectEntry>;
  /** The computer to get it onto; by default the primary one. */
  readonly computer?: EnvironmentId | undefined;
  /** A new thread that opens as soon as the code is on its way. */
  readonly waiting?: OpenThread | undefined;
  /** Why the code could not be got before this opened, as the computer said it. */
  readonly refusal?: unknown;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = useId();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const computers = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const [pickedComputer, setPickedComputer] = useState<string | null>(initialComputer ?? null);
  const computer =
    computers.find((entry) => entry.environmentId === pickedComputer) ??
    computers.find((entry) => entry.environmentId === primaryEnvironmentId) ??
    computers[0];
  const [picked, setPicked] = useState(projects[0]!.slug);
  const project = projects.find((entry) => entry.slug === picked) ?? projects[0]!;
  const [folderOverride, setFolderOverride] = useState<string | null>(null);
  const defaultFolder = computer
    ? (codeFolderDestination(codeFolderOf(computer.serverConfig?.settings), project.repository) ??
      "")
    : "";
  const folder = folderOverride ?? defaultFolder;
  const refusedWith = (error: unknown): Run => ({
    kind: "refused",
    ...refusalOf(error),
    detail: thrownErrorMessage(error, messages) ?? null,
  });
  const [run, setRun] = useState<Run>(() =>
    refusal === undefined ? { kind: "idle" } : refusedWith(refusal),
  );
  const [folderError, setFolderError] = useState(false);
  const closed = useRef(false);

  const startClone = useAtomCommand(sourceControlEnvironment.startProjectClone, {
    reportFailure: false,
  });
  const cancelClone = useAtomCommand(sourceControlEnvironment.cancelProjectClone, {
    reportFailure: false,
  });
  const retryClone = useAtomCommand(sourceControlEnvironment.retryProjectClone, {
    reportFailure: false,
  });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const removeClonedProject = useRemoveClonedProject();

  const ref = run.kind === "cloning" || run.kind === "adopted" ? run.ref : null;
  const clone = useProjectClone(run.kind === "cloning" ? run.ref : null);
  const checkout = useProject(ref);
  // The clone's entry goes away a while after it ends; by then the project knows its repository.
  const cloned =
    run.kind === "adopted" ||
    clone?.phase === "done" ||
    (clone === null && run.kind === "cloning" && checkout?.repositoryIdentity != null);
  const cloneEnded = clone?.phase === "failed" || clone?.phase === "cancelled";
  // The server forgets a finished clone after a while; a failed setup must still say so.
  const [lastSetup, setLastSetup] = useState<{
    readonly ref: ScopedProjectRef;
    readonly setup: NonNullable<ProjectCloneSnapshot["setup"]>;
  } | null>(null);
  if (run.kind === "cloning" && clone?.setup && clone.setup !== lastSetup?.setup) {
    setLastSetup({ ref: run.ref, setup: clone.setup });
  }
  const setup = clone
    ? clone.setup
    : run.kind === "cloning" && lastSetup?.ref === run.ref
      ? lastSetup.setup
      : undefined;
  const setupRunning = setup?.phase === "running";
  const locked = run.kind !== "idle" && run.kind !== "refused";

  const computerName = computer ? settingsScopeEnvironmentLabel(computer, computers) : null;
  const go = (to: () => Promise<void>) => {
    close();
    void to();
  };

  const start = async () => {
    if (!computer || run.kind === "starting") return;
    const destinationPath = folder.trim();
    if (destinationPath.length === 0) {
      setFolderError(true);
      return;
    }
    setRun({ kind: "starting" });
    const projectId = newProjectId();
    // The clone list can arrive before the start reply; the dialog shows its progress itself.
    const releaseToastHold = holdProjectCloneToasts(
      scopeProjectRef(computer.environmentId, projectId),
    );
    const result = await startClone({
      environmentId: computer.environmentId,
      input: {
        ...projectClone(project, computer.environmentId, {
          setupInCheckout: waiting === undefined,
        }),
        projectId,
        createdAt: new Date().toISOString(),
        destinationPath,
      },
    });
    if (result._tag === "Failure") {
      releaseToastHold();
      if (isAtomCommandInterrupted(result)) return setRun({ kind: "idle" });
      return setRun(refusedWith(squashAtomCommandFailure(result)));
    }
    void claimDefault(
      project,
      {
        environmentId: computer.environmentId,
        projectId: result.value.projectId,
        workspaceRoot: result.value.cwd,
      },
      true,
    );
    const started = scopeProjectRef(computer.environmentId, result.value.projectId);
    if (waiting) {
      releaseToastHold();
      // Its composer shows the clone, and the server keeps its first message until that is done.
      return go(async () => void (await waiting(started, { envMode: "worktree" })));
    }
    // The dialog shows its progress; once closed, the toasts take over.
    if (!closed.current) silenceProjectCloneToasts(started);
    releaseToastHold();
    setRun({ kind: "cloning", ref: started });
  };

  const adopted = (adoptedRef: ScopedProjectRef) =>
    waiting
      ? go(async () => void (await waiting(adoptedRef)))
      : setRun({ kind: "adopted", ref: adoptedRef });

  const adoptExisting = async () => {
    if (!computer) return;
    setRun({ kind: "starting" });
    // A forgotten checkout is still a T3 Code project there, with its threads: it comes back.
    const existing = projectInFolder(
      computer.environmentId,
      folder.trim(),
      computer.serverConfig?.homeDirectory,
    );
    if (existing) {
      const refused = await bringBackCheckout(project.slug, {
        environmentId: existing.environmentId,
        projectId: existing.id,
      });
      if (refused !== null) return setRun({ kind: "refused", failure: undefined, detail: refused });
      void claimDefault(
        project,
        {
          environmentId: existing.environmentId,
          projectId: existing.id,
          workspaceRoot: existing.workspaceRoot,
        },
        true,
      );
      await adoptCheckout(project, existing);
      return adopted(scopeProjectRef(existing.environmentId, existing.id));
    }
    const projectId = newProjectId();
    const result = await createProject({
      environmentId: computer.environmentId,
      input: {
        projectId,
        title: project.name,
        workspaceRoot: folder.trim(),
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      // Not `existing-checkout` again: that would hide why and offer "Use it" in a loop.
      return setRun({
        kind: "refused",
        failure: undefined,
        detail: thrownErrorMessage(error, messages) ?? null,
      });
    }
    void claimDefault(
      project,
      {
        environmentId: computer.environmentId,
        projectId,
        workspaceRoot: result.value.workspaceRoot,
      },
      true,
    );
    // Before a waiting thread opens, which runs the setup in its own worktree.
    await adoptCheckout(project, {
      environmentId: computer.environmentId,
      id: projectId,
      workspaceRoot: result.value.workspaceRoot,
      scripts: [],
    });
    adopted(scopeProjectRef(computer.environmentId, projectId));
  };

  const close = () => {
    closed.current = true;
    if (run.kind === "cloning") {
      unsilenceProjectCloneToasts(run.ref);
      // A clone that did not happen leaves an empty project behind; nobody asked for that.
      if (cloneEnded) void removeClonedProject(run.ref);
    }
    onOpenChange(false);
  };

  const footer = (() => {
    if (computerName === null) {
      return (
        <DialogAction size="sm" onClick={() => go(() => navigate({ to: "/settings/connections" }))}>
          <T>Open Environments</T>
        </DialogAction>
      );
    }
    if (cloned && !setupRunning) {
      return (
        <DialogAction
          size="sm"
          onClick={() =>
            go(() => {
              chooseScope(project.slug);
              return navigate({
                to: "/products/$projectSlug",
                params: { projectSlug: project.slug },
              });
            })
          }
        >
          <T>Open its Work</T>
        </DialogAction>
      );
    }
    if (run.kind === "cloning" && (clone?.phase === "running" || setupRunning)) {
      return (
        <DialogAction
          size="sm"
          variant="outline"
          onClick={() =>
            void cancelClone({
              environmentId: run.ref.environmentId,
              input: { projectId: run.ref.projectId },
            })
          }
        >
          {setupRunning ? <T>Stop setup</T> : <T context="verb, stops the clone">Cancel</T>}
        </DialogAction>
      );
    }
    if (run.kind === "cloning" && cloneEnded) {
      return (
        <DialogAction
          size="sm"
          onClick={() =>
            void retryClone({
              environmentId: run.ref.environmentId,
              input: { projectId: run.ref.projectId },
            })
          }
        >
          <T>Try again</T>
        </DialogAction>
      );
    }
    if (run.kind === "refused" && run.failure === "existing-checkout") {
      return (
        <DialogAction size="sm" onClick={() => void adoptExisting()}>
          <T context="verb, adds the existing folder">Use it</T>
        </DialogAction>
      );
    }
    // Not `disabled`, which would take the keyboard's focus away before the last button.
    return (
      <DialogAction
        size="sm"
        aria-disabled={locked}
        onClick={() => (locked ? undefined : void start())}
      >
        {run.kind === "refused" ? <T>Try again</T> : <T>Get the code</T>}
      </DialogAction>
    );
  })();

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>
              Get the code of <Var>{project.name}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            {computerName === null ? (
              <T>No computer is connected. Connect one first, then start again.</T>
            ) : (
              <T>
                It isn't on a connected computer yet. It is cloned on branch{" "}
                <Var>{project.branch}</Var>, then its setup runs.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        {computerName === null || !computer ? null : (
          <DialogPanel>
            {projects.length > 1 ? (
              <Choice
                label={gt`Project`}
                value={project.slug}
                disabled={locked}
                options={projects.map((entry) => ({
                  value: entry.slug,
                  label: entry.name,
                  icon: <CrumbIcon tone="project" />,
                }))}
                onChange={(next) => {
                  setPicked(next);
                  setFolderOverride(null);
                  setRun({ kind: "idle" });
                }}
              />
            ) : null}
            {computers.length > 1 ? (
              <Choice
                label={gt`Computer`}
                value={computer.environmentId}
                disabled={locked}
                options={computers.map((entry) => ({
                  value: entry.environmentId,
                  label: settingsScopeEnvironmentLabel(entry, computers),
                  icon: (
                    <EnvironmentMachineIcon
                      aria-hidden
                      kind={resolveEnvironmentMachineKind(entry.serverConfig)}
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                  ),
                }))}
                onChange={(next) => {
                  setPickedComputer(next);
                  setFolderOverride(null);
                  setRun({ kind: "idle" });
                }}
              />
            ) : null}
            <div className="flex flex-col gap-1.5 text-sm">
              <Label htmlFor={`${id}-folder`}>{gt`Folder on ${{ computer: computerName }}`}</Label>
              <Input
                id={`${id}-folder`}
                value={folder}
                disabled={locked}
                aria-invalid={folderError || undefined}
                onChange={(event) => {
                  setFolderOverride(resolvePastedPath(folder, event.target.value));
                  setFolderError(false);
                  if (run.kind === "refused") setRun({ kind: "idle" });
                }}
                spellCheck={false}
                autoComplete="off"
              />
              {folderError ? (
                <span className="text-destructive-foreground text-xs">
                  <T>Choose a folder first.</T>
                </span>
              ) : null}
            </div>
            {run.kind === "starting" ? (
              <Step state="running">
                <T>Starting…</T>
              </Step>
            ) : null}
            {run.kind === "refused" ? (
              <Step state="failed">
                <span>
                  <FailureText failure={run.failure} />
                </span>
                {run.failure === undefined ? <Detail text={run.detail} /> : null}
              </Step>
            ) : null}
            {run.kind === "adopted" ? (
              <Step state="done">
                <T>The folder is now this Project's code on this computer.</T>
              </Step>
            ) : null}
            {run.kind === "cloning" ? (
              cloned ? (
                <Step state="done">
                  <T>
                    The code is on <Var>{computerName}</Var>.
                  </T>
                </Step>
              ) : clone?.phase === "failed" ? (
                <Step state="failed">
                  <span>
                    <FailureText failure={clone.failure} />
                  </span>
                  <Detail text={clone.error} />
                </Step>
              ) : clone?.phase === "cancelled" ? (
                <Step state="failed">
                  <T>Cloning was cancelled.</T>
                </Step>
              ) : (
                <Step state="running">
                  <span>
                    <T>Cloning</T>
                  </span>
                  {clone ? (
                    <>
                      <div className="h-1 overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full bg-primary"
                          style={{ width: `${clone.percent ?? 0}%` }}
                        />
                      </div>
                      <span className="text-muted-foreground text-xs">
                        {projectCloneProgressSummary(clone, messages)}
                      </span>
                    </>
                  ) : null}
                </Step>
              )
            ) : null}
            {setup ? <SetupStep setup={setup} /> : null}
          </DialogPanel>
        )}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={close}>
            <T>Close</T>
          </Button>
          {footer}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
