import { useAtomValue } from "@effect/atom-react";
import { formatBuildBytes } from "@t3tools/client-runtime/state/builds";
import { agentsMemoryInUse } from "@t3tools/client-runtime/state/moorage-memory";
import {
  AGENT_WORKER_CHOICES,
  describeAgentWorkers,
  describeLimitsKeptBy,
  describeSubmodules,
  describeTurnPlaces,
  describeTurnsComputers,
  describeTurnsState,
  firstTurnLimit,
  hasOwnTurnLimits,
  setTurnsOffEverywhere,
  turnKindLabel,
  turnPlaces,
  turnsFailureText,
  turnsMemory,
  type TurnPlaces,
} from "@t3tools/client-runtime/state/moorage-turns";
import {
  describeLimitsInForce,
  ENDED_SHOWN,
  endedLines,
  isFailedLine,
  looseLines,
  markedName,
  newestEnd,
  type PageLine,
  partMarks,
  runningLines,
  searchLines,
  stopKey,
  WAITING_SHOWN,
  waitingLines,
} from "@t3tools/client-runtime/state/moorage-lines";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import type { TurnProject, TurnsPage } from "@t3tools/contracts/moorageTurns";
import { T, Var, msg, useGT, useMessages } from "gt-react-native";
import { use, useEffect, useState, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Toast } from "../../components/ui/Toast";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { memoryEnvironment, storageEnvironment, turnsEnvironment } from "../../state/builds";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { MemoryLimits } from "./MemoryLimits";
import { OlderBuildQueue } from "./OlderBuildQueue";
import {
  AskTwiceButton,
  LineRows,
  LineSearch,
  NoMatches,
  ShowMore,
  useOpenLines,
  useThreadTitles,
} from "./PageLines";
import { StoragePart } from "./StoragePart";

const MAX_CONTENT_WIDTH = 960;
const PARTS = [
  { value: "now", label: msg({ context: "what runs and waits at this moment" })`Now` },
  { value: "limits", label: msg("Limits") },
  { value: "ended", label: msg("Ended") },
  {
    value: "storage",
    label: msg({ context: "part of the Builds page, keep it short" })`Storage`,
  },
] as const;
type AnyPart = (typeof PARTS)[number]["value"];
type Part = Exclude<AnyPart, "storage">;

interface Notice {
  readonly message: string;
  readonly description: string;
}

function EmptyRow({ children }: { readonly children: ReactNode }) {
  return <Text className="px-4 py-3 text-sm text-foreground-muted">{children}</Text>;
}

function PlaceRow(props: {
  readonly places: TurnPlaces;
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
    <View className="min-h-14 flex-row flex-wrap items-center justify-between gap-x-3 px-4 py-1">
      <View className="min-w-32 flex-1 py-1">
        <Text className="text-base text-foreground">{label}</Text>
        <Text className="text-xs tabular-nums text-foreground-muted">
          {describeTurnPlaces(props.places, m)}
          {props.isAutomatic ? ` · ${gt`as many as suit this computer`}` : null}
        </Text>
      </View>
      {!props.canChange ? null : count === null ? (
        <Button
          size="compact"
          label={gt`Set a limit`}
          accessibilityLabel={gt`Set a limit for ${{ name }}`}
          onPress={() => props.onSet(props.first)}
        />
      ) : (
        <View className="flex-row items-center">
          {props.isAutomatic ? null : (
            <View className="mr-5">
              <IconButton
                icon="xmark"
                tintColorClassName="accent-foreground-muted"
                accessibilityLabel={gt`Remove the limit for ${{ name }}`}
                onPress={() => props.onSet(null)}
              />
            </View>
          )}
          <IconButton
            icon="minus"
            accessibilityLabel={gt`Fewer: ${{ name }}`}
            disabled={count === 0}
            onPress={() => props.onSet(count - 1)}
          />
          <Text className="min-w-6 text-center text-base tabular-nums text-foreground">
            {count}
          </Text>
          <IconButton
            icon="plus"
            accessibilityLabel={gt`More: ${{ name }}`}
            onPress={() => props.onSet(count + 1)}
          />
        </View>
      )}
    </View>
  );
}

