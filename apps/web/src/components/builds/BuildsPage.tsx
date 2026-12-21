import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  formatBuildBytes,
  formatBuildDuration,
  formatBuildsControlError,
  partitionBuilds,
  splitBuildProjectAndSubpath,
} from "@t3tools/client-runtime/state/builds";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  ThreadId,
  type BuildItem,
  type BuildQueueMode,
  type BuildsMemoryInfo,
  type BuildsPageSnapshot,
  type EnvironmentId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, Var, part, plural, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  MessageSquareIcon,
  PauseIcon,
  PowerOffIcon,
  SquareIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import { Fragment, useEffect, useState } from "react";

import { buildsEnvironment } from "../../state/builds";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { BuildLogPanel } from "./BuildLogPanel";

const QUEUE_MODES: ReadonlyArray<BuildQueueMode> = ["running", "paused", "draining", "off"];

function isQueueMode(value: string | undefined): value is BuildQueueMode {
  return value !== undefined && QUEUE_MODES.includes(value as BuildQueueMode);
}

function isHungStopReason(why: string): boolean {
  return why.toLowerCase().includes("no output");
}

function BuildsRequester({
  environmentId,
  requester,
  compact = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly requester: string;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const isTerminal = requester === "you";
  const threadRef = isTerminal ? null : scopeThreadRef(environmentId, ThreadId.make(requester));
  const shell = useQuietThreadShell(threadRef);

  if (isTerminal) {
    if (compact) {
      return (
        <span className="inline-flex items-center gap-1.5 text-foreground">
          <T>You · terminal</T>
        </span>
      );
    }
    return (
      <div className="flex min-w-0 items-center gap-1.5">
        <TerminalIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate font-medium text-foreground">
          <T>You</T>
        </span>
        <Badge variant="secondary" size="sm">
          <T>terminal</T>
        </Badge>
      </div>
    );
  }

  const label = shell?.title.trim() || gt`a thread`;
  const modelLabel = shell?.modelSelection.model;
  const params = buildThreadRouteParams(threadRef!);

  if (compact) {
    return (
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Link
          to="/$environmentId/$threadId"
          params={params}
          className="max-w-52 truncate text-foreground hover:underline"
        >
          {label}
        </Link>
        {modelLabel ? <span className="truncate text-muted-foreground">· {modelLabel}</span> : null}
      </span>
    );
  }

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <MessageSquareIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <Link
        to="/$environmentId/$threadId"
        params={params}
        className="truncate font-medium text-foreground hover:underline"
      >
        {label}
      </Link>
      {modelLabel ? (
        <Badge variant="secondary" size="sm">
          {modelLabel}
        </Badge>
      ) : null}
    </div>
  );
}

