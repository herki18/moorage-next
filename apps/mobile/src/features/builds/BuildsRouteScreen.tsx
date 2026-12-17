import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  formatBuildBytes,
  formatBuildDuration,
  partitionBuilds,
  splitBuildProjectAndSubpath,
} from "@t3tools/client-runtime/state/builds";
import {
  ThreadId,
  type BuildItem,
  type BuildQueueMode,
  type BuildsMemoryInfo,
  type BuildsPageSnapshot,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, Var, msg, part, plural, useGT, useMessages, type Msg } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { buildsEnvironment } from "../../state/builds";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";

const MODE_OPTIONS = [
  { value: "running", label: msg("Running") },
  { value: "paused", label: msg("Pause") },
  { value: "draining", label: msg("Drain") },
  { value: "off", label: msg("Off") },
] as const satisfies readonly { value: BuildQueueMode; label: string | Msg }[];

const MAX_CONTENT_WIDTH = 960;

function MobileBuildLog({
  environmentId,
  buildId,
}: {
  readonly environmentId: EnvironmentId;
  readonly buildId: number;
}) {
  const gt = useGT();
  const result = useAtomValue(buildsEnvironment.log({ environmentId, input: { buildId } }));
  const logView = AsyncResult.getOrElse(result, () => null);

  if (result._tag === "Failure" && logView === null) {
    return (
      <View className="mt-2 rounded-xl bg-subtle p-3">
        <Text className="text-xs text-foreground-muted">
          <T>Could not load build log.</T>
        </Text>
      </View>
    );
  }

  if (logView === null) {
    return (
      <View className="mt-2 rounded-xl bg-subtle p-3">
        <Text className="text-xs text-foreground-muted">
          <T>Loading log…</T>
        </Text>
      </View>
    );
  }

  const text = logView.chunks.map((chunk) => chunk.text).join("");

  return (
    <View className="mt-2 gap-1">
      {logView.truncated ? (
        <Text className="text-xs text-foreground-muted">
          <T>Showing the last 2 MB</T>
        </Text>
      ) : null}
      <View className="max-h-60 rounded-xl bg-subtle p-3">
        <Text selectable className="font-mono text-xs text-foreground">
          {text.length > 0 ? text : logView.eof ? gt`No output recorded.` : gt`Waiting for output…`}
        </Text>
      </View>
    </View>
  );
}

function MobileRequester({
  environmentId,
  requester,
}: {
  readonly environmentId: EnvironmentId;
  readonly requester: string;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const isTerminal = requester === "you";
  const threadRef = isTerminal ? null : scopeThreadRef(environmentId, ThreadId.make(requester));
  const shell = useQuietThreadShell(threadRef);

  if (isTerminal) {
    return (
      <View className="flex-row items-center gap-1.5">
        <SymbolView name="terminal" size={14} tintColorClassName="accent-foreground-muted" />
        <Text className="text-sm font-t3-medium text-foreground">
          <T>You · terminal</T>
        </Text>
      </View>
    );
  }

  const title = shell?.title.trim() || gt`a thread`;
  const model = shell?.modelSelection.model;

  return (
    <Pressable
      accessibilityRole="link"
      onPress={() =>
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId,
            threadId: requester,
          }),
        )
      }
      className="flex-row flex-wrap items-center gap-1.5 active:opacity-70"
    >
      <SymbolView name="text.bubble" size={14} tintColorClassName="accent-foreground-muted" />
      <Text className="shrink text-sm font-t3-medium text-primary-text" numberOfLines={1}>
        {title}
      </Text>
      {model ? (
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          · {model}
        </Text>
      ) : null}
    </Pressable>
  );
}

function MobileMemoryCard({ memory }: { readonly memory: BuildsMemoryInfo }) {
  const gt = useGT();
  const total = memory.totalBytes;
  const available = memory.availableBytes;
  const freeForBuilds = memory.freeForBuildsBytes;
  const keepFree = memory.keepFreeBytes ?? 0;

  if (total === undefined || total <= 0 || available === undefined) {
    if (freeForBuilds === undefined) return null;
    return (
      <SettingsSection title={gt`Memory`}>
        <View className="px-4 py-3">
          <Text className="text-sm tabular-nums text-foreground-muted">
            <T>
              <Var>{formatBuildBytes(freeForBuilds)}</Var> free for builds
            </T>
          </Text>
        </View>
      </SettingsSection>
    );
  }

  const inUse = Math.max(0, total - available);
  const otherBytes = Math.max(0, inUse - memory.buildsBytes);
  const buildsPct = Math.min(100, (memory.buildsBytes / total) * 100);
  const otherPct = Math.min(100 - buildsPct, (otherBytes / total) * 100);

  return (
    <SettingsSection title={gt`Memory`}>
      <View className="gap-2.5 px-4 py-3">
        <Text className="text-sm tabular-nums text-foreground-muted">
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
        </Text>
        <View className="h-2 w-full flex-row overflow-hidden rounded-full bg-subtle-strong">
          {buildsPct > 0 ? (
            <View className="h-full bg-primary" style={{ width: `${buildsPct.toFixed(1)}%` }} />
          ) : null}
          {otherPct > 0 ? (
            <View
              className="h-full bg-foreground-muted"
              style={{ width: `${otherPct.toFixed(1)}%`, opacity: 0.4 }}
            />
          ) : null}
        </View>
        <View className="flex-row flex-wrap gap-x-4 gap-y-1">
          <Text className="text-xs tabular-nums text-foreground-muted">
            <T>
              Builds <Var>{formatBuildBytes(memory.buildsBytes)}</Var>
            </T>
          </Text>
          <Text className="text-xs tabular-nums text-foreground-muted">
            <T>
              Everything else <Var>{formatBuildBytes(otherBytes)}</Var>
            </T>
          </Text>
          <Text className="text-xs tabular-nums text-foreground-muted">
            <T>
              Kept free <Var>{formatBuildBytes(keepFree)}</Var>
            </T>
          </Text>
        </View>
      </View>
    </SettingsSection>
  );
}