function MemorySection(props: {
  readonly environmentId: EnvironmentId;
  readonly page: TurnsPage;
  readonly onShowLimits: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const agentsUse = agentsMemoryInUse(useAtomValue(memoryEnvironment.view(props.environmentId)));
  const { heavy, agents, other, total } = turnsMemory(props.page, agentsUse);
  const inUse = formatBuildBytes(heavy + (agents ?? 0) + other);
  const share = (bytes: number) => `${Number(((bytes / total) * 100).toFixed(1))}%` as const;
  return (
    <SettingsSection title={gt`Memory`}>
      <View className="gap-2.5 px-4 py-3">
        <Text className="text-sm tabular-nums text-foreground-muted">
          <T>
            <Var>{inUse}</Var> of <Var>{formatBuildBytes(total)}</Var> in use
          </T>
        </Text>
        <View className="h-2 w-full flex-row overflow-hidden rounded-full bg-subtle-strong">
          <View className="h-full bg-primary" style={{ width: share(heavy) }} />
          <View className="h-full bg-primary opacity-50" style={{ width: share(agents ?? 0) }} />
          <View className="h-full bg-foreground-muted opacity-40" style={{ width: share(other) }} />
        </View>
        <View className="flex-row flex-wrap gap-x-4 gap-y-1">
          <Text className="text-xs tabular-nums text-foreground-muted">
            <T>
              Heavy commands <Var>{formatBuildBytes(heavy)}</Var>
            </T>
          </Text>
          {agents === null ? null : (
            <Text className="text-xs tabular-nums text-foreground-muted">
              <T>
                Agents without those <Var>{formatBuildBytes(agents)}</Var>
              </T>
            </Text>
          )}
          <Text className="text-xs tabular-nums text-foreground-muted">
            <T>
              Everything else <Var>{formatBuildBytes(other)}</Var>
            </T>
          </Text>
        </View>
      </View>
      <ListActionRow
        label={gt`Limits`}
        description={describeLimitsInForce(props.page, m)}
        onPress={props.onShowLimits}
      />
    </SettingsSection>
  );
}

interface PartProps {
  readonly environmentId: EnvironmentId;
  readonly page: TurnsPage;
  readonly onError: (notice: Notice) => void;
}

function useReport(onError: PartProps["onError"]) {
  const m = useMessages();
  return (result: AtomCommandResult<unknown, unknown>, message: string) => {
    const description = turnsFailureText(result, m);
    if (description !== null) onError({ message, description });
  };
}

/** Seconds, ticking only while something's time is shown running. */
function useNowSeconds(isTicking: boolean, everyMs = 1_000) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer moves the shown times on, only while a command runs or waits
  useEffect(() => {
    if (!isTicking) return;
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [isTicking, everyMs]);
  return now / 1000;
}

function LinesSection(props: {
  readonly title: string;
  readonly count: number;
  readonly footer?: string;
  /** Said instead of lines. */
  readonly empty: string;
  readonly children: ReactNode;
}) {
  return (
    <SettingsSection
      title={`${props.title} (${props.count})`}
      {...(props.footer === undefined ? {} : { footer: props.footer })}
    >
      {props.count === 0 ? <EmptyRow>{props.empty}</EmptyRow> : props.children}
    </SettingsSection>
  );
}

function NowPart(props: PartProps & { readonly onShowLimits: () => void }) {
  const { environmentId, page, onError } = props;
  const gt = useGT();
  const m = useMessages();
  const report = useReport(onError);
  const canStop = useAtomValue(turnsEnvironment.stop.permissionAtom(environmentId));
  const stop = useAtomCommand(turnsEnvironment.stop);
  const setOff = useAtomCommand(turnsEnvironment.setOff);
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set());
  const now = useNowSeconds(page.commands.length + page.loose.length > 0);
  const open = useOpenLines();
  const [query, setQuery] = useState("");
  const [showsWaiting, setShowsWaiting] = useState(false);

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
  const running = runningLines(page, now, m);
  const waiting = waitingLines(page, now, m);
  const loose = looseLines(page, now, m);
  const titles = useThreadTitles(environmentId, [...running, ...waiting, ...loose]);
  const isSearching = query.trim() !== "";
  const runningFound = searchLines(running, query, titles);
  const waitingFound = searchLines(waiting, query, titles);
  const looseFound = searchLines(loose, query, titles);
  const waitingShown =
    showsWaiting || isSearching ? waitingFound : waitingFound.slice(0, WAITING_SHOWN);
  const foundCount = runningFound.length + waitingFound.length + looseFound.length;
  const shared = { environmentId, titles, open };
  const stopButton = canStop
    ? (line: PageLine, title: string) => {
        const id = line.ids[0] ?? "";
        const isWaiting = line.place !== null;
        return (
          <AskTwiceButton
            line={stopKey(line)}
            label={isWaiting ? gt`Remove` : gt`Stop`}
            question={isWaiting ? gt`Remove it?` : gt`Stop it?`}
            name={title}
            disabled={stoppingIds.has(id)}
            onDo={() => void handleStop(id)}
          />
        );
      }
    : null;
  const withStop = stopButton === null ? {} : { renderAction: stopButton };
  return (
    <>
      {page.off ? (
        <SettingsSection>
          <Text className="px-4 py-3 text-sm text-warning-foreground">
            <T>Taking turns is off on this computer: new commands start at once.</T>
          </Text>
          {canStop ? (
            <ListActionRow label={gt`Turn on`} onPress={() => void handleTurnOn()} />
          ) : null}
        </SettingsSection>
      ) : null}
      <MemorySection environmentId={environmentId} page={page} onShowLimits={props.onShowLimits} />
      <LineSearch label={gt`Find a thread or command`} value={query} onChange={setQuery} />
      {isSearching && foundCount === 0 ? (
        <NoMatches query={query} />
      ) : (
        <>
          <LinesSection
            title={gt`Running`}
            count={runningFound.length}
            empty={isSearching ? gt`Nothing here matches.` : gt`Nothing is running.`}
          >
            <LineRows {...shared} {...withStop} lines={runningFound} />
          </LinesSection>
          <LinesSection
            title={gt`Waiting`}
            count={waitingFound.length}
            empty={isSearching ? gt`Nothing here matches.` : gt`Nothing is waiting.`}
          >
            <LineRows {...shared} {...withStop} lines={waitingShown} />
            <ShowMore
              count={waitingFound.length - waitingShown.length}
              onShow={() => setShowsWaiting(true)}
            />
          </LinesSection>
          {looseFound.length === 0 ? null : (
            <LinesSection
              title={gt`Not in line`}
              count={looseFound.length}
              footer={gt`Large commands that started without taking a turn`}
              empty=""
            >
              <LineRows {...shared} lines={looseFound} />
            </LinesSection>
          )}
        </>
      )}
    </>
  );
}

