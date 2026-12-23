import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  formatBuildBytes,
  formatBuildDuration,
  formatBuildsControlError,
  partitionBuilds,
  splitBuildLogBlocks,
  splitBuildProjectAndSubpath,
} from "@t3tools/client-runtime/state/builds";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  ThreadId,
  type BuildItem,
  type BuildQueueMode,
  type BuildsMemoryInfo,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, part, plural, type Msg } from "gt-i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { List, ListDataSource, type ListRenderers, Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { buildsEnvironment } from "../../state/builds.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";

const MODE_OPTIONS = [
  { value: "running", label: msg("Running") },
  { value: "paused", label: msg("Pause") },
  { value: "draining", label: msg("Drain") },
  { value: "off", label: msg("Off") },
] as const satisfies readonly { value: BuildQueueMode; label: string | Msg }[];

const LOG_VIEW_HEIGHT = 240;
const LOG_UNFOLLOW_DELTA_PX = 20;
const LOG_REFOLLOW_SLACK_PX = 8;

type BuildLogListTypes = {
  block: { readonly text: string };
  tail: null;
};

const TAIL_ANCHOR = { type: "tail" as const, key: "tail", alignment: 1 };

function BuildLogBlockRow(props: { readonly text: string }) {
  const theme = useTheme();
  const { monoFont } = useAppearanceTypography();
  return (
    <Text
      fontSize={12}
      lineHeight={16}
      color={theme.foreground}
      numberOfLines={0}
      {...(monoFont === undefined ? {} : { font: monoFont })}
    >
      {props.text}
    </Text>
  );
}

const buildLogRenderers: ListRenderers<BuildLogListTypes> = {
  block: ({ item }) => <BuildLogBlockRow text={item.data.text} />,
  tail: () => <View layout={{ height: 1 }} />,
};

