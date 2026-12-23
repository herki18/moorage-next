import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatCompactRelativeElapsed } from "@t3tools/client-runtime/relative-time";
import { formatBuildBytes } from "@t3tools/client-runtime/state/builds";
import { agentsMemoryInUse } from "@t3tools/client-runtime/state/moorage-memory";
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
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import type { TurnCommand, TurnProject, TurnsPage } from "@t3tools/contracts/moorageTurns";
import { T, Var, msg, useGT, useMessages } from "gt-react-native";
import { use, useEffect, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Toast } from "../../components/ui/Toast";
import { cn } from "../../lib/cn";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { memoryEnvironment, turnsEnvironment } from "../../state/builds";
import { useQuietThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { MemoryLimits } from "./MemoryLimits";
import { OlderBuildQueue } from "./OlderBuildQueue";
import { StoragePart } from "./StoragePart";

const MAX_CONTENT_WIDTH = 960;
const ENDED_SHOWN = 10;
const PARTS = [
  { value: "now", label: msg({ context: "what runs and waits at this moment" })`Now` },
  { value: "limits", label: msg("Limits") },
  { value: "ended", label: msg("Ended") },
  { value: "storage", label: msg("Storage") },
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

function MemorySection(props: { readonly environmentId: EnvironmentId; readonly page: TurnsPage }) {
  const gt = useGT();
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
    </SettingsSection>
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
  readonly unknownThread: string;
  readonly facts: string;
  readonly details?: string | null;
  readonly note?: string | null;
  readonly isNoteWarning?: boolean;
  readonly action?: ReactNode;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId } = props;
  const { project, program, thread, command, kind } = props.command;
  const shell = useQuietThreadShell(
    thread === undefined || thread === null ? null : scopeThreadRef(environmentId, thread),
  );
  return (
    <View className="gap-1 px-4 py-3">
      {thread === undefined ? (
        <Text className="text-sm font-t3-medium text-foreground">{project}</Text>
      ) : thread === null ? (
        <Text className="text-sm text-foreground-muted">{props.unknownThread}</Text>
      ) : (
        <Pressable
          accessibilityRole="link"
          className="active:opacity-70"
          onPress={() =>
            navigation.dispatch(StackActions.push("Thread", { environmentId, threadId: thread }))
          }
        >
          <Text className="text-sm font-t3-medium text-primary-text" numberOfLines={1}>
            {shell?.title.trim() || gt`a thread`}
          </Text>
        </Pressable>
      )}
      <Text className="text-xs text-foreground-muted">
        {[...(thread === undefined ? [] : [project]), ...(kind === undefined ? [] : [kind])]
          .concat((command ?? program) === "" ? [] : "")
          .join(" · ")}
        <Text className="font-mono text-xs text-foreground">{command ?? program}</Text>
      </Text>
      <View className="flex-row items-center justify-between gap-3">
        <View className="min-w-0 flex-1 gap-1">
          <Text className="text-xs tabular-nums text-foreground-muted">{props.facts}</Text>
          {props.details ? (
            <Text className="text-xs text-foreground-muted">{props.details}</Text>
          ) : null}
          {props.note ? (
            <Text
              className={cn(
                "text-xs",
                props.isNoteWarning ? "text-warning-foreground" : "text-foreground-muted",
              )}
            >
              {props.note}
            </Text>
          ) : null}
        </View>
        {props.action}
      </View>
    </View>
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

function NowPart({ environmentId, page, onError }: PartProps) {
  const gt = useGT();
  const m = useMessages();
  const report = useReport(onError);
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
        size="compact"
        tone="danger"
        label={started === null ? gt`Remove` : gt`Stop`}
        loading={stoppingIds.has(id)}
        onPress={() => void handleStop(id)}
      />
    ) : null;

  const running = page.commands.filter((command) => command.started !== null);
  const waiting = page.commands.filter((command) => command.started === null);
  const notFromThread = gt`Not from a thread`;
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
      <MemorySection environmentId={environmentId} page={page} />
      <SettingsSection title={gt`Running (${{ count: running.length }})`}>
        {running.length === 0 ? (
          <EmptyRow>
            <T>Nothing is running.</T>
          </EmptyRow>
        ) : (
          running.map((command) => {
            const used = formatBuildBytes(command.used ?? 0);
            const memory =
              command.asks === null
                ? used
                : gt`${{ used }} of ${{ asks: formatBuildBytes(command.asks) }}`;
            return (
              <CommandRow
                key={command.id}
                environmentId={environmentId}
                command={command}
                unknownThread={notFromThread}
                facts={`${formatTurnSeconds(now - (command.started ?? now))} · ${memory}`}
                details={describeTurnNeeds(command, m)}
                note={describeTurnStall(command, now, m)}
                isNoteWarning
                action={stopButton(command)}
              />
            );
          })
        )}
      </SettingsSection>
      <SettingsSection title={gt`Waiting (${{ count: waiting.length }})`}>
        {waiting.length === 0 ? (
          <EmptyRow>
            <T>Nothing is waiting.</T>
          </EmptyRow>
        ) : (
          waiting.map((command, index) => (
            <CommandRow
              key={command.id}
              environmentId={environmentId}
              command={command}
              unknownThread={notFromThread}
              facts={gt`waited ${{ duration: formatTurnSeconds(now - command.asked) }}`}
              details={describeTurnNeeds(command, m)}
              note={describeTurnWait(index + 1, command.why, m)}
              action={stopButton(command)}
            />
          ))
        )}
      </SettingsSection>
      {page.loose.length === 0 ? null : (
        <SettingsSection
          title={gt`Not in line (${{ count: page.loose.length }})`}
          footer={gt`Large commands that started without taking a turn`}
        >
          {page.loose.map((command) => (
            <CommandRow
              key={command.pid}
              environmentId={environmentId}
              command={command}
              unknownThread={gt`Unknown thread`}
              facts={`${formatTurnSeconds(now - command.started)} · ${formatBuildBytes(command.used)}`}
            />
          ))}
        </SettingsSection>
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
  const [showsAll, setShowsAll] = useState(false);
  const all = endedOnComputer(page);
  const ended = showsAll ? all : all.slice(0, ENDED_SHOWN);
  const now = useNowSeconds(true, 30_000);
  const ago = (at: number) => formatCompactRelativeElapsed(Math.max(0, now - at) * 1000, m);
  return (
    <SettingsSection>
      {ended.length === 0 ? (
        <EmptyRow>
          <T>Nothing has ended yet.</T>
        </EmptyRow>
      ) : (
        ended.map((item) =>
          item.type === "memory" ? (
            <CommandRow
              key={`${item.at} ${item.end.agent} ${item.end.thread ?? ""}`}
              environmentId={environmentId}
              command={{
                project: item.end.agent,
                program: endedProgram(item.end),
                ...(item.end.thread === undefined ? {} : { thread: item.end.thread }),
              }}
              unknownThread={gt`Unknown thread`}
              facts={ago(item.at)}
              note={describeAgentMemoryEnd(item.end, m, os)}
            />
          ) : (
            <CommandRow
              key={item.command.id}
              environmentId={environmentId}
              command={item.command}
              unknownThread={gt`Not from a thread`}
              facts={[ago(item.at), ...describeTurnUse(item.command, now, m)].join(" · ")}
              note={describeTurnEnd(item.command, m)}
            />
          ),
        )
      )}
      {all.length > ended.length ? (
        <ListActionRow label={gt`Show more`} onPress={() => setShowsAll(true)} />
      ) : null}
    </SettingsSection>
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
      <NowPart environmentId={environmentId} page={page} onError={onError} />
      {olderQueue}
    </>
  );
}

export function BuildsRouteScreen(props?: {
  readonly workspace?: boolean;
  readonly headerTrailing?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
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
        <View className="flex-1">
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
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
                  <SegmentedControl
                    options={PARTS.map(({ value, label }) => ({ value, label: m(label) }))}
                    selected={part}
                    onSelect={setPart}
                  />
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