function AgentsSection({ environmentId, page }: Pick<PartProps, "environmentId" | "page">) {
  const { automaticWorkers, memory } = page.agents;
  const gt = useGT();
  const m = useMessages();
  const settings = useAtomValue(environmentPresentations.presentationsAtom).get(environmentId)
    ?.serverConfig?.settings;
  const canChange = useAtomValue(turnsEnvironment.setLimit.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [isChoosing, setIsChoosing] = useState(false);
  const isOlder = useAtomValue(memoryEnvironment.view(environmentId)).state === "needs-update";
  if (settings === undefined) return null;
  const { agentWorkers } = settings;
  const label = (value: number | null) => describeAgentWorkers(value, automaticWorkers, m);
  const choices = AGENT_WORKER_CHOICES.includes(agentWorkers)
    ? AGENT_WORKER_CHOICES
    : [...AGENT_WORKER_CHOICES, agentWorkers];
  return (
    <SettingsSection
      title={gt`Agents`}
      footer={
        memory === null || !isOlder
          ? undefined
          : gt`One agent and what it starts may use ${{ one: formatBuildBytes(memory.one) }} of memory, all agents together ${{ all: formatBuildBytes(memory.all) }}. This follows the memory of the computer. A command that asked for memory of its own doesn't count.`
      }
    >
      <ListActionRow
        label={gt`Workers for agents' tests and builds`}
        description={gt`How many a .NET build or test run, or a Rust test run, of an agent may start.`}
        detail={label(agentWorkers)}
        disabled={!canChange}
        onPress={() => setIsChoosing(!isChoosing)}
      />
      {isChoosing
        ? choices.map((choice) => (
            <ListChoiceRow
              key={String(choice)}
              label={label(choice)}
              selected={choice === agentWorkers}
              onPress={() => {
                setIsChoosing(false);
                void updateSettings({
                  environmentId,
                  input: { patch: { agentWorkers: choice } },
                });
              }}
            />
          ))
        : null}
    </SettingsSection>
  );
}

function ProjectRows(props: {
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
  const [isOpened, setIsOpened] = useState(false);
  const hasLimits = hasOwnTurnLimits(project);
  const canChange = props.canChange && id !== null;
  return (
    <View>
      {id === null ? (
        <View className="px-4 py-3">
          <Text className="text-base text-foreground">{name}</Text>
          <Text className="text-xs text-foreground-muted">
            <T>A folder that is no project here</T>
          </Text>
        </View>
      ) : (
        <SettingsSwitchRow
          label={name}
          subtitle={
            off
              ? gt`Off: its commands run straight away`
              : hasLimits
                ? gt`Own limits`
                : gt`No limits of its own`
          }
          value={!off}
          disabled={!canChange}
          onValueChange={(value) => props.onSetOff(id, !value)}
        />
      )}
      {submodules === null ? null : (
        <Text className="px-4 pb-2 text-xs text-foreground-muted">{submodules}</Text>
      )}
      {!off && (hasLimits || isOpened) ? (
        <View className="pl-4">
          {turnPlaces(page, project).map((places) => (
            <PlaceRow
              key={places.kind ?? ""}
              places={places}
              project={name}
              first={firstTurnLimit(page, places.kind)}
              canChange={canChange}
              onSet={(count) => id !== null && props.onSetLimit(id, places.kind, count)}
            />
          ))}
        </View>
      ) : canChange && !off ? (
        <View className="items-start px-4 pb-2">
          <Button
            size="compact"
            label={gt`Set a limit`}
            accessibilityLabel={gt`Set a limit for ${{ name }}`}
            onPress={() => setIsOpened(true)}
          />
        </View>
      ) : null}
    </View>
  );
}

function LimitsPart({ environmentId, page, onError }: PartProps) {
  const gt = useGT();
  const m = useMessages();
  const report = useReport(onError);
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
      <SettingsSection>
        <SettingsSwitchRow
          label={gt`Take turns`}
          subtitle={
            page.off
              ? gt`Off. New commands on this computer start at once.`
              : gt`Heavy commands wait until this computer has room for them.`
          }
          value={!page.off}
          disabled={!isAllowed}
          onValueChange={(value) => void handleOff(null, !value)}
        />
      </SettingsSection>
      <EveryComputer />
      <SettingsSection
        title={gt`How many may run at once`}
        footer={keptElsewhere ?? gt`A change counts at once, also for what waits already`}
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
      </SettingsSection>
      <AgentsSection environmentId={environmentId} page={page} />
      <MemoryLimits environmentId={environmentId} turns={page} onError={onError} />
      {page.projects.length === 0 ? null : (
        <SettingsSection
          title={gt`Projects`}
          footer={gt`A project's own limits count besides those of the computer.`}
        >
          {page.projects.map((project) => (
            <ProjectRows
              key={`${project.id ?? ""} ${project.name}`}
              project={project}
              page={page}
              canChange={canChange}
              onSetOff={(id, off) => void handleOff(id, off)}
              onSetLimit={(id, kind, count) => void handleLimit(id, kind, count)}
            />
          ))}
        </SettingsSection>
      )}
    </>
  );
}

function EndedPart(
  props: Pick<PartProps, "environmentId" | "page"> & {
    readonly os: ExecutionEnvironmentPlatformOs;
  },
) {
  const { environmentId, page, os } = props;
  const gt = useGT();
  const m = useMessages();
  const [filter, setFilter] = useState<"all" | "failed">("all");
  const [query, setQuery] = useState("");
  const [showsAll, setShowsAll] = useState(false);
  const open = useOpenLines();
  const all = endedLines(page, useNowSeconds(true, 30_000), m, os);
  const failed = all.filter(isFailedLine);
  const titles = useThreadTitles(environmentId, all);
  const lines = searchLines(filter === "failed" ? failed : all, query, titles);
  const isSearching = query.trim() !== "";
  const shown = showsAll || isSearching ? lines : lines.slice(0, ENDED_SHOWN);
  return (
    <>
      <SegmentedControl
        options={[
          { value: "all", label: gt`All` },
          { value: "failed", label: `${gt`Failed`} ${failed.length}` },
        ]}
        selected={filter}
        onSelect={setFilter}
      />
      <LineSearch label={gt`Find a thread or command`} value={query} onChange={setQuery} />
      {lines.length === 0 && isSearching ? (
        <NoMatches query={query} />
      ) : (
        <SettingsSection>
          {lines.length === 0 ? (
            <EmptyRow>
              {all.length === 0 ? <T>Nothing has ended yet.</T> : <T>Nothing failed.</T>}
            </EmptyRow>
          ) : null}
          <LineRows environmentId={environmentId} titles={titles} open={open} lines={shown} />
          <ShowMore count={lines.length - shown.length} onShow={() => setShowsAll(true)} />
        </SettingsSection>
      )}
    </>
  );
}

/** A shortcut that sets each computer. The lines under it tell where they differ afterwards. */
function EveryComputer() {
  const gt = useGT();
  const m = useMessages();
  const computers = useAtomValue(turnsEnvironment.computers);
  const setOff = useAtomCommand(turnsEnvironment.setOff);
  const [failed, setFailed] = useState<ReadonlyArray<string>>([]);
  if (computers.length < 2) return null;
  const handleAll = async (off: boolean) =>
    setFailed(await setTurnsOffEverywhere(computers, off, setOff));
  const lines = [
    ...describeTurnsComputers(computers, m),
    ...(failed.length === 0 ? [] : [gt`Could not be changed: ${{ names: failed.join(", ") }}`]),
  ];
  return (
    <SettingsSection title={gt`All computers`} footer={lines.join("\n")}>
      <ListActionRow label={gt`Take turns everywhere`} onPress={() => void handleAll(false)} />
      <ListActionRow label={gt`Turn off everywhere`} onPress={() => void handleAll(true)} />
    </SettingsSection>
  );
}

function StateMessage(props: { readonly title: string; readonly detail: string }) {
  return (
    <View className="gap-2 py-12">
      <Text className="text-center text-base font-t3-medium text-foreground">{props.title}</Text>
      <Text className="text-center text-sm text-foreground-muted">{props.detail}</Text>
    </View>
  );
}

function ComputerBody(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly part: Part;
  readonly onShowLimits: () => void;
  readonly onError: (notice: Notice) => void;
}) {
  const { environmentId, label, part, onError } = props;
  const m = useMessages();
  const view = useAtomValue(turnsEnvironment.view(environmentId));
  if (view.state === "loading") {
    return (
      <Text className="py-12 text-center text-sm text-foreground-muted">
        <T>Loading…</T>
      </Text>
    );
  }
  // An older server may still have that queue, and it only shows up here.
  const olderQueue =
    part === "now" && view.state !== "offline" ? (
      <OlderBuildQueue environmentId={environmentId} onError={onError} />
    ) : null;
  if (view.state === "ok" && part === "ended" && view.page.memoryEnds.length > 0) {
    return <EndedPart environmentId={environmentId} page={view.page} os={view.os} />;
  }
  if (view.state !== "ok" || view.page.status !== "ok") {
    const state = view.state === "ok" ? "not-installed" : view.state;
    return (
      <>
        <StateMessage
          {...describeTurnsState(state, label, m, view.state === "ok" ? view.os : undefined)}
        />
        {part === "limits" ? <EveryComputer /> : null}
        {part === "limits" && view.state === "ok" ? (
          <>
            <AgentsSection environmentId={environmentId} page={view.page} />
            <MemoryLimits environmentId={environmentId} turns={view.page} onError={onError} />
          </>
        ) : null}
        {olderQueue}
      </>
    );
  }
  const { page } = view;
  if (part === "limits") {
    return <LimitsPart environmentId={environmentId} page={page} onError={onError} />;
  }
  if (part === "ended") return <EndedPart environmentId={environmentId} page={page} os={view.os} />;
  return (
    <>
      <NowPart
        environmentId={environmentId}
        page={page}
        onShowLimits={props.onShowLimits}
        onError={onError}
      />
      {olderQueue}
    </>
  );
}