function BuildsMemorySection({ memory }: { readonly memory: BuildsMemoryInfo }) {
  const total = memory.totalBytes;
  const available = memory.availableBytes;
  const keepFree = memory.keepFreeBytes ?? 0;
  const freeForBuilds = memory.freeForBuildsBytes;
  const buildsBytes = memory.buildsBytes;

  if (total === undefined || total <= 0 || available === undefined) {
    if (freeForBuilds === undefined) return null;
    return (
      <section className="space-y-2">
        <div className="flex items-baseline justify-between gap-4">
          <h2 className="text-sm font-medium text-foreground">
            <T>Memory</T>
          </h2>
          <span className="text-xs tabular-nums text-muted-foreground">
            <T>
              <Var>{formatBuildBytes(freeForBuilds)}</Var> free for builds
            </T>
          </span>
        </div>
      </section>
    );
  }

  const inUse = Math.max(0, total - available);
  const otherBytes = Math.max(0, inUse - buildsBytes);
  const buildsPct = Math.min(100, (buildsBytes / total) * 100);
  const otherPct = Math.min(100 - buildsPct, (otherBytes / total) * 100);

  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Memory</T>
        </h2>
        <span className="text-xs tabular-nums text-muted-foreground">
          {freeForBuilds !== undefined ? (
            <T>
              <Var>{formatBuildBytes(inUse)}</Var> of <Var>{formatBuildBytes(total)}</Var> in use ·{" "}
              <Var>{formatBuildBytes(freeForBuilds)}</Var> free for builds
            </T>
          ) : (
            <T>
              <Var>{formatBuildBytes(inUse)}</Var> of <Var>{formatBuildBytes(total)}</Var> in use
            </T>
          )}
        </span>
      </div>
      <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-foreground/8">
        {buildsPct > 0 ? (
          <span className="h-full bg-info" style={{ width: `${buildsPct.toFixed(2)}%` }} />
        ) : null}
        {otherPct > 0 ? (
          <span className="h-full bg-foreground/25" style={{ width: `${otherPct.toFixed(2)}%` }} />
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5 tabular-nums">
          <span aria-hidden className="size-2 rounded-full bg-info" />
          <T>
            Builds <Var>{formatBuildBytes(buildsBytes)}</Var>
          </T>
        </span>
        <span className="inline-flex items-center gap-1.5 tabular-nums">
          <span aria-hidden className="size-2 rounded-full bg-foreground/25" />
          <T>
            Everything else <Var>{formatBuildBytes(otherBytes)}</Var>
          </T>
        </span>
        <span className="inline-flex items-center gap-1.5 tabular-nums">
          <span aria-hidden className="size-2 rounded-full bg-foreground/10" />
          <T>
            Kept free <Var>{formatBuildBytes(keepFree)}</Var>
          </T>
        </span>
      </div>
    </section>
  );
}

function QueueModeBanner({
  page,
  runningCount,
  waitingCount,
  canControl,
  busy,
  onSaveReason,
  onResume,
}: {
  readonly page: BuildsPageSnapshot;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly canControl: boolean;
  readonly busy: boolean;
  readonly onSaveReason: (reason: string) => void;
  readonly onResume: () => void;
}) {
  const gt = useGT();
  const [draftReason, setDraftReason] = useState(page.reason ?? "");
  const [syncedReason, setSyncedReason] = useState(page.reason ?? "");

  if (syncedReason !== (page.reason ?? "")) {
    setSyncedReason(page.reason ?? "");
    setDraftReason(page.reason ?? "");
  }

  if (page.state !== "ok" || page.mode === null || page.mode === "running") {
    return null;
  }

  const mode = page.mode;
  const showReasonInput = canControl && (mode === "paused" || mode === "draining");
  const isDirty = draftReason.trim() !== (page.reason ?? "").trim();

  const title =
    mode === "paused" ? (
      <T>Paused. Running builds finish; nothing new starts.</T>
    ) : mode === "draining" ? (
      <T>
        Draining.{" "}
        <Var>
          {gt`${plural(
            { count: page.drainRemaining },
            {
              one: part`${{ count: page.drainRemaining }} build left`,
              other: part`${{ count: page.drainRemaining }} builds left`,
            },
          )}`}
        </Var>{" "}
        (<Var>{runningCount}</Var> building, <Var>{waitingCount}</Var> waiting), then the queue
        pauses.
      </T>
    ) : (
      <T>Off. Builds run straight away, without the queue.</T>
    );

  const description =
    mode === "off" ? (
      <T>Nothing waits and nothing is limited. Turn it on again to queue builds.</T>
    ) : mode === "draining" ? (
      <T>Builds asked for from now on wait. Whoever asked sees this once:</T>
    ) : (
      <T>Builds asked for now wait. Whoever asked sees this once:</T>
    );

  return (
    <Alert variant="warning" controlAlignment="first-line">
      {mode === "off" ? <PowerOffIcon aria-hidden /> : <PauseIcon aria-hidden />}
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <p>{description}</p>
        {showReasonInput ? (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              onSaveReason(draftReason);
            }}
          >
            <div className="min-w-0 flex-1">
              <Input
                size="compact"
                value={draftReason}
                placeholder={gt`Optional one-line reason shown to waiting builds…`}
                disabled={busy}
                onChange={(event) => setDraftReason(event.target.value)}
                onBlur={() => {
                  if (isDirty) onSaveReason(draftReason);
                }}
              />
            </div>
            {isDirty ? (
              <Button type="submit" size="xs" variant="outline" disabled={busy}>
                <T>Save</T>
              </Button>
            ) : null}
          </form>
        ) : page.reason ? (
          <p className="font-medium text-foreground">{page.reason}</p>
        ) : null}
        {!page.modeSaved ? (
          <p className="text-xs">
            <T>
              This mode could not be saved to disk and will reset if the build service restarts.
            </T>
          </p>
        ) : null}
      </AlertDescription>
      {canControl ? (
        <AlertAction>
          <Button size="xs" variant="outline" disabled={busy} onClick={onResume}>
            {mode === "off" ? <T>Turn on</T> : <T>Resume</T>}
          </Button>
        </AlertAction>
      ) : null}
    </Alert>
  );
}

