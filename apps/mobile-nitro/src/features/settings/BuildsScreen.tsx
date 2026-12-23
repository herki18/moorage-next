import { useAtomValue } from "@effect/atom-react";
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
import { runAtomCommand, type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import type { TurnCommand, TurnProject, TurnsPage } from "@t3tools/contracts/moorageTurns";
import { msg } from "gt-i18n";
import { useEffect, useState, type ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { memoryEnvironment, turnsEnvironment } from "../../state/builds.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { ActionRow, ChoiceRow, Note, SettingsPage, TextBlock, ToggleRow } from "./controls.tsx";
import { MemoryLimits } from "./MemoryLimits.tsx";
import { OlderBuildQueue } from "./OlderBuildQueue.tsx";
import { StoragePart } from "./StoragePart.tsx";

const ENDED_SHOWN = 10;
const NO_THREAD = ThreadId.make("_");
const PARTS = [
  { value: "now", label: msg({ context: "what runs and waits at this moment" })`Now` },
  { value: "limits", label: msg("Limits") },
  { value: "ended", label: msg("Ended") },
  { value: "storage", label: msg("Storage") },
] as const;
type AnyPart = (typeof PARTS)[number]["value"];
type Part = Exclude<AnyPart, "storage">;

function TextButton(props: {
  readonly title: string;
  readonly isDanger?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable onPress={props.onPress} disabled={props.disabled === true}>
      <View
        layout={{ minWidth: 40, minHeight: 40, alignItems: "center", justifyContent: "center" }}
      >
        <Text
          fontSize={15}
          color={
            props.disabled === true
              ? theme.tertiary
              : props.isDanger === true
                ? theme.danger
                : theme.primary
          }
          numberOfLines={1}
        >
          {props.title}
        </Text>
      </View>
    </Pressable>
  );
}

const NOTHING_TO_SELECT = () => undefined;

/** A sign with a spoken name: text drawn by Nitro has none, the native button over it does. */
function GlyphButton(props: {
  readonly glyph: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const isDisabled = props.disabled === true;
  return (
    <View layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}>
      <Text fontSize={15} color={isDisabled ? theme.tertiary : theme.primary} numberOfLines={1}>
        {props.glyph}
      </Text>
      {isDisabled ? null : (
        <MenuOverlay
          items={[]}
          onSelect={NOTHING_TO_SELECT}
          onPress={props.onPress}
          accessibilityTitle={props.label}
        />
      )}
    </View>
  );
}

function PlaceRow(props: {
  /** Named by the buttons when the limit is one project's own. */
  readonly project?: string;
  readonly places: TurnPlaces;
  readonly isComputers: boolean;
  /** A total that nobody set follows the computer, and there is nothing to remove. */
  readonly isAutomatic?: boolean;
  readonly first: number;
  readonly canChange: boolean;
  readonly onSet: (count: number | null) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { kind, count } = props.places;
  const label = turnKindLabel(kind, m);
  const name = props.project === undefined ? label : `${props.project}: ${label}`;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: props.isComputers ? 18 : 34,
        paddingRight: 18,
        paddingTop: 6,
        paddingBottom: 6,
      }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={15} color={theme.foreground} numberOfLines={1}>
          {turnKindLabel(kind, m)}
        </Text>
        <Text fontSize={13} color={theme.muted} numberOfLines={0}>
          {props.isAutomatic === true
            ? `${describeTurnPlaces(props.places, m)} · ${m(msg("as many as suit this computer"))}`
            : describeTurnPlaces(props.places, m)}
        </Text>
      </View>
      {!props.canChange ? null : count === null ? (
        <TextButton title={m(msg("Set a limit"))} onPress={() => props.onSet(props.first)} />
      ) : (
        <>
          {props.isAutomatic === true ? null : (
            <View layout={{ marginRight: 20 }}>
              <GlyphButton
                glyph="×"
                label={m(msg`Remove the limit for ${{ name }}`)}
                onPress={() => props.onSet(null)}
              />
            </View>
          )}
          <GlyphButton
            glyph="−"
            label={m(msg`Fewer: ${{ name }}`)}
            disabled={count === 0}
            onPress={() => props.onSet(count - 1)}
          />
          <Text fontSize={16} color={theme.foreground} numberOfLines={1}>
            {String(count)}
          </Text>
          <GlyphButton
            glyph="+"
            label={m(msg`More: ${{ name }}`)}
            onPress={() => props.onSet(count + 1)}
          />
        </>
      )}
    </View>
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
  const m = useMessages();
  const theme = useTheme();
  const { environmentId } = props;
  const { project, program, thread, command, kind } = props.command;
  const shell = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(
      scopeThreadRef(environmentId, thread ?? NO_THREAD),
    ),
  );
  const words = [
    ...(thread === undefined ? [] : [project]),
    ...(kind === undefined ? [] : [kind]),
    command ?? program,
  ];
  return (
    <View layout={{ gap: 4, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      {thread === undefined || thread === null ? (
        <Text
          fontSize={15}
          color={thread === undefined ? theme.foreground : theme.muted}
          numberOfLines={1}
        >
          {thread === undefined ? project : props.unknownThread}
        </Text>
      ) : (
        <Pressable onPress={() => openAppLink({ kind: "thread", environmentId, threadId: thread })}>
          <Text fontSize={15} color={theme.primary} numberOfLines={1}>
            {shell?.title.trim() || m(msg("a thread"))}
          </Text>
        </Pressable>
      )}
      <Text fontSize={13} color={theme.muted} numberOfLines={3}>
        {words.filter((word) => word !== "").join(" · ")}
      </Text>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View layout={{ flex: 1, gap: 4 }}>
          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            {props.details ? `${props.facts}\n${props.details}` : props.facts}
          </Text>
          {props.note ? (
            <Text
              fontSize={12}
              color={props.isNoteWarning === true ? theme.warning : theme.muted}
              numberOfLines={0}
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

function report(result: AtomCommandResult<unknown, unknown>, title: string) {
  const description = turnsFailureText(result, mNow);
  if (description !== null) void showAlert(title, description);
}

const switchOff = async (
  environmentId: EnvironmentId,
  project: ProjectId | null,
  off: boolean,
): Promise<void> => {
  const target = { environmentId, input: { project, off } };
  const result = await runAtomCommand(appAtomRegistry, turnsEnvironment.setOff, target);
  report(result, mNow(msg("Could not switch it")));
};

/** Seconds, ticking only while something's time is shown running. */
function useNowSeconds(isTicking: boolean, everyMs = 1_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!isTicking) return;
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [isTicking, everyMs]);
  return now / 1000;
}

interface PartProps {
  readonly environmentId: EnvironmentId;
  readonly page: TurnsPage;
}

function NowPart({ environmentId, page }: PartProps) {
  const m = useMessages();
  const canStop = useAtomValue(turnsEnvironment.stop.permissionAtom(environmentId));
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set());
  const now = useNowSeconds(page.commands.length + page.loose.length > 0);

  const handleStop = async (id: string) => {
    setStoppingIds((ids) => new Set(ids).add(id));
    const target = { environmentId, input: { id } };
    const result = await runAtomCommand(appAtomRegistry, turnsEnvironment.stop, target);
    setStoppingIds((ids) => new Set([...ids].filter((other) => other !== id)));
    report(result, mNow(msg("Could not stop the command")));
  };
  const stopButton = ({ id, started }: TurnCommand) =>
    canStop ? (
      <TextButton
        title={started === null ? m(msg("Remove")) : m(msg("Stop"))}
        isDanger
        disabled={stoppingIds.has(id)}
        onPress={() => void handleStop(id)}
      />
    ) : null;

  const agentsUse = agentsMemoryInUse(useAtomValue(memoryEnvironment.view(environmentId)));
  const memory = turnsMemory(page, agentsUse);
  const inUse = formatBuildBytes(memory.heavy + (memory.agents ?? 0) + memory.other);
  const total = formatBuildBytes(memory.total);
  const heavy = formatBuildBytes(memory.heavy);
  const other = formatBuildBytes(memory.other);
  const running = page.commands.filter((command) => command.started !== null);
  const waiting = page.commands.filter((command) => command.started === null);
  const notFromThread = m(msg("Not from a thread"));
  return (
    <>
      {page.off ? (
        <GroupedSection>
          <TextBlock
            lines={[m(msg("Taking turns is off on this computer: new commands start at once."))]}
          />
          {canStop ? (
            <ActionRow
              icon="play.fill"
              title={m(msg("Turn on"))}
              onPress={() => void switchOff(environmentId, null, false)}
            />
          ) : null}
        </GroupedSection>
      ) : null}
      <GroupedSection title={m(msg("Memory"))}>
        <TextBlock
          title={m(msg`${{ used: inUse }} of ${{ total }} in use`)}
          lines={[
            memory.agents === null
              ? m(msg`Heavy commands ${{ heavy }}, everything else ${{ other }}`)
              : m(
                  msg`Heavy commands ${{ heavy }}, agents without those ${{ agents: formatBuildBytes(memory.agents) }}, everything else ${{ other }}`,
                ),
          ]}
        />
      </GroupedSection>
      <GroupedSection title={m(msg`Running (${{ count: running.length }})`)}>
        {running.length === 0 ? (
          <TextBlock lines={[m(msg("Nothing is running."))]} />
        ) : (
          running.map((command) => {
            const used = formatBuildBytes(command.used ?? 0);
            const share =
              command.asks === null
                ? used
                : m(msg`${{ used }} of ${{ asks: formatBuildBytes(command.asks) }}`);
            return (
              <CommandRow
                key={command.id}
                environmentId={environmentId}
                command={command}
                unknownThread={notFromThread}
                facts={`${formatTurnSeconds(now - (command.started ?? now))} · ${share}`}
                details={describeTurnNeeds(command, m)}
                note={describeTurnStall(command, now, m)}
                isNoteWarning
                action={stopButton(command)}
              />
            );
          })
        )}
      </GroupedSection>
      <GroupedSection title={m(msg`Waiting (${{ count: waiting.length }})`)}>
        {waiting.length === 0 ? (
          <TextBlock lines={[m(msg("Nothing is waiting."))]} />
        ) : (
          waiting.map((command, index) => (
            <CommandRow
              key={command.id}
              environmentId={environmentId}
              command={command}
              unknownThread={notFromThread}
              facts={m(msg`waited ${{ duration: formatTurnSeconds(now - command.asked) }}`)}
              details={describeTurnNeeds(command, m)}
              note={describeTurnWait(index + 1, command.why, m)}
              action={stopButton(command)}
            />
          ))
        )}
      </GroupedSection>
      {page.loose.length === 0 ? null : (
        <GroupedSection
          title={m(msg`Not in line (${{ count: page.loose.length }})`)}
          footer={m(msg("Large commands that started without taking a turn"))}
        >
          {page.loose.map((command) => (
            <CommandRow
              key={command.pid}
              environmentId={environmentId}
              command={command}
              unknownThread={m(msg("Unknown thread"))}
              facts={`${formatTurnSeconds(now - command.started)} · ${formatBuildBytes(command.used)}`}
            />
          ))}
        </GroupedSection>
      )}
    </>
  );
}

function AgentsSection({ environmentId, page }: PartProps) {
  const { automaticWorkers, memory } = page.agents;
  const m = useMessages();
  const settings = useAtomValue(environmentPresentations.presentationsAtom).get(environmentId)
    ?.serverConfig?.settings;
  const canChange = useAtomValue(turnsEnvironment.setLimit.permissionAtom(environmentId));
  const [isChoosing, setIsChoosing] = useState(false);
  const isOlder = useAtomValue(memoryEnvironment.view(environmentId)).state === "needs-update";
  if (settings === undefined) return null;
  const { agentWorkers } = settings;
  const label = (value: number | null) => describeAgentWorkers(value, automaticWorkers, m);
  const choices = AGENT_WORKER_CHOICES.includes(agentWorkers)
    ? AGENT_WORKER_CHOICES
    : [...AGENT_WORKER_CHOICES, agentWorkers];
  const memoryText =
    memory === null || !isOlder
      ? null
      : m(
          msg`One agent and what it starts may use ${{ one: formatBuildBytes(memory.one) }} of memory, all agents together ${{ all: formatBuildBytes(memory.all) }}. This follows the memory of the computer. A command that asked for memory of its own doesn't count.`,
        );
  return (
    <GroupedSection
      title={m(msg("Agents"))}
      {...(memoryText === null ? {} : { footer: memoryText })}
    >
      <TextBlock
        title={m(msg("Workers for agents' tests and builds"))}
        lines={[
          m(msg("How many a .NET build or test run, or a Rust test run, of an agent may start.")),
        ]}
      />
      {isChoosing ? (
        choices.map((choice) => (
          <ChoiceRow
            key={String(choice)}
            title={label(choice)}
            selected={choice === agentWorkers}
            onPress={() => {
              setIsChoosing(false);
              void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
                environmentId,
                input: { patch: { agentWorkers: choice } },
              });
            }}
          />
        ))
      ) : (
        <ActionRow
          icon="chevron.down"
          title={label(agentWorkers)}
          disabled={!canChange}
          onPress={() => setIsChoosing(true)}
        />
      )}
    </GroupedSection>
  );
}

function ProjectRows(props: {
  readonly project: TurnProject;
  readonly page: TurnsPage;
  readonly canChange: boolean;
  readonly onSetOff: (id: ProjectId, off: boolean) => void;
  readonly onSetLimit: (id: ProjectId, kind: string | null, count: number | null) => void;
}) {
  const m = useMessages();
  const { project, page } = props;
  const { id, name, off } = project;
  const submodules = describeSubmodules(project, m);
  const [isOpened, setIsOpened] = useState(false);
  const hasLimits = hasOwnTurnLimits(project);
  const canChange = props.canChange && id !== null;
  return (
    <View>
      {id === null ? (
        <TextBlock title={name} lines={[m(msg("A folder that is no project here"))]} />
      ) : (
        <ToggleRow
          title={name}
          description={
            off
              ? m(msg("Off: its commands run straight away"))
              : hasLimits
                ? m(msg("Own limits"))
                : m(msg("No limits of its own"))
          }
          value={!off}
          disabled={!canChange}
          onChange={(value) => props.onSetOff(id, !value)}
        />
      )}
      {submodules === null ? null : <TextBlock lines={[submodules]} />}
      {!off && (hasLimits || isOpened) ? (
        turnPlaces(page, project).map((places) => (
          <PlaceRow
            key={places.kind ?? ""}
            places={places}
            project={name}
            isComputers={false}
            first={firstTurnLimit(page, places.kind)}
            canChange={canChange}
            onSet={(count) => id !== null && props.onSetLimit(id, places.kind, count)}
          />
        ))
      ) : canChange && !off ? (
        <View layout={{ paddingLeft: 18, alignItems: "flex-start" }}>
          <TextButton title={m(msg("Set a limit"))} onPress={() => setIsOpened(true)} />
        </View>
      ) : null}
    </View>
  );
}

function LimitsPart({ environmentId, page }: PartProps) {
  const m = useMessages();
  const isAllowed = useAtomValue(turnsEnvironment.setLimit.permissionAtom(environmentId));
  const keptElsewhere = describeLimitsKeptBy(page.limitsKeptBy, m);
  const canChange = isAllowed && keptElsewhere === null;

  const handleLimit = async (
    project: ProjectId | null,
    kind: string | null,
    count: number | null,
  ) => {
    const target = { environmentId, input: { project, kind, count } };
    const result = await runAtomCommand(appAtomRegistry, turnsEnvironment.setLimit, target);
    report(result, mNow(msg("Could not change the limit")));
  };

  return (
    <>
      <GroupedSection>
        <ToggleRow
          title={m(msg("Take turns"))}
          description={
            page.off
              ? m(msg("Off. New commands on this computer start at once."))
              : m(msg("Heavy commands wait until this computer has room for them."))
          }
          value={!page.off}
          disabled={!isAllowed}
          onChange={(value) => void switchOff(environmentId, null, !value)}
        />
      </GroupedSection>
      <EveryComputer />
      <GroupedSection
        title={m(msg("How many may run at once"))}
        footer={keptElsewhere ?? m(msg("A change counts at once, also for what waits already"))}
      >
        {turnPlaces(page, null).map((places) => (
          <PlaceRow
            key={places.kind ?? ""}
            places={places}
            isComputers
            isAutomatic={places.kind === null && page.isTotalAutomatic}
            first={firstTurnLimit(page, places.kind)}
            canChange={canChange}
            onSet={(count) => void handleLimit(null, places.kind, count)}
          />
        ))}
      </GroupedSection>
      <AgentsSection environmentId={environmentId} page={page} />
      <MemoryLimits environmentId={environmentId} turns={page} />
      {page.projects.length === 0 ? null : (
        <GroupedSection
          title={m(msg("Projects"))}
          footer={m(msg("A project's own limits count besides those of the computer."))}
        >
          {page.projects.map((project) => (
            <ProjectRows
              key={`${project.id ?? ""} ${project.name}`}
              project={project}
              page={page}
              canChange={canChange}
              onSetOff={(id, off) => void switchOff(environmentId, id, off)}
              onSetLimit={(id, kind, count) => void handleLimit(id, kind, count)}
            />
          ))}
        </GroupedSection>
      )}
    </>
  );
}

function EndedPart(props: PartProps & { readonly os: ExecutionEnvironmentPlatformOs }) {
  const { environmentId, page, os } = props;
  const m = useMessages();
  const [showsAll, setShowsAll] = useState(false);
  const all = endedOnComputer(page);
  const ended = showsAll ? all : all.slice(0, ENDED_SHOWN);
  const now = useNowSeconds(true, 30_000);
  const ago = (at: number) => formatCompactRelativeElapsed(Math.max(0, now - at) * 1000, m);
  return (
    <GroupedSection>
      {ended.length === 0 ? (
        <TextBlock lines={[m(msg("Nothing has ended yet."))]} />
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
              unknownThread={m(msg("Unknown thread"))}
              facts={ago(item.at)}
              note={describeAgentMemoryEnd(item.end, m, os)}
            />
          ) : (
            <CommandRow
              key={item.command.id}
              environmentId={environmentId}
              command={item.command}
              unknownThread={m(msg("Not from a thread"))}
              facts={[ago(item.at), ...describeTurnUse(item.command, now, m)].join(" · ")}
              note={describeTurnEnd(item.command, m)}
            />
          ),
        )
      )}
      {all.length > ended.length ? (
        <ActionRow
          icon="chevron.down"
          title={m(msg("Show more"))}
          onPress={() => setShowsAll(true)}
        />
      ) : null}
    </GroupedSection>
  );
}