function MobileQueueBanner({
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

  return (
    <View className="gap-2.5 rounded-[20px] border-continuous bg-grouped-card p-4">
      <Text className="text-sm font-t3-medium text-foreground">
        {mode === "paused" ? (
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
        )}
      </Text>
      {showReasonInput ? (
        <View className="gap-2">
          <AppTextInput
            value={draftReason}
            onChangeText={setDraftReason}
            placeholder={gt`Optional one-line reason…`}
            editable={!busy}
            returnKeyType="done"
            onSubmitEditing={() => onSaveReason(draftReason)}
            className="rounded-xl border border-border bg-screen px-3 py-2 text-sm text-foreground"
          />
          {isDirty ? (
            <Button
              size="compact"
              label={gt`Save reason`}
              disabled={busy}
              onPress={() => onSaveReason(draftReason)}
            />
          ) : null}
        </View>
      ) : page.reason ? (
        <Text className="text-sm text-foreground-muted">{page.reason}</Text>
      ) : null}
      {!page.modeSaved ? (
        <Text className="text-xs text-foreground-muted">
          <T>This mode could not be saved to disk and will reset if the build service restarts.</T>
        </Text>
      ) : null}
      {canControl ? (
        <Button
          size="compact"
          tone="secondary"
          label={mode === "off" ? gt`Turn on` : gt`Resume`}
          disabled={busy}
          onPress={onResume}
        />
      ) : null}
    </View>
  );
}

function MobileBuildRow({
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
  const { projectName, subpath } = splitBuildProjectAndSubpath(build.cwd, knownProjects);
  const isActive = build.state === "building" || build.state === "waiting";
  const isRunning = build.state === "building";
  const elapsedMs = isRunning
    ? Math.max(0, nowMs - (build.startedAt ?? build.askedAt))
    : build.state === "waiting"
      ? Math.max(0, nowMs - build.askedAt)
      : build.startedAt !== undefined && build.endedAt !== undefined
        ? Math.max(0, build.endedAt - build.startedAt)
        : 0;

  return (
    <View className="gap-1.5 border-b border-border px-4 py-3 last:border-b-0">
      <MobileRequester environmentId={environmentId} requester={build.requester} />
      <Text className="text-xs text-foreground-muted">
        {projectName} · <Text className="font-mono text-xs text-foreground">{build.command}</Text>
        {subpath ? ` · ${subpath}` : null}
      </Text>
      <View className="flex-row flex-wrap items-center gap-x-3 gap-y-1">
        <Text className="text-xs tabular-nums text-foreground-muted">
          {build.state === "waiting"
            ? gt`waited ${{ duration: formatBuildDuration(elapsedMs) }}`
            : formatBuildDuration(elapsedMs)}
        </Text>
        {isRunning && build.currentMemoryBytes !== undefined ? (
          <Text className="text-xs tabular-nums text-foreground-muted">
            {formatBuildBytes(build.currentMemoryBytes)}
          </Text>
        ) : build.state === "waiting" && build.estimateBytes !== undefined ? (
          <Text className="text-xs tabular-nums text-foreground-muted">
            {gt`needs ~${{ memory: formatBuildBytes(build.estimateBytes) }}`}
          </Text>
        ) : build.peakMemoryBytes !== undefined ? (
          <Text className="text-xs tabular-nums text-foreground-muted">
            {gt`peak ${{ memory: formatBuildBytes(build.peakMemoryBytes) }}`}
          </Text>
        ) : null}
        {!isActive ? (
          <Text className="text-xs tabular-nums text-foreground-muted">
            {build.state === "passed"
              ? gt`Passed`
              : build.state === "stopped"
                ? build.why.toLowerCase().includes("no output")
                  ? gt`Hung`
                  : gt`Stopped`
                : gt`Exit ${{ code: build.exitCode ?? 1 }}`}
          </Text>
        ) : null}
      </View>
      {build.state === "waiting" && (queuePosition !== undefined || build.why) ? (
        <Text className="text-xs text-foreground-muted">
          {queuePosition !== undefined
            ? build.why
              ? gt`#${{ position: queuePosition }} in line · ${{ reason: build.why }}`
              : gt`#${{ position: queuePosition }} in line`
            : build.why}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap items-center gap-2 pt-1">
        {build.state !== "waiting" || build.logBytes > 0 ? (
          <Button
            size="compact"
            tone="text"
            label={expanded ? gt`Hide log` : gt`Show log`}
            onPress={onToggleLog}
          />
        ) : null}
        {isActive && canControl ? (
          <Button
            size="compact"
            tone="danger"
            label={isRunning ? gt`Stop` : gt`Remove`}
            loading={stopping}
            onPress={onStop}
          />
        ) : null}
      </View>
      {expanded ? <MobileBuildLog environmentId={environmentId} buildId={build.id} /> : null}
    </View>
  );
}

function MobileBuildsEnvironmentBody({
  environmentId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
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

  const [expandedIds, setExpandedIds] = useState<ReadonlySet<number>>(() => new Set());
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<number>>(() => new Set());
  const [modeBusy, setModeBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const partitioned = partitionBuilds(page?.builds ?? []);
  const hasActiveBuilds = partitioned.building.length > 0 || partitioned.waiting.length > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 1s timer updates active build durations only while builds are running or waiting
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
    await stopBuild({ environmentId, input: { buildId } });
    setStoppingIds((current) => {
      const next = new Set(current);
      next.delete(buildId);
      return next;
    });
  };

  const handleSetMode = async (mode: BuildQueueMode, reason?: string) => {
    setModeBusy(true);
    await setQueueMode({
      environmentId,
      input: { mode, ...(reason !== undefined ? { reason } : {}) },
    });
    setModeBusy(false);
  };

  if (page === null) {
    return (
      <Text className="py-12 text-center text-sm text-foreground-muted">
        <T>Loading build queue…</T>
      </Text>
    );
  }

  if (page.state === "not-installed") {
    return (
      <View className="gap-2 py-12">
        <Text className="text-center text-base font-t3-medium text-foreground">
          <T>The build service is not installed on this computer.</T>
        </Text>
        <Text className="text-center text-sm text-foreground-muted">
          <T>
            Install and start the Linux build queue service on <Var>{environmentLabel}</Var> to
            coordinate cargo and dotnet builds here.
          </T>
        </Text>
      </View>
    );
  }

  if (page.state === "not-running") {
    return (
      <View className="gap-2 py-12">
        <Text className="text-center text-base font-t3-medium text-foreground">
          <T>The build service is not running.</T>
        </Text>
        <Text className="text-center text-sm text-foreground-muted">
          <T>
            Start the build service on <Var>{environmentLabel}</Var> to see live queue activity,
            memory usage, and build history.
          </T>
        </Text>
      </View>
    );
  }

  const modeOptions = MODE_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));

  return (
    <View className="gap-4">
      {canControl && page.mode !== null ? (
        <SegmentedControl
          options={modeOptions}
          selected={page.mode}
          onSelect={(nextMode) => {
            if (!modeBusy && nextMode !== page.mode) {
              void handleSetMode(nextMode, page.reason ?? undefined);
            }
          }}
          size="compact"
        />
      ) : null}

      <MobileQueueBanner
        page={page}
        runningCount={partitioned.building.length}
        waitingCount={partitioned.waiting.length}
        canControl={canControl}
        busy={modeBusy}
        onSaveReason={(reason) => {
          if (page.mode !== null) void handleSetMode(page.mode, reason);
        }}
        onResume={() => void handleSetMode("running")}
      />

      {page.memory !== null ? <MobileMemoryCard memory={page.memory} /> : null}

      <SettingsSection title={gt`Building (${{ count: partitioned.building.length }})`}>
        {partitioned.building.length === 0 ? (
          <View className="px-4 py-3">
            <Text className="text-sm text-foreground-muted">
              <T>No builds are running right now.</T>
            </Text>
          </View>
        ) : (
          partitioned.building.map((build) => (
            <MobileBuildRow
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
      </SettingsSection>

      {partitioned.waiting.length > 0 ? (
        <SettingsSection title={gt`Waiting (${{ count: partitioned.waiting.length }})`}>
          {partitioned.waiting.map((build, index) => (
            <MobileBuildRow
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
        </SettingsSection>
      ) : null}

      <SettingsSection title={gt`Finished (${{ count: partitioned.finished.length }})`}>
        {partitioned.finished.length === 0 ? (
          <View className="px-4 py-3">
            <Text className="text-sm text-foreground-muted">
              <T>No finished builds recorded yet.</T>
            </Text>
          </View>
        ) : (
          partitioned.finished.map((build) => (
            <MobileBuildRow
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
      </SettingsSection>
    </View>
  );
}

export function BuildsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);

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
    >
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
            <MobileBuildsEnvironmentBody
              key={resolved.environmentId}
              environmentId={resolved.environmentId}
              environmentLabel={resolved.label}
            />
          )}
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}