function NitroBuildLog(props: { readonly environmentId: EnvironmentId; readonly buildId: number }) {
  const m = useMessages();
  const theme = useTheme();
  const { monoFont } = useAppearanceTypography();
  const result = useAtomValue(
    buildsEnvironment.log({
      environmentId: props.environmentId,
      input: { buildId: props.buildId },
    }),
  );
  const logView = AsyncResult.getOrElse(result, () => null);
  const blocks = useMemo(() => (logView ? splitBuildLogBlocks(logView.chunks) : []), [logView]);
  const [following, setFollowing] = useState(true);
  const followingRef = useRef(true);
  const maxYRef = useRef(0);
  const prevYRef = useRef(0);
  const unfollowOffsetRef = useRef<number | null>(null);
  const nextOffset = logView?.nextOffset ?? 0;

  const [dataSource] = useState(
    () =>
      new ListDataSource<BuildLogListTypes>({
        isContentEqualByType: {
          block: (left, right) => left.data.text === right.data.text,
          tail: () => true,
        },
      }),
  );

  useEffect(() => {
    if (blocks.length === 0) {
      dataSource.replaceData([]);
      return;
    }
    dataSource.replaceData([
      ...blocks.map((block) => ({
        type: "block" as const,
        key: block.key,
        data: { text: block.text },
      })),
      { type: "tail" as const, key: "tail", data: null, height: 1 },
    ]);
  }, [blocks, dataSource]);

  const jumpToEnd = () => {
    followingRef.current = true;
    unfollowOffsetRef.current = null;
    setFollowing(true);
  };

  if (result._tag === "Failure" && logView === null) {
    return (
      <Text fontSize={13} color={theme.muted} numberOfLines={0}>
        {m(msg("Could not load build log."))}
      </Text>
    );
  }
  if (logView === null) {
    return (
      <Text fontSize={13} color={theme.muted} numberOfLines={0}>
        {m(msg("Loading log…"))}
      </Text>
    );
  }

  return (
    <View layout={{ gap: 6, paddingTop: 6 }}>
      {logView.truncated || !following ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          {logView.truncated ? (
            <Text fontSize={12} color={theme.muted} numberOfLines={1}>
              {m(msg("Showing the last 2 MB"))}
            </Text>
          ) : (
            <View />
          )}
          {!following ? (
            <Pressable onPress={jumpToEnd}>
              <Text fontSize={12} color={theme.primary} numberOfLines={1}>
                {m(msg("Jump to bottom"))}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {blocks.length === 0 ? (
        <View
          layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 8, paddingBottom: 8 }}
          style={{ background: theme.subtle, cornerRadius: 10, cornerCurve: "continuous" }}
        >
          <Text
            fontSize={12}
            color={theme.muted}
            numberOfLines={0}
            {...(monoFont === undefined ? {} : { font: monoFont })}
          >
            {logView.eof ? m(msg("No output recorded.")) : m(msg("Waiting for output…"))}
          </Text>
        </View>
      ) : (
        <View
          layout={{ height: LOG_VIEW_HEIGHT, overflow: "hidden" }}
          style={{ background: theme.subtle, cornerRadius: 10, cornerCurve: "continuous" }}
        >
          <List
            dataSource={dataSource}
            renderers={buildLogRenderers}
            estimatedItemSize={72}
            {...(following ? { anchorItem: TAIL_ANCHOR } : {})}
            contentPadding={{ left: 10, right: 10, top: 8, bottom: 8 }}
            showsVerticalScrollIndicator
            onScroll={(event) => {
              const y = event.contentOffset.y;
              const prevY = prevYRef.current;
              prevYRef.current = y;
              if (followingRef.current) {
                if (y > maxYRef.current) {
                  maxYRef.current = y;
                } else if (y < maxYRef.current - LOG_UNFOLLOW_DELTA_PX) {
                  followingRef.current = false;
                  unfollowOffsetRef.current = nextOffset;
                  setFollowing(false);
                }
              } else if (
                y > prevY &&
                y >= maxYRef.current - LOG_REFOLLOW_SLACK_PX &&
                unfollowOffsetRef.current === nextOffset
              ) {
                followingRef.current = true;
                unfollowOffsetRef.current = null;
                setFollowing(true);
              }
            }}
            layout={{ flex: 1 }}
          />
        </View>
      )}
    </View>
  );
}

function NitroBuildRow(props: {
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
  const m = useMessages();
  const theme = useTheme();
  const { build, environmentId } = props;
  const isTerminal = build.requester === "you";
  const threadRef = isTerminal
    ? null
    : scopeThreadRef(environmentId, ThreadId.make(build.requester));
  const shell = useAtomValue(
    threadRef === null
      ? environmentThreadShells.quietThreadShellAtom(
          scopeThreadRef(environmentId, ThreadId.make("_")),
        )
      : environmentThreadShells.quietThreadShellAtom(threadRef),
  );
  const { projectName, subpath } = splitBuildProjectAndSubpath(build.cwd, props.knownProjects);
  const isActive = build.state === "building" || build.state === "waiting";
  const isRunning = build.state === "building";
  const elapsedMs = isRunning
    ? Math.max(0, props.nowMs - (build.startedAt ?? build.askedAt))
    : build.state === "waiting"
      ? Math.max(0, props.nowMs - build.askedAt)
      : build.startedAt !== undefined && build.endedAt !== undefined
        ? Math.max(0, build.endedAt - build.startedAt)
        : 0;

  const requesterTitle = isTerminal
    ? m(msg("You · terminal"))
    : shell?.title.trim() || m(msg("a thread"));

  const detailParts = [
    build.state === "waiting"
      ? m(msg`waited ${{ duration: formatBuildDuration(elapsedMs) }}`)
      : formatBuildDuration(elapsedMs),
    isRunning && build.currentMemoryBytes !== undefined
      ? formatBuildBytes(build.currentMemoryBytes)
      : build.state === "waiting" && build.estimateBytes !== undefined
        ? m(msg`needs ~${{ memory: formatBuildBytes(build.estimateBytes) }}`)
        : build.peakMemoryBytes !== undefined
          ? m(msg`peak ${{ memory: formatBuildBytes(build.peakMemoryBytes) }}`)
          : null,
    !isActive
      ? build.state === "passed"
        ? m(msg("Passed"))
        : build.state === "stopped"
          ? build.why.toLowerCase().includes("no output")
            ? m(msg("Hung"))
            : m(msg("Stopped"))
          : m(msg`Exit ${{ code: build.exitCode ?? 1 }}`)
      : null,
  ].filter((partValue): partValue is string => partValue !== null);

  const waitLine =
    build.state === "waiting"
      ? props.queuePosition !== undefined
        ? build.why
          ? m(msg`#${{ position: props.queuePosition }} in line · ${{ reason: build.why }}`)
          : m(msg`#${{ position: props.queuePosition }} in line`)
        : build.why
      : build.state === "stopped"
        ? build.why
        : null;

  return (
    <View
      layout={{
        gap: 4,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 12,
        paddingBottom: 12,
      }}
    >
      {isTerminal ? (
        <Text fontSize={15} color={theme.foreground} numberOfLines={1}>
          {requesterTitle}
        </Text>
      ) : (
        <Pressable
          onPress={() =>
            openAppLink({
              kind: "thread",
              environmentId,
              threadId: ThreadId.make(build.requester),
            })
          }
        >
          <Text fontSize={15} color={theme.primary} numberOfLines={1}>
            {requesterTitle}
          </Text>
        </Pressable>
      )}
      <Text fontSize={13} color={theme.muted} numberOfLines={2}>
        {[projectName, build.command, subpath].filter(Boolean).join(" · ")}
      </Text>
      <Text fontSize={12} color={theme.muted} numberOfLines={1}>
        {detailParts.join(" · ")}
      </Text>
      {waitLine ? (
        <Text fontSize={12} color={theme.muted} numberOfLines={0}>
          {waitLine}
        </Text>
      ) : null}
      <View layout={{ flexDirection: "row", gap: 16, paddingTop: 4 }}>
        {build.state !== "waiting" || build.logBytes > 0 ? (
          <Pressable onPress={props.onToggleLog}>
            <Text fontSize={14} color={theme.primary} numberOfLines={1}>
              {props.expanded ? m(msg("Hide log")) : m(msg("Show log"))}
            </Text>
          </Pressable>
        ) : null}
        {isActive && props.canControl ? (
          <Pressable onPress={props.onStop} disabled={props.stopping}>
            <Text fontSize={14} color={theme.danger} numberOfLines={1}>
              {isRunning ? m(msg("Stop")) : m(msg("Remove"))}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {props.expanded ? <NitroBuildLog environmentId={environmentId} buildId={build.id} /> : null}
    </View>
  );
}

function formatMemoryLines(
  memory: BuildsMemoryInfo,
  m: ReturnType<typeof useMessages>,
): ReadonlyArray<string> {
  const total = memory.totalBytes;
  const available = memory.availableBytes;
  const freeForBuilds = memory.freeForBuildsBytes;
  const keepFree = memory.keepFreeBytes ?? 0;

  if (total === undefined || total <= 0 || available === undefined) {
    return freeForBuilds !== undefined
      ? [m(msg`${{ memory: formatBuildBytes(freeForBuilds) }} free for builds`)]
      : [];
  }
  const inUse = Math.max(0, total - available);
  const otherBytes = Math.max(0, inUse - memory.buildsBytes);
  return [
    freeForBuilds !== undefined
      ? m(
          msg`${{ used: formatBuildBytes(inUse) }} of ${{ total: formatBuildBytes(total) }} in use · ${{ free: formatBuildBytes(freeForBuilds) }} free for builds`,
        )
      : m(
          msg`${{ used: formatBuildBytes(inUse) }} of ${{ total: formatBuildBytes(total) }} in use`,
        ),
    m(
      msg`Builds ${{ builds: formatBuildBytes(memory.buildsBytes) }} · Everything else ${{ other: formatBuildBytes(otherBytes) }} · Kept free ${{ kept: formatBuildBytes(keepFree) }}`,
    ),
  ];
}

function EnvironmentBuilds(props: { readonly target: SettingsTarget }) {
  const m = useMessages();
  const environmentId = props.target.environmentId;
  const pageResult = useAtomValue(buildsEnvironment.page({ environmentId, input: {} }));
  const page = AsyncResult.getOrElse(pageResult, () => null);
  const canControl = useAtomValue(buildsEnvironment.setQueueMode.permissionAtom(environmentId));
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const knownProjects = projects
    .filter((project) => project.environmentId === environmentId)
    .map((project) => ({ cwd: project.workspaceRoot, name: project.title }));

  const [expandedIds, setExpandedIds] = useState<ReadonlySet<number>>(() => new Set());
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<number>>(() => new Set());
  const [modeBusy, setModeBusy] = useState(false);
  const [draftReason, setDraftReason] = useState("");
  const [syncedReason, setSyncedReason] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());

  if (syncedReason !== (page?.reason ?? "")) {
    setSyncedReason(page?.reason ?? "");
    setDraftReason(page?.reason ?? "");
  }

  const partitioned = partitionBuilds(page?.builds ?? []);
  const hasActiveBuilds = partitioned.building.length > 0 || partitioned.waiting.length > 0;

  useEffect(() => {
    if (!hasActiveBuilds) return;
    const id = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [hasActiveBuilds]);

  const toggleLog = (buildId: number) => {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(buildId)) next.delete(buildId);
      else next.add(buildId);
      return next;
    });
  };

  const handleStop = async (buildId: number) => {
    setStoppingIds((current) => new Set(current).add(buildId));
    const result = await runAtomCommand(appAtomRegistry, buildsEnvironment.stopBuild, {
      environmentId,
      input: { buildId },
    });
    setStoppingIds((current) => {
      const next = new Set(current);
      next.delete(buildId);
      return next;
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      void showAlert(
        mNow(msg("Could not stop build")),
        formatBuildsControlError(squashAtomCommandFailure(result), "stop", mNow),
      );
    }
  };

  const handleSetMode = async (mode: BuildQueueMode, reason?: string) => {
    setModeBusy(true);
    const result = await runAtomCommand(appAtomRegistry, buildsEnvironment.setQueueMode, {
      environmentId,
      input: { mode, ...(reason !== undefined ? { reason } : {}) },
    });
    setModeBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      void showAlert(
        mNow(msg("Could not update queue mode")),
        formatBuildsControlError(squashAtomCommandFailure(result), "set-mode", mNow),
      );
    }
  };

  if (page === null) {
    return (
      <GroupedSection title={props.target.label}>
        <TextBlock lines={[m(msg("Loading build queue…"))]} />
      </GroupedSection>
    );
  }

  if (page.state === "not-installed") {
    return (
      <GroupedSection title={props.target.label}>
        <TextBlock
          title={m(msg("The build service is not installed on this computer."))}
          lines={[
            m(
              msg`Install and start the Linux build queue service on ${{ computer: props.target.label }} to coordinate cargo and dotnet builds here.`,
            ),
          ]}
        />
      </GroupedSection>
    );
  }

  if (page.state === "not-running") {
    return (
      <GroupedSection title={props.target.label}>
        <TextBlock
          title={m(msg("The build service is not running."))}
          lines={[
            m(
              msg`Start the build service on ${{ computer: props.target.label }} to see live queue activity, memory usage, and build history.`,
            ),
          ]}
        />
      </GroupedSection>
    );
  }

  const modeOptions = MODE_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const mode = page.mode;
  const showReasonInput = canControl && (mode === "paused" || mode === "draining");
  const isDirty = draftReason.trim() !== (page.reason ?? "").trim();

  const holdTitle =
    mode === "paused"
      ? m(msg("Paused. Running builds finish; nothing new starts."))
      : mode === "draining"
        ? m(
            msg`Draining. ${plural(
              { count: page.drainRemaining },
              {
                one: part`${{ count: page.drainRemaining }} build left`,
                other: part`${{ count: page.drainRemaining }} builds left`,
              },
            )}, then the queue pauses.`,
          )
        : mode === "off"
          ? m(msg("Off. Builds run straight away, without the queue."))
          : null;

  return (
    <View layout={{ gap: 14 }}>
      <GroupedSection title={props.target.label}>
        {canControl && mode !== null ? (
          <View layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 12 }}>
            <SegmentedControl
              options={modeOptions}
              selected={mode}
              onSelect={(nextMode) => {
                if (!modeBusy && nextMode !== mode) {
                  void handleSetMode(nextMode, page.reason ?? undefined);
                }
              }}
            />
          </View>
        ) : null}
        {holdTitle !== null ? (
          <TextBlock
            title={holdTitle}
            lines={[
              !showReasonInput && page.reason ? page.reason : null,
              !page.modeSaved
                ? m(
                    msg(
                      "This mode could not be saved to disk and will reset if the build service restarts.",
                    ),
                  )
                : null,
            ]}
          />
        ) : null}
        {showReasonInput ? (
          <FieldRow
            placeholder={m(msg("Optional one-line reason…"))}
            defaultValue={draftReason}
            onChange={setDraftReason}
          />
        ) : null}
        {showReasonInput && isDirty && mode !== null ? (
          <ActionRow
            icon="checkmark"
            title={m(msg("Save reason"))}
            busy={modeBusy}
            onPress={() => void handleSetMode(mode, draftReason)}
          />
        ) : null}
        {canControl && mode !== null && mode !== "running" ? (
          <ActionRow
            icon="play.fill"
            title={mode === "off" ? m(msg("Turn on")) : m(msg("Resume"))}
            busy={modeBusy}
            onPress={() => void handleSetMode("running")}
          />
        ) : null}
        {page.memory !== null ? (
          <TextBlock title={m(msg("Memory"))} lines={formatMemoryLines(page.memory, m)} />
        ) : null}
      </GroupedSection>

      <GroupedSection title={m(msg`Building (${{ count: partitioned.building.length }})`)}>
        {partitioned.building.length === 0 ? (
          <TextBlock lines={[m(msg("No builds are running right now."))]} />
        ) : (
          partitioned.building.map((build) => (
            <NitroBuildRow
              key={build.id}
              environmentId={environmentId}
              build={build}
              nowMs={nowMs}
              knownProjects={knownProjects}
              canControl={canControl}
              stopping={stoppingIds.has(build.id)}
              expanded={expandedIds.has(build.id)}
              onToggleLog={() => toggleLog(build.id)}
              onStop={() => void handleStop(build.id)}
            />
          ))
        )}
      </GroupedSection>

      {partitioned.waiting.length > 0 ? (
        <GroupedSection title={m(msg`Waiting (${{ count: partitioned.waiting.length }})`)}>
          {partitioned.waiting.map((build, index) => (
            <NitroBuildRow
              key={build.id}
              environmentId={environmentId}
              build={build}
              nowMs={nowMs}
              knownProjects={knownProjects}
              canControl={canControl}
              stopping={stoppingIds.has(build.id)}
              expanded={expandedIds.has(build.id)}
              queuePosition={index + 1}
              onToggleLog={() => toggleLog(build.id)}
              onStop={() => void handleStop(build.id)}
            />
          ))}
        </GroupedSection>
      ) : null}

      <GroupedSection title={m(msg`Finished (${{ count: partitioned.finished.length }})`)}>
        {partitioned.finished.length === 0 ? (
          <TextBlock lines={[m(msg("No finished builds recorded yet."))]} />
        ) : (
          partitioned.finished.map((build) => (
            <NitroBuildRow
              key={build.id}
              environmentId={environmentId}
              build={build}
              nowMs={nowMs}
              knownProjects={knownProjects}
              canControl={canControl}
              stopping={false}
              expanded={expandedIds.has(build.id)}
              onToggleLog={() => toggleLog(build.id)}
              onStop={() => {}}
            />
          ))
        )}
      </GroupedSection>
    </View>
  );
}

export function BuildsScreen() {
  const m = useMessages();
  const targets = useAtomValue(settingsTargetsAtom);

  return (
    <SettingsPage>
      {targets.length === 0 ? (
        <Note>{m(msg("Connect an environment to see builds."))}</Note>
      ) : (
        targets.map((target) => <EnvironmentBuilds key={target.environmentId} target={target} />)
      )}
    </SettingsPage>
  );
}