/** A shortcut that sets each computer. The lines under it tell where they differ afterwards. */
function EveryComputer() {
  const m = useMessages();
  const computers = useAtomValue(turnsEnvironment.computers);
  if (computers.length < 2) return null;
  const handleAll = async (off: boolean) => {
    const failed = await setTurnsOffEverywhere(computers, off, (target) =>
      runAtomCommand(appAtomRegistry, turnsEnvironment.setOff, target),
    );
    if (failed.length > 0) {
      void showAlert(
        mNow(msg("All computers")),
        mNow(msg`Could not be changed: ${{ names: failed.join(", ") }}`),
      );
    }
  };
  return (
    <GroupedSection
      title={m(msg("All computers"))}
      footer={describeTurnsComputers(computers, m).join("\n")}
    >
      <ActionRow
        icon="play.fill"
        title={m(msg("Take turns everywhere"))}
        onPress={() => void handleAll(false)}
      />
      <ActionRow
        icon="pause.fill"
        title={m(msg("Turn off everywhere"))}
        onPress={() => void handleAll(true)}
      />
    </GroupedSection>
  );
}

function ComputerBody(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly part: Part;
}) {
  const { environmentId, label, part } = props;
  const m = useMessages();
  const view = useAtomValue(turnsEnvironment.view(environmentId));
  if (view.state === "loading") {
    return (
      <GroupedSection>
        <TextBlock lines={[m(msg("Loading…"))]} />
      </GroupedSection>
    );
  }
  // An older server may still have that queue, and it only shows up here.
  const olderQueue =
    part === "now" && view.state !== "offline" ? (
      <OlderBuildQueue environmentId={environmentId} />
    ) : null;
  if (view.state === "ok" && part === "ended" && view.page.memoryEnds.length > 0) {
    return <EndedPart environmentId={environmentId} page={view.page} os={view.os} />;
  }
  if (view.state !== "ok" || view.page.status !== "ok") {
    const state = view.state === "ok" ? "not-installed" : view.state;
    const { title, detail } = describeTurnsState(
      state,
      label,
      m,
      view.state === "ok" ? view.os : undefined,
    );
    return (
      <>
        <GroupedSection>
          <TextBlock title={title} lines={[detail]} />
        </GroupedSection>
        {part === "limits" ? <EveryComputer /> : null}
        {part === "limits" && view.state === "ok" ? (
          <>
            <AgentsSection environmentId={environmentId} page={view.page} />
            <MemoryLimits environmentId={environmentId} turns={view.page} />
          </>
        ) : null}
        {olderQueue}
      </>
    );
  }
  const { page } = view;
  if (part === "limits") return <LimitsPart environmentId={environmentId} page={page} />;
  if (part === "ended") return <EndedPart environmentId={environmentId} page={page} os={view.os} />;
  return (
    <>
      <NowPart environmentId={environmentId} page={page} />
      {olderQueue}
    </>
  );
}

