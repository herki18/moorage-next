import { useAtomValue } from "@effect/atom-react";
import { formatBuildBytes } from "@t3tools/client-runtime/state/builds";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AGENT_WORKER_CHOICES,
  describeAgentMemoryEnd,
  describeAgentWorkers,
  describeLimitsKeptBy,
  describeSubmodules,
  describeTurnEnd,
  describeTurnNeeds,
  describeTurnPlaces,
  describeTurnsComputers,
  describeTurnsState,
  describeTurnStall,
  describeTurnUse,
  describeTurnWait,
  endedProgram,
  endedOnComputer,
  firstTurnLimit,
  formatTurnSeconds,
  hasOwnTurnLimits,
  setTurnsOffEverywhere,
  turnKindLabel,
  turnPlaces,
  turnsFailureText,
  turnsMemory,
  type TurnPlaces,
} from "@t3tools/client-runtime/state/moorage-turns";
import { agentsMemoryInUse } from "@t3tools/client-runtime/state/moorage-memory";
import { formatCompactRelativeElapsed } from "@t3tools/client-runtime/relative-time";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import type { TurnCommand, TurnProject, TurnsPage } from "@t3tools/contracts/moorageTurns";
import { textDirection } from "@t3tools/shared/textDirection";
import { Link } from "@tanstack/react-router";
import { T, Var, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, MinusIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { memoryEnvironment, turnsEnvironment } from "../../state/builds";
import { useQuietThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { MemoryLimits } from "./MemoryLimits";
import { OlderBuildQueue } from "./OlderBuildQueue";
import { StoragePart } from "./StoragePart";

const ENDED_SHOWN = 10;
/** Ended on purpose, which is no reason for alarm. */
const DELIBERATE_ENDS: ReadonlyArray<string> = ["stopped", "removed", "ended-from-outside"];
const endDot = (how: string) => {
  if (how === "ok") return "bg-success";
  return DELIBERATE_ENDS.includes(how) ? "bg-foreground/25" : "bg-destructive";
};
const PARTS = ["now", "limits", "ended", "storage"] as const;
type Part = Exclude<(typeof PARTS)[number], "storage">;

function Section(props: {
  readonly title?: ReactNode;
  readonly aside?: ReactNode;
  readonly empty?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <section className="space-y-1">
      {props.title ? (
        <div className="flex flex-wrap items-baseline justify-between gap-x-4">
          <h2 className="text-sm font-medium text-foreground">{props.title}</h2>
          {props.aside ? (
            <span className="text-xs tabular-nums text-muted-foreground">{props.aside}</span>
          ) : null}
        </div>
      ) : null}
      <div className="divide-y border-t">
        {props.empty ? (
          <p className="py-3 text-xs text-muted-foreground">{props.empty}</p>
        ) : (
          props.children
        )}
      </div>
    </section>
  );
}

function useReport() {
  const m = useMessages();
  return (result: AtomCommandResult<unknown, unknown>, title: string) => {
    const description = turnsFailureText(result, m);
    if (description !== null) toastManager.add({ type: "error", title, description });
  };
}

function PlaceRow(props: {
  readonly places: TurnPlaces;
  /** Named in the labels of the buttons when the limit is one project's own. */
  readonly project?: string;
  /** A total that nobody set follows the computer, and there is nothing to remove. */
  readonly isAutomatic?: boolean;
  readonly first: number;
  readonly canChange: boolean;
  readonly onSet: (count: number | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { kind, count } = props.places;
  const label = turnKindLabel(kind, m);
  const name = props.project === undefined ? label : `${props.project}: ${label}`;
  return (
    <div className="flex min-h-11 items-center justify-between gap-4 py-2">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <span className="text-sm break-all text-foreground">{label}</span>
        <span className="text-xs tabular-nums text-muted-foreground">
          {describeTurnPlaces(props.places, m)}
          {props.isAutomatic ? (
            <>
              {" · "}
              <T>as many as suit this computer</T>
            </>
          ) : null}
        </span>
      </div>
      {!props.canChange ? null : count === null ? (
        <Button
          size="xs"
          variant="outline"
          aria-label={gt`Set a limit for ${{ name }}`}
          onClick={() => props.onSet(props.first)}
        >
          <T>Set a limit</T>
        </Button>
      ) : (
        <div className="flex shrink-0 items-center gap-1">
          {props.isAutomatic ? null : (
            <span className="me-5">
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Remove the limit for ${{ name }}`}
                onClick={() => props.onSet(null)}
              >
                <XIcon />
              </Button>
            </span>
          )}
          <Button
            size="icon-xs"
            variant="outline"
            aria-label={gt`Fewer: ${{ name }}`}
            disabled={count === 0}
            onClick={() => props.onSet(count - 1)}
          >
            <MinusIcon />
          </Button>
          <span className="w-7 text-center text-sm tabular-nums text-foreground">{count}</span>
          <Button
            size="icon-xs"
            variant="outline"
            aria-label={gt`More: ${{ name }}`}
            onClick={() => props.onSet(count + 1)}
          >
            <PlusIcon />
          </Button>
        </div>
      )}
    </div>
  );
}

function MemorySection(props: { readonly environmentId: EnvironmentId; readonly page: TurnsPage }) {
  const agentsUse = agentsMemoryInUse(useAtomValue(memoryEnvironment.view(props.environmentId)));
  const { heavy, agents, other, total } = turnsMemory(props.page, agentsUse);
  const inUse = formatBuildBytes(heavy + (agents ?? 0) + other);
  const share = (bytes: number) => `${((bytes / total) * 100).toFixed(1)}%`;
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h2 className="text-sm font-medium text-foreground">
          <T>Memory</T>
        </h2>
        <span className="text-xs tabular-nums text-muted-foreground">
          <T>
            <Var>{inUse}</Var> of <Var>{formatBuildBytes(total)}</Var> in use
          </T>
        </span>
      </div>
      <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-foreground/8">
        <span className="h-full bg-info" style={{ width: share(heavy) }} />
        <span className="h-full bg-success" style={{ width: share(agents ?? 0) }} />
        <span className="h-full bg-foreground/25" style={{ width: share(other) }} />
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-2 rounded-full bg-info" />
          <T>
            Heavy commands <Var>{formatBuildBytes(heavy)}</Var>
          </T>
        </span>
        {agents === null ? null : (
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="size-2 rounded-full bg-success" />
            <T>
              Agents without those <Var>{formatBuildBytes(agents)}</Var>
            </T>
          </span>
        )}
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-2 rounded-full bg-foreground/25" />
          <T>
            Everything else <Var>{formatBuildBytes(other)}</Var>
          </T>
        </span>
      </div>
    </section>
  );
}

function ThreadName(props: {
  readonly environmentId: EnvironmentId;
  readonly thread: ThreadId | null;
  readonly unknown: ReactNode;
}) {
  const gt = useGT();
  const threadRef =
    props.thread === null ? null : scopeThreadRef(props.environmentId, props.thread);
  const title = useQuietThreadShell(threadRef)?.title.trim() || gt`a thread`;
  return threadRef === null ? (
    <span className="text-muted-foreground">{props.unknown}</span>
  ) : (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(threadRef)}
      dir={textDirection(title)}
      className="font-medium text-foreground hover:underline"
    >
      {title}
    </Link>
  );
}

function CommandRow(props: {
  readonly environmentId: EnvironmentId;
  readonly command: {
    readonly project: string;
    readonly program: string;
    /** Absent for people who may only look, as is the whole command. */
    readonly thread?: ThreadId | null;
    readonly command?: string;
    readonly kind?: string;
  };
  readonly unknownThread: ReactNode;
  readonly dot: string;
  readonly facts: ReadonlyArray<string>;
  readonly details?: string | null;
  readonly note?: string | null;
  readonly isNoteWarning?: boolean;
  readonly action?: ReactNode;
}) {
  const { project, program, thread, command, kind } = props.command;
  return (
    <div className="grid grid-cols-[0.75rem_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 py-2.5">
      <span aria-hidden className={cn("size-2 rounded-full", props.dot)} />
      <div className="min-w-0 truncate text-sm">
        {thread === undefined ? (
          <span className="font-medium text-foreground">{project}</span>
        ) : (
          <ThreadName
            environmentId={props.environmentId}
            thread={thread}
            unknown={props.unknownThread}
          />
        )}
      </div>
      <div className="flex shrink-0 items-center gap-3 text-xs tabular-nums text-muted-foreground">
        {props.facts.map((fact) => (
          <span key={fact}>{fact}</span>
        ))}
        {props.action}
      </div>
      <p className="col-span-2 col-start-2 text-xs break-words text-muted-foreground">
        {thread === undefined ? null : (
          <>
            <bdi>{project}</bdi>
            {kind === undefined && (command ?? program) === "" ? null : " · "}
          </>
        )}
        {kind === undefined ? null : `${kind} · `}
        <span className="font-mono">{command ?? program}</span>
      </p>
      {props.details ? (
        <p className="col-span-2 col-start-2 text-xs tabular-nums text-muted-foreground">
          {props.details}
        </p>
      ) : null}
      {props.note ? (
        <p
          className={cn(
            "col-span-2 col-start-2 text-xs",
            props.isNoteWarning ? "text-warning-foreground" : "text-muted-foreground",
          )}
        >
          {props.note}
        </p>
      ) : null}
    </div>
  );
}

/** Seconds, ticking only while something's time is shown running. */
function useNowSeconds(isTicking: boolean, everyMs = 1_000) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer moves the shown times on, only while a command runs or waits
  useEffect(() => {
    if (!isTicking) return;
    const id = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(id);
  }, [isTicking, everyMs]);
  return now / 1000;
}

function NowPart(props: { readonly environmentId: EnvironmentId; readonly page: TurnsPage }) {
  const { environmentId, page } = props;
  const gt = useGT();
  const m = useMessages();
  const report = useReport();
  const canStop = useAtomValue(turnsEnvironment.stop.permissionAtom(environmentId));
  const stop = useAtomCommand(turnsEnvironment.stop);
  const setOff = useAtomCommand(turnsEnvironment.setOff);
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set());
  const now = useNowSeconds(page.commands.length + page.loose.length > 0);

  const handleStop = async (id: string) => {
    setStoppingIds((ids) => new Set(ids).add(id));
    const result = await stop({ environmentId, input: { id } });
    setStoppingIds((ids) => new Set([...ids].filter((other) => other !== id)));
    report(result, gt`Could not stop the command`);
  };
  const handleTurnOn = async () =>
    report(
      await setOff({ environmentId, input: { project: null, off: false } }),
      gt`Could not switch it`,
    );
  const stopButton = ({ id, started }: TurnCommand) =>
    canStop ? (
      <Button
        size="xs"
        variant="destructive-outline"
        disabled={stoppingIds.has(id)}
        onClick={() => void handleStop(id)}
      >
        {started === null ? <T>Remove</T> : <T>Stop</T>}
      </Button>
    ) : null;

  const running = page.commands.filter((command) => command.started !== null);
  const waiting = page.commands.filter((command) => command.started === null);
  const notFromThread = <T>Not from a thread</T>;
  return (
    <>
      {page.off ? (
        <div className="flex items-center justify-between gap-4 text-sm text-warning-foreground">
          <T>Taking turns is off on this computer: new commands start at once.</T>
          {canStop ? (
            <Button size="xs" variant="outline" onClick={() => void handleTurnOn()}>
              <T>Turn on</T>
            </Button>
          ) : null}
        </div>
      ) : null}
      <MemorySection environmentId={environmentId} page={page} />
      <Section
        title={
          <T>
            Running (<Var>{running.length}</Var>)
          </T>
        }
        empty={running.length === 0 ? <T>Nothing is running.</T> : null}
      >
        {running.map((command) => {
          const stall = describeTurnStall(command, now, m);
          const used = formatBuildBytes(command.used ?? 0);
          return (
            <CommandRow
              key={command.id}
              environmentId={environmentId}
              command={command}
              unknownThread={notFromThread}
              dot={stall === null ? "bg-info" : "bg-warning"}
              facts={[
                formatTurnSeconds(now - (command.started ?? now)),
                command.asks === null
                  ? used
                  : gt`${{ used }} of ${{ asks: formatBuildBytes(command.asks) }}`,
              ]}
              details={describeTurnNeeds(command, m)}
              note={stall}
              isNoteWarning
              action={stopButton(command)}
            />
          );
        })}
      </Section>
      <Section
        title={
          <T>
            Waiting (<Var>{waiting.length}</Var>)
          </T>
        }
        empty={waiting.length === 0 ? <T>Nothing is waiting.</T> : null}
      >
        {waiting.map((command, index) => (
          <CommandRow
            key={command.id}
            environmentId={environmentId}
            command={command}
            unknownThread={notFromThread}
            dot="border-2 border-warning"
            facts={[gt`waited ${{ duration: formatTurnSeconds(now - command.asked) }}`]}
            details={describeTurnNeeds(command, m)}
            note={describeTurnWait(index + 1, command.why, m)}
            action={stopButton(command)}
          />
        ))}
      </Section>
      {page.loose.length === 0 ? null : (
        <Section
          title={
            <T>
              Not in line (<Var>{page.loose.length}</Var>)
            </T>
          }
          aside={<T>Large commands that started without taking a turn</T>}
        >
          {page.loose.map((command) => (
            <CommandRow
              key={command.pid}
              environmentId={environmentId}
              command={command}
              unknownThread={<T>Unknown thread</T>}
              dot="bg-foreground/25"
              facts={[formatTurnSeconds(now - command.started), formatBuildBytes(command.used)]}
            />
          ))}
        </Section>
      )}
    </>
  );
}

function ProjectRow(props: {
  readonly project: TurnProject;
  readonly page: TurnsPage;
  readonly canChange: boolean;
  readonly onSetOff: (id: ProjectId, off: boolean) => void;
  readonly onSetLimit: (id: ProjectId, kind: string | null, count: number | null) => void;
}) {
  const gt = useGT();
  const { project, page } = props;
  const { id, name, off } = project;
  const submodules = describeSubmodules(project, useMessages());
  const hasLimits = hasOwnTurnLimits(project);
  const [isOpen, setIsOpen] = useState(hasLimits);
  return (
    <div className="py-2">
      <div className="flex min-h-7 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2">
          <span className="truncate text-sm text-foreground" dir="auto">
            {name}
          </span>
          {off ? (
            <span className="text-xs text-warning-foreground">
              <T>Off: its commands run straight away</T>
            </span>
          ) : id === null && !hasLimits ? (
            <span className="text-xs text-muted-foreground">
              <T>A folder that is no project here</T>
            </span>
          ) : (
            <Button
              size="micro"
              variant="ghost-muted"
              aria-expanded={isOpen}
              aria-label={gt`Limits of ${{ name }}`}
              onClick={() => setIsOpen(!isOpen)}
            >
              {isOpen ? <ChevronDownIcon /> : <ChevronRightIcon />}
              {hasLimits ? <T>Own limits</T> : <T>No limits of its own</T>}
            </Button>
          )}
        </div>
        {id === null ? null : (
          <Switch
            checked={!off}
            disabled={!props.canChange}
            aria-label={gt`Take turns in ${{ name }}`}
            onCheckedChange={(checked) => props.onSetOff(id, !checked)}
          />
        )}
      </div>
      {submodules === null ? null : <p className="text-xs text-muted-foreground">{submodules}</p>}
      {isOpen && !off ? (
        <div className="ms-3 divide-y border-s ps-3">
          {turnPlaces(page, project).map((places) => (
            <PlaceRow
              key={places.kind ?? ""}
              places={places}
              project={name}
              first={firstTurnLimit(page, places.kind)}
              canChange={props.canChange && id !== null}
              onSet={(count) => id !== null && props.onSetLimit(id, places.kind, count)}
            />
          ))}
          <p className="py-2 text-xs text-muted-foreground">
            <T>The limits of the computer count as well.</T>
          </p>
        </div>
      ) : null}
    </div>
  );
}

function AgentsSection(props: { readonly environmentId: EnvironmentId; readonly page: TurnsPage }) {
  const { environmentId } = props;
  const { automaticWorkers, memory } = props.page.agents;
  const gt = useGT();
  const m = useMessages();
  const settings = useAtomValue(environmentPresentations.presentationsAtom).get(environmentId)
    ?.serverConfig?.settings;
  const canChange = useAtomValue(turnsEnvironment.setLimit.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const isOlder = useAtomValue(memoryEnvironment.view(environmentId)).state === "needs-update";
  if (settings === undefined) return null;
  const { agentWorkers } = settings;
  const label = (value: string) =>
    describeAgentWorkers(value === "" ? null : Number(value), automaticWorkers, m);
  const choices = AGENT_WORKER_CHOICES.includes(agentWorkers)
    ? AGENT_WORKER_CHOICES
    : [...AGENT_WORKER_CHOICES, agentWorkers];
  return (
    <Section title={<T>Agents</T>}>
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2">
        <div className="min-w-0 flex-1 basis-64">
          <span className="block text-sm text-foreground">
            <T>Workers for agents' tests and builds</T>
          </span>
          <span className="block text-xs text-muted-foreground">
            <T>How many a .NET build or test run, or a Rust test run, of an agent may start.</T>
          </span>
        </div>
        <div className="w-full sm:w-44">
          <Select
            value={agentWorkers === null ? "" : String(agentWorkers)}
            disabled={!canChange}
            onValueChange={(value) => {
              if (value === null) return;
              const patch = { agentWorkers: value === "" ? null : Number(value) };
              void updateSettings({ environmentId, input: { patch } });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Workers for agents' tests and builds`}>
              <SelectValue>{label}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {choices.map((choice) => {
                const value = choice === null ? "" : String(choice);
                return (
                  <SelectItem key={value} value={value} hideIndicator>
                    {label(value)}
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>
        </div>
      </div>
      {memory === null || !isOlder ? null : (
        <div className="py-2.5">
          <span className="block text-sm text-foreground">
            <T>Memory for agents</T>
          </span>
          <span className="block text-xs text-muted-foreground">
            <T>
              One agent and what it starts may use <Var>{formatBuildBytes(memory.one)}</Var>, all
              agents together <Var>{formatBuildBytes(memory.all)}</Var>. This follows the memory of
              the computer. A command that asked for memory of its own doesn't count.
            </T>
          </span>
        </div>
      )}
    </Section>
  );
}

function LimitsPart(props: { readonly environmentId: EnvironmentId; readonly page: TurnsPage }) {
  const { environmentId, page } = props;
  const gt = useGT();
  const m = useMessages();
  const report = useReport();
  const isAllowed = useAtomValue(turnsEnvironment.setLimit.permissionAtom(environmentId));
  const setLimit = useAtomCommand(turnsEnvironment.setLimit);
  const setOff = useAtomCommand(turnsEnvironment.setOff);
  const keptElsewhere = describeLimitsKeptBy(page.limitsKeptBy, m);
  const canChange = isAllowed && keptElsewhere === null;

  const handleLimit = async (
    project: ProjectId | null,
    kind: string | null,
    count: number | null,
  ) =>
    report(
      await setLimit({ environmentId, input: { project, kind, count } }),
      gt`Could not change the limit`,
    );
  const handleOff = async (project: ProjectId | null, off: boolean) =>
    report(await setOff({ environmentId, input: { project, off } }), gt`Could not switch it`);

  return (
    <>
      <label className="flex items-center justify-between gap-4">
        <span className="min-w-0">
          <span className="block text-sm font-medium text-foreground">
            <T>Take turns</T>
          </span>
          <span className="block text-xs text-muted-foreground">
            {page.off ? (
              <T>Off. New commands on this computer start at once.</T>
            ) : (
              <T>Heavy commands wait until this computer has room for them.</T>
            )}
          </span>
        </span>
        <Switch
          checked={!page.off}
          disabled={!isAllowed}
          onCheckedChange={(checked) => void handleOff(null, !checked)}
        />
      </label>
      <EveryComputer />
      {keptElsewhere === null ? null : (
        <p className="text-xs text-warning-foreground">{keptElsewhere}</p>
      )}
      <Section
        title={<T>How many may run at once</T>}
        aside={<T>A change counts at once, also for what waits already</T>}
      >
        {turnPlaces(page, null).map((places) => (
          <PlaceRow
            key={places.kind ?? ""}
            places={places}
            isAutomatic={places.kind === null && page.isTotalAutomatic}
            first={firstTurnLimit(page, places.kind)}
            canChange={canChange}
            onSet={(count) => void handleLimit(null, places.kind, count)}
          />
        ))}
      </Section>
      <AgentsSection environmentId={environmentId} page={page} />
      <MemoryLimits environmentId={environmentId} turns={page} />
      {page.projects.length === 0 ? null : (
        <Section title={<T>Projects</T>}>
          {page.projects.map((project) => (
            <ProjectRow
              key={`${project.id ?? ""} ${project.name}`}
              project={project}
              page={page}
              canChange={canChange}
              onSetOff={(id, off) => void handleOff(id, off)}
              onSetLimit={(id, kind, count) => void handleLimit(id, kind, count)}
            />
          ))}
        </Section>
      )}
    </>
  );
}

function EndedPart(props: {
  readonly environmentId: EnvironmentId;
  readonly page: TurnsPage;
  readonly os: ExecutionEnvironmentPlatformOs;
}) {
  const { environmentId, page, os } = props;
  const m = useMessages();
  const [showsAll, setShowsAll] = useState(false);
  const all = endedOnComputer(page);
  const ended = showsAll ? all : all.slice(0, ENDED_SHOWN);
  const now = useNowSeconds(true, 30_000);
  const ago = (at: number) => formatCompactRelativeElapsed(Math.max(0, now - at) * 1000, m);
  return (
    <Section empty={ended.length === 0 ? <T>Nothing has ended yet.</T> : null}>
      {ended.map((item) =>
        item.type === "memory" ? (
          <CommandRow
            key={`${item.at} ${item.end.agent} ${item.end.thread ?? ""}`}
            environmentId={environmentId}
            command={{
              project: item.end.agent,
              program: endedProgram(item.end),
              ...(item.end.thread === undefined ? {} : { thread: item.end.thread }),
            }}
            unknownThread={<T>Unknown thread</T>}
            dot="bg-destructive"
            facts={[ago(item.at)]}
            note={describeAgentMemoryEnd(item.end, m, os)}
          />
        ) : (
          <CommandRow
            key={item.command.id}
            environmentId={environmentId}
            command={item.command}
            unknownThread={<T>Not from a thread</T>}
            dot={endDot(item.command.how)}
            facts={[ago(item.at)]}
            details={describeTurnUse(item.command, now, m).join(" · ")}
            note={
              item.command.how === "ok" && !item.command.outOfMemory
                ? null
                : describeTurnEnd(item.command, m)
            }
          />
        ),
      )}
      {all.length > ended.length ? (
        <div className="py-2">
          <Button size="xs" variant="ghost-muted" onClick={() => setShowsAll(true)}>
            <T>Show more</T>
          </Button>
        </div>
      ) : null}
    </Section>
  );
}

/** A shortcut that sets each computer. The lines beside it tell where they differ afterwards. */
function EveryComputer() {
  const gt = useGT();
  const m = useMessages();
  const computers = useAtomValue(turnsEnvironment.computers);
  const setOff = useAtomCommand(turnsEnvironment.setOff);
  const [failed, setFailed] = useState<ReadonlyArray<string>>([]);
  const [isBusy, setIsBusy] = useState(false);
  if (computers.length < 2) return null;
  const handleAll = async (off: boolean) => {
    setIsBusy(true);
    setFailed(await setTurnsOffEverywhere(computers, off, setOff));
    setIsBusy(false);
  };
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <span className="block text-sm font-medium text-foreground">
          <T>All computers</T>
        </span>
        <div role="status" className="text-xs text-muted-foreground">
          {describeTurnsComputers(computers, m).map((line) => (
            <p key={line}>{line}</p>
          ))}
          {failed.length === 0 ? null : (
            <p className="text-warning-foreground">
              {gt`Could not be changed: ${{ names: failed.join(", ") }}`}
            </p>
          )}
        </div>
      </div>
      <Menu>
        <MenuTrigger render={<Button size="xs" variant="outline" disabled={isBusy} />}>
          <T>Change all</T>
          <ChevronDownIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={() => void handleAll(false)}>
            <T>Take turns everywhere</T>
          </MenuItem>
          <MenuItem onClick={() => void handleAll(true)}>
            <T>Turn off everywhere</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </div>
  );
}

function StateMessage(props: { readonly title: string; readonly detail: string }) {
  return (
    <div className="space-y-2 py-12 text-center">
      <p className="text-sm font-medium text-foreground">{props.title}</p>
      <p className="mx-auto max-w-md text-xs text-muted-foreground">{props.detail}</p>
    </div>
  );
}

function BuildsBody(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly part: Part;
}) {
  const { environmentId, label, part } = props;
  const m = useMessages();
  const view = useAtomValue(turnsEnvironment.view(environmentId));
  if (view.state === "loading") {
    return (
      <div className="space-y-4">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }
  // An older server may still have that queue, and it only shows up here.
  const olderQueue =
    part === "now" && view.state !== "offline" ? (
      <OlderBuildQueue environmentId={environmentId} />
    ) : null;
  if (view.state !== "ok") {
    return (
      <>
        <StateMessage {...describeTurnsState(view.state, label, m)} />
        {part === "limits" ? <EveryComputer /> : null}
        {olderQueue}
      </>
    );
  }
  const { page } = view;
  if (page.status !== "ok" && part === "ended" && page.memoryEnds.length > 0) {
    return <EndedPart environmentId={environmentId} page={page} os={view.os} />;
  }
  if (page.status !== "ok") {
    return (
      <>
        <StateMessage {...describeTurnsState(page.status, label, m, view.os)} />
        {part === "limits" ? (
          <>
            <EveryComputer />
            <AgentsSection environmentId={environmentId} page={page} />
            <MemoryLimits environmentId={environmentId} turns={page} />
          </>
        ) : null}
        {olderQueue}
      </>
    );
  }
  if (part === "limits") return <LimitsPart environmentId={environmentId} page={page} />;
  if (part === "ended") return <EndedPart environmentId={environmentId} page={page} os={view.os} />;
  return (
    <>
      <NowPart environmentId={environmentId} page={page} />
      {olderQueue}
    </>
  );
}

export function BuildsPage() {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const [selectedId, setSelectedId] = useState<EnvironmentId | null>(null);
  const [part, setPart] = useState<(typeof PARTS)[number]>("now");

  const computers = [...presentations].map(([id, presentation]) => ({
    id,
    label: presentation.entry.target.label,
    isConnected: presentation.connection.phase === "connected",
  }));
  const shown =
    computers.find(({ id }) => id === selectedId) ??
    computers.find(({ id }) => id === primaryEnvironmentId) ??
    computers.find(({ isConnected }) => isConnected) ??
    computers[0];

  return (
    <AppRouteModal label={gt`Builds`}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 items-center gap-2 border-b ps-5 pe-2">
          <WorkspaceBreadcrumb ariaLabel={gt`Builds breadcrumb`} className="min-w-0">
            <WorkspaceBreadcrumbItem>
              <h1>
                <T>Builds</T>
              </h1>
            </WorkspaceBreadcrumbItem>
            {shown === undefined ? null : (
              <>
                <WorkspaceBreadcrumbSeparator />
                <WorkspaceBreadcrumbItem current>
                  {computers.length > 1 ? (
                    <Select
                      value={shown.id}
                      onValueChange={(value) => {
                        if (value) setSelectedId(value);
                      }}
                    >
                      <SelectTrigger aria-label={gt`Computer`} size="compact" variant="ghost">
                        <SelectValue>{shown.label}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="start">
                        {computers.map(({ id, label }) => (
                          <SelectItem key={id} value={id}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  ) : (
                    <span className="truncate text-sm text-foreground">{shown.label}</span>
                  )}
                </WorkspaceBreadcrumbItem>
              </>
            )}
          </WorkspaceBreadcrumb>
          <div className="ms-auto" />
          <AppRouteModalClose />
        </header>
        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide">
            {shown === undefined ? (
              <p className="py-12 text-center text-sm text-muted-foreground">
                <T>Connect an environment to see builds.</T>
              </p>
            ) : (
              <>
                <ToggleGroup
                  aria-label={gt`Part of the page`}
                  value={[part]}
                  onValueChange={([value]) => {
                    const next = PARTS.find((one) => one === value);
                    if (next !== undefined) setPart(next);
                  }}
                >
                  <Toggle value="now">
                    <T context="what runs and waits at this moment">Now</T>
                  </Toggle>
                  <Toggle value="limits">
                    <T>Limits</T>
                  </Toggle>
                  <Toggle value="ended">
                    <T>Ended</T>
                  </Toggle>
                  <Toggle value="storage">
                    <T>Storage</T>
                  </Toggle>
                </ToggleGroup>
                {part === "storage" ? (
                  <StoragePart key={shown.id} environmentId={shown.id} />
                ) : (
                  <BuildsBody
                    key={shown.id}
                    environmentId={shown.id}
                    label={shown.label}
                    part={part}
                  />
                )}
              </>
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </AppRouteModal>
  );
}