/** The parts of the page, with quiet marks for what goes on in them. */
function PartTabs(props: {
  readonly environmentId: EnvironmentId;
  readonly part: AnyPart;
  readonly onSelect: (part: AnyPart) => void;
}) {
  const { environmentId, part } = props;
  const m = useMessages();
  const view = useAtomValue(turnsEnvironment.view(environmentId));
  const overview = useAtomValue(storageEnvironment.brief(environmentId));
  const page = view.state === "ok" ? view.page : null;
  // Failures count from when the page was opened, or Ended looked at, by that computer's clock.
  const [seenEnd, setSeenEnd] = useState<number | null>(null);
  const newest = page === null ? null : newestEnd(page);
  if (newest !== null && newest !== seenEnd && (seenEnd === null || part === "ended"))
    setSeenEnd(newest);
  const marks = partMarks(page, overview, seenEnd, m);
  return (
    <SegmentedControl
      options={PARTS.map(({ value, label }) => ({
        value,
        ...(value === "limits" ? { label: m(label) } : markedName(m(label), marks[value])),
      }))}
      selected={part}
      onSelect={props.onSelect}
    />
  );
}

export function BuildsRouteScreen(props?: {
  readonly workspace?: boolean;
  readonly headerTrailing?: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const barOverlap = useBarOverlap();
  const headerOnly = use(NativeWorkspaceTabActivityContext)?.headerOnly === true;
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [part, setPart] = useState<AnyPart>("now");
  const [errorNotice, setErrorNotice] = useState<Notice | null>(null);

  const environments = [...presentations].map(([environmentId, presentation]) => ({
    environmentId,
    label: presentation.entry.target.label,
    connected: presentation.connection.phase === "connected",
  }));

  const resolved =
    (selectedEnvironmentId !== null
      ? environments.find((env) => env.environmentId === selectedEnvironmentId)
      : undefined) ??
    environments.find((env) => env.connected) ??
    environments[0];

  const envMenu =
    environments.length > 1
      ? {
          title: gt`Computer`,
          icon: "desktopcomputer" as const,
          items: environments.map((env) => ({
            id: env.environmentId,
            title: env.label,
            selected: resolved?.environmentId === env.environmentId,
            onPress: () => setSelectedEnvironmentId(env.environmentId),
          })),
        }
      : undefined;

  return (
    <SettingsScreen
      title={gt({ context: "screen title" })`Builds`}
      menus={envMenu ? [envMenu] : undefined}
      trailing={props?.headerTrailing}
      workspaceRoot={props?.workspace}
    >
      {headerOnly ? null : (
        <View className="flex-1" style={{ paddingTop: barOverlap }}>
          {resolved === undefined ? null : (
            <View
              className="w-full self-center px-5 pt-3 pb-1"
              style={{ maxWidth: MAX_CONTENT_WIDTH + 40 }}
            >
              <PartTabs
                key={resolved.environmentId}
                environmentId={resolved.environmentId}
                part={part}
                onSelect={setPart}
              />
            </View>
          )}
          <ScrollView
            contentInsetAdjustmentBehavior="never"
            className="flex-1"
            contentContainerClassName="px-5 pt-4"
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
          >
            <View className="w-full self-center" style={{ maxWidth: MAX_CONTENT_WIDTH }}>
              {resolved === undefined ? (
                <Text className="py-12 text-center text-base text-foreground-muted">
                  <T>Connect an environment to see builds.</T>
                </Text>
              ) : (
                <View className="gap-4">
                  {part === "storage" ? (
                    <StoragePart
                      key={resolved.environmentId}
                      environmentId={resolved.environmentId}
                      onError={setErrorNotice}
                    />
                  ) : (
                    <ComputerBody
                      key={resolved.environmentId}
                      environmentId={resolved.environmentId}
                      label={resolved.label}
                      part={part}
                      onShowLimits={() => setPart("limits")}
                      onError={setErrorNotice}
                    />
                  )}
                </View>
              )}
            </View>
          </ScrollView>
          {errorNotice !== null ? (
            <View
              pointerEvents="box-none"
              className="absolute inset-x-4"
              style={{ bottom: Math.max(insets.bottom, 16) + 12 }}
            >
              <Toast
                tone="danger"
                message={errorNotice.message}
                description={errorNotice.description}
                onDismiss={() => setErrorNotice(null)}
              />
            </View>
          ) : null}
        </View>
      )}
    </SettingsScreen>
  );
}