export function BuildsScreen() {
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [selectedId, setSelectedId] = useState<EnvironmentId | null>(null);
  const [part, setPart] = useState<AnyPart>("now");
  const computers = [...presentations].map(([id, presentation]) => ({
    id,
    label: presentation.entry.target.label,
    isConnected: presentation.connection.phase === "connected",
  }));
  const shown =
    computers.find(({ id }) => id === selectedId) ??
    computers.find(({ isConnected }) => isConnected) ??
    computers[0];
  if (shown === undefined) {
    return (
      <SettingsPage>
        <Note>{m(msg("Connect an environment to see builds."))}</Note>
      </SettingsPage>
    );
  }
  return (
    <SettingsPage>
      {computers.length > 1 ? (
        <GroupedSection title={m(msg("Computer"))}>
          {computers.map(({ id, label }) => (
            <ChoiceRow
              key={id}
              title={label}
              selected={id === shown.id}
              onPress={() => setSelectedId(id)}
            />
          ))}
        </GroupedSection>
      ) : null}
      <SegmentedControl
        options={PARTS.map(({ value, label }) => ({ value, label: m(label) }))}
        selected={part}
        onSelect={setPart}
      />
      {part === "storage" ? (
        <StoragePart key={shown.id} environmentId={shown.id} />
      ) : (
        <ComputerBody key={shown.id} environmentId={shown.id} label={shown.label} part={part} />
      )}
    </SettingsPage>
  );
}
