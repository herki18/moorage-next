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
import { runAtomCommand, type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import type { TurnProject, TurnsPage } from "@t3tools/contracts/moorageTurns";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { memoryEnvironment, storageEnvironment, turnsEnvironment } from "../../state/builds.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { rem } from "../../ui/typography.ts";
import { showAlert } from "../../ui/uikit.ts";
import { ActionRow, ChoiceRow, Note, SettingsPage, TextBlock, ToggleRow } from "./controls.tsx";
import { MemoryLimits } from "./MemoryLimits.tsx";
import { OlderBuildQueue } from "./OlderBuildQueue.tsx";
import {
  AskTwiceButton,
  LineRows,
  LineSearch,
  NoMatches,
  ShowMore,
  useNowSeconds,
  useOpenLines,
  useThreadTitles,
} from "./PageLines.tsx";
import { StoragePart } from "./StoragePart.tsx";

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

interface PartProps {
  readonly environmentId: EnvironmentId;
  readonly page: TurnsPage;
}

function NowPart(props: PartProps & { readonly onShowLimits: () => void }) {
  const { environmentId, page } = props;
  const m = useMessages();
  const canStop = useAtomValue(turnsEnvironment.stop.permissionAtom(environmentId));
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set());
  const now = useNowSeconds(page.commands.length + page.loose.length > 0);
  const open = useOpenLines();
  const [query, setQuery] = useState("");
  const [showsWaiting, setShowsWaiting] = useState(false);

  const handleStop = async (id: string) => {
    setStoppingIds((ids) => new Set(ids).add(id));
    const target = { environmentId, input: { id } };
    const result = await runAtomCommand(appAtomRegistry, turnsEnvironment.stop, target);
    setStoppingIds((ids) => new Set([...ids].filter((other) => other !== id)));
    report(result, mNow(msg("Could not stop the command")));
  };
  const stopButton = canStop
    ? (line: PageLine, title: string) => {
        const id = line.ids[0] ?? "";
        const isWaiting = line.place !== null;
        return (
          <AskTwiceButton
            line={stopKey(line)}
            label={isWaiting ? m(msg("Remove")) : m(msg("Stop"))}
            question={isWaiting ? m(msg("Remove it?")) : m(msg("Stop it?"))}
            name={title}
            disabled={stoppingIds.has(id)}
            onDo={() => void handleStop(id)}
          />
        );
      }
    : null;
  const withStop = stopButton === null ? {} : { renderAction: stopButton };

  const agentsUse = agentsMemoryInUse(useAtomValue(memoryEnvironment.view(environmentId)));
  const memory = turnsMemory(page, agentsUse);
  const inUse = formatBuildBytes(memory.heavy + (memory.agents ?? 0) + memory.other);
  const total = formatBuildBytes(memory.total);
  const heavy = formatBuildBytes(memory.heavy);
  const other = formatBuildBytes(memory.other);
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
        <ActionRow
          icon="slider.horizontal.3"
          title={m(msg`Limits: ${{ limits: describeLimitsInForce(page, m) }}`)}
          onPress={props.onShowLimits}
        />
      </GroupedSection>
      <LineSearch label={m(msg("Find a thread or command"))} value={query} onChange={setQuery} />
      {isSearching && foundCount === 0 ? (
        <NoMatches query={query} />
      ) : (
        <>
          <GroupedSection title={`${m(msg("Running"))} (${runningFound.length})`}>
            {runningFound.length === 0 ? (
              <TextBlock
                lines={[m(isSearching ? msg("Nothing here matches.") : msg("Nothing is running."))]}
              />
            ) : null}
            <LineRows {...shared} {...withStop} lines={runningFound} />
          </GroupedSection>
          <GroupedSection title={`${m(msg("Waiting"))} (${waitingFound.length})`}>
            {waitingFound.length === 0 ? (
              <TextBlock
                lines={[m(isSearching ? msg("Nothing here matches.") : msg("Nothing is waiting."))]}
              />
            ) : null}
            <LineRows {...shared} {...withStop} lines={waitingShown} />
            <ShowMore
              count={waitingFound.length - waitingShown.length}
              onShow={() => setShowsWaiting(true)}
            />
          </GroupedSection>
          {looseFound.length === 0 ? null : (
            <GroupedSection
              title={`${m(msg("Not in line"))} (${looseFound.length})`}
              footer={m(msg("Large commands that started without taking a turn"))}
            >
              <LineRows {...shared} lines={looseFound} />
            </GroupedSection>
          )}
        </>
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
          { value: "all", label: m(msg("All")) },
          { value: "failed", label: `${m(msg("Failed"))} ${failed.length}` },
        ]}
        selected={filter}
        onSelect={setFilter}
      />
      <LineSearch label={m(msg("Find a thread or command"))} value={query} onChange={setQuery} />
      {lines.length === 0 && isSearching ? (
        <NoMatches query={query} />
      ) : (
        <GroupedSection>
          {lines.length === 0 ? (
            <TextBlock
              lines={[m(all.length === 0 ? msg("Nothing has ended yet.") : msg("Nothing failed."))]}
            />
          ) : null}
          <LineRows environmentId={environmentId} titles={titles} open={open} lines={shown} />
          <ShowMore count={lines.length - shown.length} onShow={() => setShowsAll(true)} />
        </GroupedSection>
      )}
    </>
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
  readonly onShowLimits: () => void;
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
      <NowPart environmentId={environmentId} page={page} onShowLimits={props.onShowLimits} />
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
  const spoken = PARTS.flatMap(({ value, label }) =>
    value === "limits" || !marks[value].hasDot
      ? []
      : [markedName(m(label), marks[value]).accessibilityLabel],
  ).join(". ");
  return (
    <View>
      <SegmentedControl
        options={PARTS.map(({ value, label }) => ({
          value,
          label: value === "limits" ? m(label) : markedName(m(label), marks[value]).label,
        }))}
        selected={part}
        onSelect={props.onSelect}
      />
      {/* The control reads only the words on it, so clear text behind it explains the dots. */}
      {spoken === "" ? null : (
        <Text
          fontSize={12}
          numberOfLines={1}
          iosRenderer="label"
          color="#00000000"
          layout={{ height: 1 }}
        >
          {spoken}
        </Text>
      )}
    </View>
  );
}

export function BuildsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const isIos = Platform.OS === "ios";
  const insets = useSafeArea("top", "left", "right");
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
  const inset = isIos ? rem(1.25) : 16;
  return (
    <View
      layout={{ flex: 1, paddingTop: isIos ? insets.top : 0 }}
      style={{ background: isIos ? theme.sheetSolid : theme.screen }}
    >
      <View
        layout={{
          paddingLeft: inset + insets.left,
          paddingRight: inset + insets.right,
          paddingTop: 12,
          paddingBottom: 4,
        }}
      >
        <PartTabs key={shown.id} environmentId={shown.id} part={part} onSelect={setPart} />
      </View>
      <View layout={{ flex: 1 }}>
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
          {part === "storage" ? (
            <StoragePart key={shown.id} environmentId={shown.id} />
          ) : (
            <ComputerBody
              key={shown.id}
              environmentId={shown.id}
              label={shown.label}
              part={part}
              onShowLimits={() => setPart("limits")}
            />
          )}
        </SettingsPage>
      </View>
    </View>
  );
}