function ActiveBuildRow({
  environmentId,
  build,
  nowMs,
  knownProjects,
  canControl,
  stopping,
  expanded,
  queuePosition,
  onToggleLog,
  onStop,
}: {
  readonly environmentId: EnvironmentId;
  readonly build: BuildItem;
  readonly nowMs: number;
  readonly knownProjects: ReadonlyArray<{ readonly cwd: string; readonly name: string }>;
  readonly canControl: boolean;
  readonly stopping: boolean;
  readonly expanded: boolean;
  readonly queuePosition?: number;
  readonly onToggleLog: () => void;
  readonly onStop: () => void;
}) {
  const gt = useGT();
  const isRunning = build.state === "building";
  const { projectName, subpath } = splitBuildProjectAndSubpath(build.cwd, knownProjects);
  const elapsedMs = isRunning
    ? Math.max(0, nowMs - (build.startedAt ?? build.askedAt))
    : Math.max(0, nowMs - build.askedAt);
  const followers = build.callerCount ?? 0;

  return (
    <div className="border-b py-3 last:border-b-0">
      <div className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-x-2.5 gap-y-1">
        <span className="mt-1 flex size-4 items-center justify-center" aria-hidden>
          {isRunning ? (
            <span className="size-2.5 rounded-full bg-info" />
          ) : (
            <span className="size-2.5 rounded-full border-2 border-warning" />
          )}
        </span>
        <div className="min-w-0">
          <BuildsRequester environmentId={environmentId} requester={build.requester} />
        </div>
        <div className="flex shrink-0 items-center gap-2.5 text-xs tabular-nums text-muted-foreground">
          {isRunning ? (
            <span>{formatBuildDuration(elapsedMs)}</span>
          ) : (
            <span>
              <T>
                waited <Var>{formatBuildDuration(elapsedMs)}</Var>
              </T>
            </span>
          )}
          {isRunning && build.currentMemoryBytes !== undefined ? (
            <span>{formatBuildBytes(build.currentMemoryBytes)}</span>
          ) : !isRunning && build.estimateBytes !== undefined ? (
            <span>
              <T>
                needs ~<Var>{formatBuildBytes(build.estimateBytes)}</Var>
              </T>
            </span>
          ) : null}
          {canControl ? (
            <Button size="xs" variant="destructive-outline" disabled={stopping} onClick={onStop}>
              {isRunning ? (
                <>
                  <SquareIcon aria-hidden />
                  <T>Stop</T>
                </>
              ) : (
                <>
                  <XIcon aria-hidden />
                  <T>Remove</T>
                </>
              )}
            </Button>
          ) : null}
        </div>
        <div className="col-start-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span>{projectName}</span>
          <span aria-hidden>·</span>
          <span className="font-mono text-foreground/90">{build.command}</span>
          {subpath ? (
            <>
              <span aria-hidden>·</span>
              <span className="font-mono">{subpath}</span>
            </>
          ) : null}
        </div>
        <div className="col-span-2 col-start-2 flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 text-xs text-muted-foreground">
          {isRunning || build.logBytes > 0 ? (
            <Button
              size="micro"
              variant="ghost-muted"
              aria-expanded={expanded}
              onClick={onToggleLog}
            >
              {expanded ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
              {expanded ? <T>Hide log</T> : <T>Show log</T>}
            </Button>
          ) : null}
          {isRunning && followers > 1 ? (
            <span>
              ·{" "}
              {gt`${plural(
                { count: followers },
                {
                  one: part`${{ count: followers }} command following this build`,
                  other: part`${{ count: followers }} commands following this build`,
                },
              )}`}
            </span>
          ) : null}
          {!isRunning ? (
            <span>
              {queuePosition !== undefined ? (
                <>
                  <T>
                    #<Var>{queuePosition}</Var> in line
                  </T>
                  {build.why ? ` · ${build.why}` : null}
                </>
              ) : (
                build.why
              )}
            </span>
          ) : null}
        </div>
        {expanded ? (
          <div className="col-span-2 col-start-2">
            <BuildLogPanel environmentId={environmentId} buildId={build.id} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function FinishedBuildsTable({
  environmentId,
  builds,
  knownProjects,
  expandedIds,
  onToggleLog,
}: {
  readonly environmentId: EnvironmentId;
  readonly builds: ReadonlyArray<BuildItem>;
  readonly knownProjects: ReadonlyArray<{ readonly cwd: string; readonly name: string }>;
  readonly expandedIds: ReadonlySet<number>;
  readonly onToggleLog: (buildId: number) => void;
}) {
  const gt = useGT();
  return (
    <div className="space-y-2">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-7" />
            <TableHead>
              <T>Asked by</T>
            </TableHead>
            <TableHead>
              <T>Project · command</T>
            </TableHead>
            <TableHead className="text-right">
              <T>Waited</T>
            </TableHead>
            <TableHead className="text-right">
              <T>Took</T>
            </TableHead>
            <TableHead className="text-right">
              <T>Peak</T>
            </TableHead>
            <TableHead className="text-right">
              <T>Exit</T>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {builds.map((build) => {
            const { projectName } = splitBuildProjectAndSubpath(build.cwd, knownProjects);
            const waitedMs =
              build.startedAt !== undefined
                ? Math.max(0, build.startedAt - build.askedAt)
                : build.endedAt !== undefined
                  ? Math.max(0, build.endedAt - build.askedAt)
                  : 0;
            const tookMs =
              build.startedAt !== undefined && build.endedAt !== undefined
                ? Math.max(0, build.endedAt - build.startedAt)
                : 0;
            const expanded = expandedIds.has(build.id);
            const hung = build.state === "stopped" && isHungStopReason(build.why);
            return (
              <Fragment key={build.id}>
                <TableRow
                  className="cursor-pointer"
                  aria-expanded={expanded}
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest("a")) return;
                    onToggleLog(build.id);
                  }}
                >
                  <TableCell>
                    {build.state === "passed" ? (
                      <CheckIcon aria-label={gt`Passed`} className="size-3.5 text-success" />
                    ) : build.state === "failed" ? (
                      <XIcon aria-label={gt`Failed`} className="size-3.5 text-destructive" />
                    ) : (
                      <SquareIcon
                        aria-label={hung ? gt`Hung` : gt`Stopped`}
                        className="size-3 text-muted-foreground"
                      />
                    )}
                  </TableCell>
                  <TableCell>
                    <BuildsRequester
                      environmentId={environmentId}
                      requester={build.requester}
                      compact
                    />
                  </TableCell>
                  <TableCell>
                    <span className="text-muted-foreground">{projectName} · </span>
                    <span className="font-mono text-foreground">{build.command}</span>
                    {build.state === "stopped" && build.why ? (
                      <div className="whitespace-normal text-muted-foreground">{build.why}</div>
                    ) : null}
                  </TableCell>
                  <TableCell className="text-right">
                    <span className="tabular-nums text-muted-foreground">
                      {formatBuildDuration(waitedMs)}
                    </span>
                  </TableCell>
                  <TableCell className="text-right">
                    <span className="tabular-nums text-foreground">
                      {build.startedAt !== undefined ? formatBuildDuration(tookMs) : "-"}
                    </span>
                  </TableCell>
                  <TableCell className="text-right">
                    <span className="tabular-nums text-foreground">
                      {build.peakMemoryBytes !== undefined
                        ? formatBuildBytes(build.peakMemoryBytes)
                        : "-"}
                    </span>
                  </TableCell>
                  <TableCell className="text-right" title={build.why || undefined}>
                    <span
                      className={
                        build.state === "failed"
                          ? "tabular-nums text-destructive"
                          : "tabular-nums text-muted-foreground"
                      }
                    >
                      {hung ? (
                        <T>hung</T>
                      ) : build.state === "stopped" ? (
                        <T>stopped</T>
                      ) : (
                        (build.exitCode ?? 0)
                      )}
                    </span>
                  </TableCell>
                </TableRow>
                {expanded ? (
                  <TableRow>
                    <TableCell colSpan={7} className="whitespace-normal">
                      <BuildLogPanel environmentId={environmentId} buildId={build.id} />
                    </TableCell>
                  </TableRow>
                ) : null}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>
      <p className="text-2xs text-muted-foreground">
        <T>
          Click a row to read its log. History and logs are kept by the build service on that
          computer.
        </T>
      </p>
    </div>
  );
}

export interface BuildsQueueViewProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly environments: ReadonlyArray<{ readonly id: EnvironmentId; readonly label: string }>;
  readonly page: BuildsPageSnapshot | null;
  readonly canControl: boolean;
  readonly knownProjects: ReadonlyArray<{ readonly cwd: string; readonly name: string }>;
  readonly stoppingIds: ReadonlySet<number>;
  readonly modeBusy: boolean;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
  readonly onStop: (buildId: number) => void;
  readonly onSetMode: (mode: BuildQueueMode, reason?: string) => void;
}

export function BuildsQueueView({
  environmentId,
  environmentLabel,
  environments,
  page,
  canControl,
  knownProjects,
  stoppingIds,
  modeBusy,
  onSelectEnvironment,
  onStop,
  onSetMode,
}: BuildsQueueViewProps) {
  const gt = useGT();
  const [expandedLogIds, setExpandedLogIds] = useState<ReadonlySet<number>>(() => new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());

  const partitioned = partitionBuilds(page?.builds ?? []);
  const hasActiveBuilds = partitioned.building.length > 0 || partitioned.waiting.length > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 1s timer ticks elapsed/waited durations only while builds are active
  useEffect(() => {
    if (!hasActiveBuilds) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [hasActiveBuilds]);

  const toggleLog = (buildId: number) => {
    setExpandedLogIds((current) => {
      const next = new Set(current);
      if (next.has(buildId)) next.delete(buildId);
      else next.add(buildId);
      return next;
    });
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex min-h-12 shrink-0 items-center gap-2 border-b ps-5 pe-2">
        <WorkspaceBreadcrumb ariaLabel={gt`Builds breadcrumb`} className="min-w-0">
          <WorkspaceBreadcrumbItem>
            <h1>
              <T>Builds</T>
            </h1>
          </WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator />
          <WorkspaceBreadcrumbItem current>
            {environments.length > 1 ? (
              <Select
                value={environmentId}
                onValueChange={(value) => {
                  if (value) onSelectEnvironment(value as EnvironmentId);
                }}
              >
                <SelectTrigger aria-label={gt`Computer`} size="compact" variant="ghost">
                  <SelectValue>{environmentLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="start">
                  {environments.map((env) => (
                    <SelectItem key={env.id} value={env.id}>
                      {env.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : (
              <span className="truncate text-sm text-foreground">{environmentLabel}</span>
            )}
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>

        <div className="ms-auto flex shrink-0 items-center gap-2">
          {canControl && page?.state === "ok" && page.mode !== null ? (
            <ToggleGroup
              aria-label={gt`Queue mode`}
              variant="segmented"
              value={[page.mode]}
              disabled={modeBusy}
              onValueChange={(next) => {
                const value = next[0];
                if (isQueueMode(value) && value !== page.mode) {
                  onSetMode(value, page.reason ?? undefined);
                }
              }}
            >
              <Toggle value="running">
                <T>Running</T>
              </Toggle>
              <Toggle value="paused">
                <T>Pause</T>
              </Toggle>
              <Toggle value="draining">
                <T>Drain</T>
              </Toggle>
              <Toggle value="off">
                <T>Off</T>
              </Toggle>
            </ToggleGroup>
          ) : null}

          <AppRouteModalClose />
        </div>
      </header>

      <ScrollArea className="min-h-0 flex-1" observeContent>
        <WorkspacePageContainer width="wide">
          {page === null ? (
            <div className="space-y-4 py-4">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-32 w-full" />
            </div>
          ) : page.state === "not-installed" ? (
            <div className="space-y-2 py-12 text-center">
              <p className="text-sm font-medium text-foreground">
                <T>The build service is not installed on this computer.</T>
              </p>
              <p className="mx-auto max-w-md text-xs text-muted-foreground">
                <T>
                  Install and start the Linux build queue service on <Var>{environmentLabel}</Var>{" "}
                  to coordinate cargo and dotnet builds here.
                </T>
              </p>
            </div>
          ) : page.state === "not-running" ? (
            <div className="space-y-2 py-12 text-center">
              <p className="text-sm font-medium text-foreground">
                <T>The build service is not running.</T>
              </p>
              <p className="mx-auto max-w-md text-xs text-muted-foreground">
                <T>
                  Start the build service on <Var>{environmentLabel}</Var> to see live queue
                  activity, memory usage, and build history.
                </T>
              </p>
            </div>
          ) : (
            <div className="space-y-6">
              <QueueModeBanner
                page={page}
                runningCount={partitioned.building.length}
                waitingCount={partitioned.waiting.length}
                canControl={canControl}
                busy={modeBusy}
                onSaveReason={(reason) => {
                  if (page.mode !== null) {
                    onSetMode(page.mode, reason);
                  }
                }}
                onResume={() => onSetMode("running")}
              />

              {page.memory !== null ? <BuildsMemorySection memory={page.memory} /> : null}

              <section className="space-y-1">
                <h2 className="flex items-baseline gap-2 text-sm font-medium text-foreground">
                  <T>Building</T>
                  <span className="font-normal tabular-nums text-muted-foreground">
                    {partitioned.building.length}
                  </span>
                </h2>
                {partitioned.building.length === 0 ? (
                  <p className="border-t py-4 text-xs text-muted-foreground">
                    <T>No builds are running right now.</T>
                  </p>
                ) : (
                  <div className="border-t">
                    {partitioned.building.map((build) => (
                      <ActiveBuildRow
                        key={build.id}
                        environmentId={environmentId}
                        build={build}
                        nowMs={nowMs}
                        knownProjects={knownProjects}
                        canControl={canControl}
                        stopping={stoppingIds.has(build.id)}
                        expanded={expandedLogIds.has(build.id)}
                        onToggleLog={() => toggleLog(build.id)}
                        onStop={() => onStop(build.id)}
                      />
                    ))}
                  </div>
                )}
              </section>

              {partitioned.waiting.length > 0 ? (
                <section className="space-y-1">
                  <h2 className="flex items-baseline gap-2 text-sm font-medium text-foreground">
                    <T>Waiting</T>
                    <span className="font-normal tabular-nums text-muted-foreground">
                      {partitioned.waiting.length}
                    </span>
                  </h2>
                  <div className="border-t">
                    {partitioned.waiting.map((build, index) => (
                      <ActiveBuildRow
                        key={build.id}
                        environmentId={environmentId}
                        build={build}
                        nowMs={nowMs}
                        knownProjects={knownProjects}
                        canControl={canControl}
                        stopping={stoppingIds.has(build.id)}
                        expanded={expandedLogIds.has(build.id)}
                        queuePosition={index + 1}
                        onToggleLog={() => toggleLog(build.id)}
                        onStop={() => onStop(build.id)}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              <section className="space-y-2">
                <h2 className="flex items-baseline gap-2 text-sm font-medium text-foreground">
                  <T>Finished</T>
                  <span className="font-normal tabular-nums text-muted-foreground">
                    {partitioned.finished.length}
                  </span>
                </h2>
                {partitioned.finished.length === 0 ? (
                  <p className="border-t py-4 text-xs text-muted-foreground">
                    <T>No finished builds recorded yet.</T>
                  </p>
                ) : (
                  <FinishedBuildsTable
                    environmentId={environmentId}
                    builds={partitioned.finished}
                    knownProjects={knownProjects}
                    expandedIds={expandedLogIds}
                    onToggleLog={toggleLog}
                  />
                )}
              </section>
            </div>
          )}
        </WorkspacePageContainer>
      </ScrollArea>
    </div>
  );
}

function BuildsEnvironmentContent({
  environmentId,
  environmentLabel,
  environments,
  onSelectEnvironment,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly environments: ReadonlyArray<{ readonly id: EnvironmentId; readonly label: string }>;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const pageResult = useAtomValue(buildsEnvironment.page({ environmentId, input: {} }));
  const page = AsyncResult.getOrElse(pageResult, () => null);
  const canControl = useAtomValue(buildsEnvironment.setQueueMode.permissionAtom(environmentId));
  const stopBuild = useAtomCommand(buildsEnvironment.stopBuild);
  const setQueueMode = useAtomCommand(buildsEnvironment.setQueueMode);
  const projects = useProjects();
  const knownProjects = projects
    .filter((project) => project.environmentId === environmentId)
    .map((project) => ({ cwd: project.workspaceRoot, name: project.title }));

  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<number>>(() => new Set());
  const [modeBusy, setModeBusy] = useState(false);

  const handleStop = async (buildId: number) => {
    setStoppingIds((current) => new Set(current).add(buildId));
    const result = await stopBuild({ environmentId, input: { buildId } });
    setStoppingIds((current) => {
      const next = new Set(current);
      next.delete(buildId);
      return next;
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not stop build`,
        description: formatBuildsControlError(squashAtomCommandFailure(result), "stop", m),
      });
    }
  };

  const handleSetMode = async (mode: BuildQueueMode, reason?: string) => {
    setModeBusy(true);
    const result = await setQueueMode({
      environmentId,
      input: {
        mode,
        ...(reason !== undefined ? { reason } : {}),
      },
    });
    setModeBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not update queue mode`,
        description: formatBuildsControlError(squashAtomCommandFailure(result), "set-mode", m),
      });
    }
  };

  return (
    <BuildsQueueView
      environmentId={environmentId}
      environmentLabel={environmentLabel}
      environments={environments}
      page={page}
      canControl={canControl}
      knownProjects={knownProjects}
      stoppingIds={stoppingIds}
      modeBusy={modeBusy}
      onSelectEnvironment={onSelectEnvironment}
      onStop={(buildId) => void handleStop(buildId)}
      onSetMode={(mode, reason) => void handleSetMode(mode, reason)}
    />
  );
}

export function BuildsPage() {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);

  const environments = [...presentations].map(([id, presentation]) => ({
    id,
    label: presentation.entry.target.label,
    connected: presentation.connection.phase === "connected",
  }));

  const resolvedEnv =
    (selectedEnvironmentId !== null
      ? environments.find((env) => env.id === selectedEnvironmentId)
      : undefined) ??
    (primaryEnvironmentId !== null
      ? environments.find((env) => env.id === primaryEnvironmentId)
      : undefined) ??
    environments.find((env) => env.connected) ??
    environments[0];

  return (
    <AppRouteModal label={gt`Builds`}>
      {resolvedEnv === undefined ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex min-h-12 shrink-0 items-center gap-2 border-b ps-5 pe-2">
            <WorkspaceBreadcrumb ariaLabel={gt`Builds breadcrumb`}>
              <WorkspaceBreadcrumbItem current>
                <h1>
                  <T>Builds</T>
                </h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
            <div className="ms-auto" />
            <AppRouteModalClose />
          </header>
          <WorkspacePageContainer width="wide">
            <p className="py-12 text-center text-sm text-muted-foreground">
              <T>Connect an environment to see builds.</T>
            </p>
          </WorkspacePageContainer>
        </div>
      ) : (
        <BuildsEnvironmentContent
          key={resolvedEnv.id}
          environmentId={resolvedEnv.id}
          environmentLabel={resolvedEnv.label}
          environments={environments}
          onSelectEnvironment={setSelectedEnvironmentId}
        />
      )}
    </AppRouteModal>
  );
}
