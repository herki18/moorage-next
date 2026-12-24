import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  findWorkScope,
  type ProductEntry,
  type ProjectEntry,
} from "@t3tools/client-runtime/moorage-sample-work";
import {
  resolveSkillInheritanceAt,
  skillHasStaleOrBrokenPin,
} from "@t3tools/client-runtime/moorage-skills";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type {
  MoorageSkillActivationMode,
  MoorageSkillBindingTarget,
  MoorageSkillDetail,
  MoorageSkillFile,
  MoorageSkillProposal,
  MoorageSkillScope,
} from "@t3tools/contracts/moorageSkills";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { msg, part, plural, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../components/RelativeTime";
import { AppActivityIndicator } from "../components/ui/AppActivityIndicator";
import { AppBar } from "../components/ui/AppBar";
import { SymbolView, type AppSymbolName } from "../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import { Chip } from "../components/ui/Chip";
import * as Dialog from "../components/ui/Dialog";
import { EmptyState } from "../components/ui/EmptyState";
import { Menu } from "../components/ui/Menu";
import { Notice } from "../components/ui/Notice";
import { RefreshControl } from "../components/ui/RefreshControl";
import { ScreenContent } from "../components/ui/ScreenContent";
import { SegmentedControl } from "../components/ui/SegmentedControl";
import { useMarkdownPreviewStyles } from "../features/files/FileMarkdownPreview";
import { useAdaptiveWorkspaceLayout } from "../features/layout/adaptive-workspace-context";
import { useAndroidWorkspaceBack } from "../features/layout/workspace/useAndroidWorkspaceNavigation";
import { cn } from "../lib/cn";
import { tryOpenWebLink } from "../lib/openExternalUrl";
import { NativeScrollView } from "../native/NativeScrollViewMarker";
import { SelectableMarkdownText } from "../native/SelectableMarkdownText";
import { useProjects } from "../state/entities";
import {
  createNewTaskDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../state/use-composer-drafts";
import { useProducts } from "./products";
import {
  approveSkillProposal,
  findCheckoutForSkill,
  formatSkillActor,
  formatSkillBytes,
  formatSkillScope,
  formatSkillTarget,
  rejectSkillProposal,
  resetSkillBinding,
  restoreSkillRevision,
  retireSkill,
  setSkillBinding,
  unretireSkill,
  useMayApproveSkillProposal,
  useMayChangeSkills,
  useSkillDetail,
  useSkillRevision,
  useSkillsHome,
} from "./skillsServer";
import { useWorkScope } from "./work";

type DetailTab = "read" | "scope" | "revisions";

const MODE_LABELS: Record<MoorageSkillActivationMode, string | Msg> = {
  listed: msg({ context: "skill activation mode" })`Listed`,
  on_request: msg({ context: "skill activation mode" })`On request`,
  off: msg({ context: "skill activation mode" })`Off`,
};

const MODES: ReadonlyArray<MoorageSkillActivationMode> = ["listed", "on_request", "off"];

interface HierarchyRow {
  readonly key: string;
  readonly target: MoorageSkillBindingTarget;
  readonly label: string;
  readonly parentProductSlug: string | null;
  readonly indent: 0 | 1 | 2;
  readonly isCurrentContext: boolean;
}

function targetKey(target: MoorageSkillBindingTarget): string {
  return target.kind === "everywhere" ? "everywhere" : `${target.kind}:${target.slug}`;
}

function buildHierarchyRows(
  scope: MoorageSkillScope,
  products: ReadonlyArray<ProductEntry>,
  activeProductSlug: string | null,
  activeProjectSlug: string | null,
  everywhereLabel: string,
): ReadonlyArray<HierarchyRow> {
  const rows: Array<HierarchyRow> = [];

  if (scope.kind === "shared") {
    rows.push({
      key: "everywhere",
      target: { kind: "everywhere" },
      label: everywhereLabel,
      parentProductSlug: null,
      indent: 0,
      isCurrentContext: activeProductSlug === null,
    });
    const sortedProducts = [...products].sort((left, right) => {
      const leftActive = activeProductSlug === left.slug ? 0 : 1;
      const rightActive = activeProductSlug === right.slug ? 0 : 1;
      return leftActive - rightActive || left.name.localeCompare(right.name);
    });
    for (const product of sortedProducts) {
      rows.push({
        key: `product:${product.slug}`,
        target: { kind: "product", slug: product.slug },
        label: product.name,
        parentProductSlug: null,
        indent: 1,
        isCurrentContext: activeProductSlug === product.slug && activeProjectSlug === null,
      });
      for (const project of product.projects) {
        rows.push({
          key: `project:${project.slug}`,
          target: { kind: "project", slug: project.slug },
          label: project.name,
          parentProductSlug: product.slug,
          indent: 2,
          isCurrentContext: activeProjectSlug === project.slug,
        });
      }
    }
    return rows;
  }

  if (scope.kind === "product") {
    const product = products.find((entry) => entry.slug === scope.slug);
    rows.push({
      key: `product:${scope.slug}`,
      target: { kind: "product", slug: scope.slug },
      label: product?.name ?? scope.slug,
      parentProductSlug: null,
      indent: 0,
      isCurrentContext: activeProductSlug === scope.slug && activeProjectSlug === null,
    });
    for (const project of product?.projects ?? []) {
      rows.push({
        key: `project:${project.slug}`,
        target: { kind: "project", slug: project.slug },
        label: project.name,
        parentProductSlug: scope.slug,
        indent: 1,
        isCurrentContext: activeProjectSlug === project.slug,
      });
    }
    return rows;
  }

  let foundProject: ProjectEntry | undefined;
  let parentProductSlug: string | null = null;
  for (const product of products) {
    const match = product.projects.find((entry) => entry.slug === scope.slug);
    if (match) {
      foundProject = match;
      parentProductSlug = product.slug;
      break;
    }
  }
  rows.push({
    key: `project:${scope.slug}`,
    target: { kind: "project", slug: scope.slug },
    label: foundProject?.name ?? scope.slug,
    parentProductSlug,
    indent: 0,
    isCurrentContext: activeProjectSlug === scope.slug,
  });
  return rows;
}

function orderSkillFiles(files: ReadonlyArray<MoorageSkillFile>): ReadonlyArray<MoorageSkillFile> {
  return [...files].sort((left, right) => {
    if (left.path === "SKILL.md") return -1;
    if (right.path === "SKILL.md") return 1;
    return left.path.localeCompare(right.path);
  });
}

function isMarkdownPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown");
}

function byteLengthOf(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

type ProposalFileStatus = "added" | "modified" | "removed" | "unchanged";

interface ProposalFileSummary {
  readonly path: string;
  readonly status: ProposalFileStatus;
  readonly executable: boolean;
  readonly text: string | null;
  readonly bytes: number;
}

function summarizeProposalFiles(
  headFiles: ReadonlyArray<MoorageSkillFile>,
  proposalFiles: ReadonlyArray<MoorageSkillFile>,
): ReadonlyArray<ProposalFileSummary> {
  const headByPath = new Map(headFiles.map((file) => [file.path, file]));
  const proposalByPath = new Map(proposalFiles.map((file) => [file.path, file]));
  const items: Array<ProposalFileSummary> = [];

  for (const file of orderSkillFiles(proposalFiles)) {
    const existing = headByPath.get(file.path);
    const status: ProposalFileStatus =
      existing === undefined
        ? "added"
        : existing.text !== file.text || existing.executable !== file.executable
          ? "modified"
          : "unchanged";
    items.push({
      path: file.path,
      status,
      executable: file.executable,
      text: file.text,
      bytes: byteLengthOf(file.text),
    });
  }

  for (const file of orderSkillFiles(headFiles)) {
    if (!proposalByPath.has(file.path)) {
      items.push({
        path: file.path,
        status: "removed",
        executable: file.executable,
        text: null,
        bytes: byteLengthOf(file.text),
      });
    }
  }

  return items;
}

function targetIcon(target: MoorageSkillBindingTarget): AppSymbolName {
  if (target.kind === "everywhere") return "globe";
  if (target.kind === "product") return "square.grid.2x2";
  return "folder";
}

function FileCodeViewer({ file }: { readonly file: MoorageSkillFile }) {
  return (
    <View className="overflow-hidden rounded-2xl border border-border bg-card">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator
        contentContainerStyle={{ padding: 14, minWidth: "100%" }}
      >
        <Text selectable className="font-mono text-xs leading-5 text-foreground">
          {file.text || " "}
        </Text>
      </ScrollView>
    </View>
  );
}

function ReadSkillSection({ detail }: { readonly detail: MoorageSkillDetail }) {
  const gt = useGT();
  const styles = useMarkdownPreviewStyles();
  const files = orderSkillFiles(detail.headFiles);
  const [selectedPath, setSelectedPath] = useState<string>("SKILL.md");
  const [showRaw, setShowRaw] = useState(false);

  const selectedFile = files.find((file) => file.path === selectedPath) ?? files[0] ?? null;
  const isMarkdown = selectedFile !== null && isMarkdownPath(selectedFile.path);
  const renderedMarkdown =
    selectedFile !== null && isMarkdown ? maskMarkdownFrontmatter(selectedFile.text).trim() : "";

  if (selectedFile === null) {
    return (
      <View className="px-5 pt-8">
        <EmptyState
          title={gt`No files`}
          detail={gt`This skill bundle has no files.`}
          variant="plain"
        />
      </View>
    );
  }

  const lineCount = selectedFile.text === "" ? 0 : selectedFile.text.split("\n").length;

  return (
    <View className="gap-3 px-4 pt-4">
      {files.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8, alignItems: "center" }}
        >
          {files.map((file) => (
            <Chip
              key={file.path}
              label={file.path}
              icon={file.path.startsWith("scripts/") || file.executable ? "terminal" : "doc.text"}
              selected={file.path === selectedFile.path}
              onPress={() => {
                setSelectedPath(file.path);
                setShowRaw(false);
              }}
            />
          ))}
        </ScrollView>
      ) : null}

      <View className="flex-row items-center justify-between gap-2 px-1">
        <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
          <Text
            className="font-mono text-xs font-t3-medium text-foreground-muted"
            numberOfLines={1}
          >
            {selectedFile.path}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {`· ${gt`${plural({ count: lineCount }, { one: part`${{ count: lineCount }} line`, other: part`${{ count: lineCount }} lines` })}`} · ${formatSkillBytes(byteLengthOf(selectedFile.text))}`}
          </Text>
          {selectedFile.executable ? (
            <View className="rounded-full bg-subtle-strong px-2 py-0.5">
              <Text className="text-2xs font-t3-medium text-foreground-muted">
                {gt`Executable`}
              </Text>
            </View>
          ) : null}
        </View>
        {isMarkdown ? (
          <Chip
            size="small"
            label={showRaw ? gt`Rendered` : gt`Raw`}
            onPress={() => setShowRaw((current) => !current)}
          />
        ) : null}
      </View>

      {isMarkdown && !showRaw ? (
        <View className="rounded-2xl border border-border bg-card p-4">
          {renderedMarkdown ? (
            <SelectableMarkdownText
              markdown={renderedMarkdown}
              textStyle={styles.nativeTextStyle}
              onLinkPress={(href) => void tryOpenWebLink(href, "markdown-link")}
            />
          ) : (
            <Text className="text-sm text-foreground-muted">
              <T>This file only contains frontmatter.</T>
            </Text>
          )}
        </View>
      ) : (
        <FileCodeViewer file={selectedFile} />
      )}
    </View>
  );
}

function ScopeAndPinsSection({
  detail,
  products,
  activeProductSlug,
  activeProjectSlug,
  mayChange,
}: {
  readonly detail: MoorageSkillDetail;
  readonly products: ReadonlyArray<ProductEntry>;
  readonly activeProductSlug: string | null;
  readonly activeProjectSlug: string | null;
  readonly mayChange: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { skill, revisions } = detail;
  const retired = skill.retiredAt !== null;
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const everywhereLabel = gt({ context: "skill binding target" })`Everywhere`;
  const rows = buildHierarchyRows(
    skill.scope,
    products,
    activeProductSlug,
    activeProjectSlug,
    everywhereLabel,
  );

  const reportError = (problem: string | null) => {
    if (problem !== null) Dialog.alert(gt`Not saved`, problem);
  };

  const handleSetBinding = async (
    target: MoorageSkillBindingTarget,
    mode: MoorageSkillActivationMode,
    pinnedRev: number | null,
    expectedRevision: number | undefined,
  ) => {
    const key = targetKey(target);
    setBusyKey(key);
    const problem = await setSkillBinding({
      name: skill.name,
      target,
      mode,
      pinnedRev,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    });
    setBusyKey(null);
    reportError(problem);
  };

  const handleResetBinding = async (
    target: MoorageSkillBindingTarget,
    expectedRevision: number,
  ) => {
    const key = targetKey(target);
    setBusyKey(key);
    const problem = await resetSkillBinding({
      name: skill.name,
      target,
      expectedRevision,
    });
    setBusyKey(null);
    reportError(problem);
  };

  const handleToggleRetire = () => {
    if (busyKey !== null) return;
    const run = async () => {
      setBusyKey("lifecycle");
      const problem = retired
        ? await unretireSkill({ name: skill.name, expectedRevision: skill.revision })
        : await retireSkill({ name: skill.name, expectedRevision: skill.revision });
      setBusyKey(null);
      reportError(problem);
    };
    if (retired) {
      void run();
      return;
    }
    void Dialog.confirm({
      title: gt`Retire $${{ name: skill.name }}?`,
      message: gt`It stops resolving in every project and marks pinned bindings as broken until you unretire it.`,
      confirmText: gt`Retire`,
      destructive: true,
      onConfirm: () => {
        void run();
      },
    });
  };

  return (
    <View className="gap-4 px-4 pt-4">
      <View className="gap-1 px-1">
        <Text className="text-xs font-t3-semibold uppercase text-foreground-muted">
          <T>Bindings &amp; Pins</T>
        </Text>
        <Text className="text-xs leading-5 text-foreground-muted">
          <T>
            Control where agents see <Var>{`$${skill.name}`}</Var> and whether each tier follows the
            latest revision (v<Var>{skill.headRev}</Var>) or stays pinned.
          </T>
        </Text>
      </View>

      <View className="overflow-hidden rounded-2xl border border-border bg-card">
        {rows.map((row, index) => {
          const decision = resolveSkillInheritanceAt({
            skill,
            target: row.target,
            parentProductSlug: row.parentProductSlug,
          });
          const explicit = decision.explicitBinding;
          const effectiveMode = decision.mode;
          const rowBusy = busyKey === row.key;
          const controlsDisabled = !mayChange || retired || rowBusy;
          const pinDisabled = controlsDisabled || effectiveMode === null || effectiveMode === "off";
          const hasParentLayer = row.target.kind !== "everywhere" && row.indent > 0;
          const pinLabel =
            decision.pinnedRev === null
              ? gt`Latest (v${{ rev: skill.headRev }})`
              : gt`Pinned v${{ rev: decision.pinnedRev }}`;

          const statusParts = [
            effectiveMode === null ? gt`Not bound` : m(MODE_LABELS[effectiveMode]),
            decision.inheritedFrom !== null
              ? gt`from ${{ target: formatSkillTarget(decision.inheritedFrom, products, m) }}`
              : explicit !== null
                ? gt({ context: "binding origin" })`explicit`
                : gt`inherited off`,
            ...(effectiveMode !== null && effectiveMode !== "off"
              ? [
                  decision.pinnedRev === null
                    ? gt`latest (v${{ rev: skill.headRev }})`
                    : gt`pinned v${{ rev: decision.pinnedRev }}`,
                ]
              : []),
          ];

          const pinTrigger = (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Version pin for ${{ target: row.label }}`}
              disabled={pinDisabled}
              className={cn(
                "flex-row items-center gap-1.5 rounded-full border border-border bg-subtle px-3 py-1.5",
                pinDisabled ? "opacity-45" : "active:opacity-70",
              )}
            >
              <SymbolView name="pin" size={12} tintColorClassName="accent-icon-muted" />
              <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                {pinLabel}
              </Text>
              <SymbolView name="chevron.down" size={10} tintColorClassName="accent-icon-muted" />
            </Pressable>
          );

          return (
            <View
              key={row.key}
              className={cn("gap-2.5 px-4 py-3.5", index > 0 && "border-t border-border-subtle")}
              style={{ paddingLeft: 16 + row.indent * 14 }}
            >
              <View className="flex-row items-start gap-2.5">
                <View className="pt-0.5">
                  <SymbolView
                    name={targetIcon(row.target)}
                    size={15}
                    tintColorClassName="accent-icon-muted"
                  />
                </View>
                <View className="min-w-0 flex-1 gap-0.5">
                  <View className="flex-row flex-wrap items-center gap-1.5">
                    <Text className="text-sm font-t3-semibold text-foreground" numberOfLines={1}>
                      {row.label}
                    </Text>
                    {row.isCurrentContext ? (
                      <View className="rounded-full bg-subtle-strong px-2 py-0.5">
                        <Text className="text-2xs font-t3-medium text-foreground-muted">
                          {gt({ context: "current workspace scope badge" })`Here`}
                        </Text>
                      </View>
                    ) : null}
                    {decision.brokenPin ? (
                      <View className="flex-row items-center gap-1 rounded-full bg-danger px-2 py-0.5">
                        <SymbolView
                          name="exclamationmark.triangle"
                          size={11}
                          tintColorClassName="accent-danger-foreground"
                        />
                        <Text className="text-2xs font-t3-semibold text-danger-foreground">
                          {gt`Broken pin · v${{ rev: decision.pinnedRev ?? 0 }}`}
                        </Text>
                      </View>
                    ) : decision.stalePin ? (
                      <View className="flex-row items-center gap-1 rounded-full bg-warning px-2 py-0.5">
                        <SymbolView
                          name="pin"
                          size={11}
                          tintColorClassName="accent-warning-foreground"
                        />
                        <Text className="text-2xs font-t3-semibold text-warning-foreground">
                          {gt`Stale pin · v${{ rev: decision.pinnedRev ?? 0 }} behind v${{ head: skill.headRev }}`}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <Text className="text-xs text-foreground-muted">{statusParts.join(" · ")}</Text>
                </View>
                {rowBusy ? <AppActivityIndicator size="small" /> : null}
              </View>

              <View className="flex-row flex-wrap items-center gap-1.5">
                {MODES.map((mode) => (
                  <Chip
                    key={mode}
                    size="small"
                    label={m(MODE_LABELS[mode])}
                    selected={effectiveMode === mode}
                    disabled={controlsDisabled}
                    onPress={() =>
                      void handleSetBinding(
                        row.target,
                        mode,
                        explicit?.pinnedRev ?? decision.pinnedRev,
                        explicit?.revision,
                      )
                    }
                  />
                ))}
              </View>

              <View className="flex-row flex-wrap items-center gap-2">
                {pinDisabled ? (
                  pinTrigger
                ) : (
                  <Menu
                    title={gt`Pin revision`}
                    actions={[
                      {
                        id: "latest",
                        title: gt`Latest (v${{ rev: skill.headRev }})`,
                        state: decision.pinnedRev === null ? "on" : "off",
                      },
                      ...revisions.map((entry) => ({
                        id: String(entry.rev),
                        title: gt`Pinned v${{ rev: entry.rev }}`,
                        state:
                          decision.pinnedRev === entry.rev ? ("on" as const) : ("off" as const),
                      })),
                    ]}
                    onPressAction={({ nativeEvent }) => {
                      const nextPin =
                        nativeEvent.event === "latest" ? null : Number(nativeEvent.event);
                      const nextMode = explicit?.mode ?? effectiveMode ?? "listed";
                      void handleSetBinding(row.target, nextMode, nextPin, explicit?.revision);
                    }}
                  >
                    {pinTrigger}
                  </Menu>
                )}

                {decision.stalePin && explicit !== null && mayChange && !retired ? (
                  <Chip
                    size="small"
                    label={gt`Follow latest`}
                    disabled={rowBusy}
                    onPress={() =>
                      void handleSetBinding(row.target, explicit.mode, null, explicit.revision)
                    }
                  />
                ) : null}

                {explicit !== null && mayChange && !retired ? (
                  <Chip
                    size="small"
                    icon="arrow.uturn.backward"
                    label={hasParentLayer ? gt`Reset to inherited` : gt`Clear`}
                    disabled={rowBusy}
                    onPress={() => void handleResetBinding(row.target, explicit.revision)}
                  />
                ) : null}
              </View>
            </View>
          );
        })}
      </View>

      {mayChange ? (
        <View className="gap-3 rounded-2xl border border-border bg-card p-4">
          <Text className="text-xs font-t3-semibold uppercase text-foreground-muted">
            <T>Lifecycle</T>
          </Text>
          <Text className="text-sm leading-5 text-foreground-muted">
            {retired
              ? gt`This skill is retired and inactive everywhere. Unretire it to edit or re-enable.`
              : gt`Retiring disables this skill without deleting its revision history.`}
          </Text>
          <Button
            label={
              busyKey === "lifecycle"
                ? retired
                  ? gt`Unretiring…`
                  : gt`Retiring…`
                : retired
                  ? gt`Unretire skill`
                  : gt`Retire skill`
            }
            icon="archivebox"
            tone={retired ? "secondary" : "danger"}
            size="compact"
            disabled={busyKey !== null}
            onPress={handleToggleRetire}
          />
        </View>
      ) : null}
    </View>
  );
}

function ProposalReviewCard({
  detail,
  proposal,
  mayChange,
  mayApprove,
}: {
  readonly detail: MoorageSkillDetail;
  readonly proposal: MoorageSkillProposal;
  readonly mayChange: boolean;
  readonly mayApprove: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [expandedFilePath, setExpandedFilePath] = useState<string | null>(null);

  const baseRev = proposal.baseRevision;
  const headRev = detail.skill.headRev;
  const baseMoved = baseRev !== null && baseRev !== headRev;
  const retired = detail.skill.retiredAt !== null;
  const fileSummaries = summarizeProposalFiles(detail.headFiles, proposal.files);
  const changedCount = fileSummaries.filter((entry) => entry.status !== "unchanged").length;
  const scriptsChanged = proposal.isNew
    ? proposal.hasScripts
    : fileSummaries.some(
        (entry) => entry.status !== "unchanged" && entry.path.startsWith("scripts/"),
      );

  const statusLabel = (status: ProposalFileStatus) => {
    switch (status) {
      case "added":
        return gt({ context: "file change status" })`Added`;
      case "modified":
        return gt({ context: "file change status" })`Modified`;
      case "removed":
        return gt({ context: "file change status" })`Removed`;
      case "unchanged":
        return gt({ context: "file change status" })`Unchanged`;
    }
  };

  const handleDecision = async (decision: "approve" | "reject") => {
    setBusy(decision);
    const trimmed = note.trim();
    const input = {
      proposalId: proposal.id,
      ...(trimmed ? { note: trimmed } : {}),
    };
    const problem =
      decision === "approve" ? await approveSkillProposal(input) : await rejectSkillProposal(input);
    setBusy(null);
    if (problem !== null) {
      Dialog.alert(decision === "approve" ? gt`Could not approve` : gt`Could not reject`, problem);
      return;
    }
    setNote("");
  };

  return (
    <View className="gap-3 rounded-2xl border border-border bg-card p-4">
      <View className="flex-row flex-wrap items-center gap-1.5">
        <View className="rounded-full bg-update px-2.5 py-0.5">
          <Text className="text-2xs font-t3-semibold text-update-foreground">
            {gt`Pending proposal`}
          </Text>
        </View>
        <Text className="text-xs font-t3-medium text-foreground">
          {gt`By ${{ actor: formatSkillActor(proposal.actor, m) }}`}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {"· "}
          <RelativeTime timestamp={new Date(proposal.createdAt).toISOString()} />
        </Text>
        {baseRev !== null ? (
          <Text className="text-xs tabular-nums text-foreground-muted">
            {gt`· based on v${{ rev: baseRev }}`}
          </Text>
        ) : null}
      </View>

      {baseMoved ? (
        <Notice
          icon="exclamationmark.triangle"
          message={gt`Head moved from v${{ base: baseRev }} to v${{ head: headRev }} since this proposal was created.`}
        />
      ) : null}

      {proposal.note ? (
        <Text selectable className="text-sm leading-5 text-foreground">
          {proposal.note}
        </Text>
      ) : null}

      {scriptsChanged ? (
        <Notice
          tone="danger"
          icon="terminal"
          message={gt`This proposal includes files under scripts/. Review script changes carefully before approving.`}
        />
      ) : null}

      {proposal.touchesAllowedTools ? (
        <Notice
          tone="danger"
          icon="exclamationmark.shield.fill"
          message={gt`Modifies allowed-tools in frontmatter, which grants tool permissions in Claude Code.`}
        />
      ) : null}

      {proposal.notices.length > 0 ? (
        <View className="gap-1.5">
          {proposal.notices.map((notice) => (
            <Notice
              key={`${notice.code}:${notice.path}`}
              tone={notice.severity === "warning" ? "danger" : "default"}
              icon="exclamationmark.triangle"
              message={notice.message}
            />
          ))}
        </View>
      ) : null}

      <View className="gap-1.5">
        <Text className="text-xs font-t3-medium text-foreground-muted">
          {gt`${plural(
            { count: changedCount },
            {
              one: part`${{ count: changedCount }} changed file`,
              other: part`${{ count: changedCount }} changed files`,
            },
          )} (${{ total: proposal.files.length }} total)`}
        </Text>
        <View className="overflow-hidden rounded-xl border border-border-subtle bg-subtle">
          {fileSummaries.map((entry, index) => {
            const expanded = expandedFilePath === entry.path;
            return (
              <View key={entry.path} className={cn(index > 0 && "border-t border-border-subtle")}>
                <Pressable
                  accessibilityRole="button"
                  disabled={entry.text === null}
                  onPress={() => setExpandedFilePath(expanded ? null : entry.path)}
                  className="flex-row items-center gap-2 px-3 py-2.5 active:bg-row-hover"
                >
                  <SymbolView
                    name={
                      entry.path.startsWith("scripts/") || entry.executable
                        ? "terminal"
                        : "doc.text"
                    }
                    size={13}
                    tintColorClassName="accent-icon-muted"
                  />
                  <Text
                    className="min-w-0 flex-1 font-mono text-xs text-foreground"
                    numberOfLines={1}
                  >
                    {entry.path}
                  </Text>
                  <Text
                    className={cn(
                      "text-2xs font-t3-semibold",
                      entry.status === "removed"
                        ? "text-danger-foreground"
                        : entry.status === "added" || entry.status === "modified"
                          ? "text-primary-text"
                          : "text-foreground-muted",
                    )}
                  >
                    {statusLabel(entry.status)}
                  </Text>
                  {entry.text !== null ? (
                    <SymbolView
                      name={expanded ? "chevron.up" : "chevron.down"}
                      size={11}
                      tintColorClassName="accent-icon-muted"
                    />
                  ) : null}
                </Pressable>
                {expanded && entry.text !== null ? (
                  <ScrollView
                    horizontal
                    className="border-t border-border-subtle bg-card"
                    contentContainerStyle={{ padding: 12, minWidth: "100%" }}
                  >
                    <Text selectable className="font-mono text-xs leading-5 text-foreground">
                      {entry.text || " "}
                    </Text>
                  </ScrollView>
                ) : null}
              </View>
            );
          })}
        </View>
      </View>

      {mayChange ? (
        <View className="gap-2.5 border-t border-border-subtle pt-3">
          <TextInput
            accessibilityLabel={gt`Review note`}
            placeholder={gt`Optional review note`}
            value={note}
            onChangeText={setNote}
            className="rounded-xl border border-border bg-input px-3 py-2 text-sm text-foreground"
          />
          {!mayApprove ? (
            <Text className="text-xs text-foreground-muted">
              <T>Approving proposals requires settings-write permission on this server.</T>
            </Text>
          ) : retired ? (
            <Text className="text-xs text-foreground-muted">
              <T>Unretire this skill before approving proposals.</T>
            </Text>
          ) : null}
          <View className="flex-row gap-2.5">
            <View className="flex-1">
              <Button
                label={busy === "reject" ? gt`Rejecting…` : gt`Reject`}
                icon="xmark"
                tone="danger"
                size="compact"
                fullWidth
                disabled={busy !== null}
                onPress={() => void handleDecision("reject")}
              />
            </View>
            <View className="flex-1">
              <Button
                label={busy === "approve" ? gt`Approving…` : gt`Approve`}
                icon="checkmark"
                tone="primary"
                size="compact"
                fullWidth
                disabled={busy !== null || !mayApprove || retired}
                onPress={() => void handleDecision("approve")}
              />
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}

function RevisionFilesPreview({
  skillName,
  rev,
  isHead,
  headFiles,
}: {
  readonly skillName: string;
  readonly rev: number;
  readonly isHead: boolean;
  readonly headFiles: ReadonlyArray<MoorageSkillFile>;
}) {
  const gt = useGT();
  const { revision, loading, error } = useSkillRevision(
    isHead ? null : skillName,
    isHead ? null : rev,
  );
  const files = isHead ? headFiles : (revision?.files ?? null);

  if (files === null) {
    return (
      <View className="border-t border-border-subtle px-4 py-3">
        {loading ? (
          <View className="flex-row items-center gap-2">
            <AppActivityIndicator size="small" />
            <Text className="text-xs text-foreground-muted">
              <T>Loading revision files…</T>
            </Text>
          </View>
        ) : (
          <Text className="text-xs text-danger-foreground">
            {error ?? gt`Could not load revision files.`}
          </Text>
        )}
      </View>
    );
  }

  return (
    <View className="gap-2 border-t border-border-subtle bg-subtle px-4 py-3">
      {orderSkillFiles(files).map((file) => (
        <View key={file.path} className="gap-1">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="font-mono text-xs font-t3-medium text-foreground">{file.path}</Text>
            <Text className="text-2xs text-foreground-muted">
              {formatSkillBytes(byteLengthOf(file.text))}
            </Text>
          </View>
          <ScrollView
            horizontal
            className="max-h-48 rounded-xl border border-border-subtle bg-card"
            contentContainerStyle={{ padding: 10, minWidth: "100%" }}
          >
            <Text selectable className="font-mono text-xs leading-5 text-foreground">
              {file.text || " "}
            </Text>
          </ScrollView>
        </View>
      ))}
    </View>
  );
}

function RevisionsAndProposalsSection({
  detail,
  mayChange,
  mayApprove,
}: {
  readonly detail: MoorageSkillDetail;
  readonly mayChange: boolean;
  readonly mayApprove: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { skill, revisions, proposals } = detail;
  const retired = skill.retiredAt !== null;
  const pendingProposals = proposals.filter((entry) => entry.status === "pending");
  const [expandedRev, setExpandedRev] = useState<number | null>(null);
  const [restoringRev, setRestoringRev] = useState<number | null>(null);

  const handleRestore = (targetRev: number) => {
    if (restoringRev !== null || !mayChange || retired) return;
    void Dialog.confirm({
      title: gt`Restore v${{ rev: targetRev }}?`,
      message: gt`This publishes v${{ next: skill.headRev + 1 }} with the exact files from v${{ rev: targetRev }}.`,
      confirmText: gt`Restore`,
      onConfirm: () => {
        setRestoringRev(targetRev);
        void restoreSkillRevision(detail, targetRev).then((problem) => {
          setRestoringRev(null);
          if (problem !== null) Dialog.alert(gt`Could not restore`, problem);
        });
      },
    });
  };

  return (
    <View className="gap-5 px-4 pt-4">
      {pendingProposals.length > 0 ? (
        <View className="gap-3">
          <Text className="px-1 text-xs font-t3-semibold uppercase text-foreground-muted">
            {gt`Pending AI proposals (${{ count: pendingProposals.length }})`}
          </Text>
          {pendingProposals.map((proposal) => (
            <ProposalReviewCard
              key={proposal.id}
              detail={detail}
              proposal={proposal}
              mayChange={mayChange}
              mayApprove={mayApprove}
            />
          ))}
        </View>
      ) : null}

      <View className="gap-2.5">
        <Text className="px-1 text-xs font-t3-semibold uppercase text-foreground-muted">
          {gt`Revision history (${{ count: revisions.length }})`}
        </Text>
        <View className="overflow-hidden rounded-2xl border border-border bg-card">
          {revisions.map((entry, index) => {
            const isHead = entry.rev === skill.headRev;
            const expanded = expandedRev === entry.rev;
            return (
              <View key={entry.rev} className={cn(index > 0 && "border-t border-border-subtle")}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setExpandedRev(expanded ? null : entry.rev)}
                  className="gap-1.5 px-4 py-3 active:bg-row-hover"
                >
                  <View className="flex-row items-center gap-2">
                    <Text className="font-mono text-sm font-t3-bold tabular-nums text-foreground">
                      {`v${entry.rev}`}
                    </Text>
                    {isHead ? (
                      <View className="rounded-full bg-subtle-strong px-2 py-0.5">
                        <Text className="text-2xs font-t3-semibold text-foreground-muted">
                          {gt({ context: "latest skill revision badge" })`Head`}
                        </Text>
                      </View>
                    ) : null}
                    {entry.hasScripts ? (
                      <SymbolView
                        name="terminal"
                        size={12}
                        tintColorClassName="accent-icon-muted"
                      />
                    ) : null}
                    <View className="flex-1" />
                    <Text className="text-2xs tabular-nums text-foreground-muted">
                      <RelativeTime timestamp={new Date(entry.createdAt).toISOString()} />
                    </Text>
                    <SymbolView
                      name={expanded ? "chevron.up" : "chevron.down"}
                      size={12}
                      tintColorClassName="accent-icon-muted"
                    />
                  </View>

                  <Text className="text-sm text-foreground" numberOfLines={2}>
                    {entry.note || gt`Published changes`}
                  </Text>

                  <View className="flex-row items-center justify-between gap-2 pt-0.5">
                    <Text
                      className="min-w-0 flex-1 text-xs text-foreground-muted"
                      numberOfLines={1}
                    >
                      {`${formatSkillActor(entry.actor, m)} · ${gt`${plural(
                        { count: entry.fileCount },
                        {
                          one: part`${{ count: entry.fileCount }} file`,
                          other: part`${{ count: entry.fileCount }} files`,
                        },
                      )}`} · ${formatSkillBytes(entry.totalBytes)}`}
                    </Text>
                    {!isHead && mayChange && !retired ? (
                      <Chip
                        size="small"
                        icon="arrow.uturn.backward"
                        label={restoringRev === entry.rev ? gt`Restoring…` : gt`Restore`}
                        disabled={restoringRev !== null}
                        onPress={() => handleRestore(entry.rev)}
                      />
                    ) : null}
                  </View>
                </Pressable>

                {expanded ? (
                  <RevisionFilesPreview
                    skillName={skill.name}
                    rev={entry.rev}
                    isHead={isHead}
                    headFiles={detail.headFiles}
                  />
                ) : null}
              </View>
            );
          })}
        </View>
      </View>
    </View>
  );
}

function SkillPageFrame({
  title,
  subtitle,
  action,
  refreshing,
  onRefresh,
  children,
}: {
  readonly title: string;
  readonly subtitle: string;
  readonly action: ReactNode;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
  readonly children: ReactNode;
}) {
  const { layout } = useAdaptiveWorkspaceLayout();
  const insets = useSafeAreaInsets();
  const goBack = useAndroidWorkspaceBack();
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={title}
        subtitle={subtitle}
        onBack={layout.usesSplitView ? undefined : goBack}
      />
      <ScreenContent>
        <NativeScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ paddingBottom: 28 }}
          refreshControl={
            onRefresh ? (
              <RefreshControl refreshing={refreshing === true} onRefresh={onRefresh} />
            ) : undefined
          }
        >
          {children}
        </NativeScrollView>
        {action ? (
          <View
            className="border-t border-border-subtle px-4 pt-3"
            style={{ paddingBottom: Math.max(insets.bottom, 12) }}
          >
            {action}
          </View>
        ) : null}
      </ScreenContent>
    </View>
  );
}

export function SkillDetailScreen({
  route,
}: StaticScreenProps<{
  readonly name: string;
}>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const skillName = route.params.name;
  const { environmentId: skillsHome } = useSkillsHome();
  const { detail, loading, notFound, error, refresh } = useSkillDetail(skillName);
  const { products } = useProducts();
  const [workScope] = useWorkScope();
  const checkouts = useProjects();
  const mayChange = useMayChangeSkills();
  const mayApprove = useMayApproveSkillProposal();

  const [tab, setTab] = useState<DetailTab>("read");
  const [refreshing, setRefreshing] = useState(false);
  const [startingThread, setStartingThread] = useState(false);

  const handleRefresh = async () => {
    setRefreshing(true);
    await settlePromise(async () => refresh());
    setRefreshing(false);
  };

  if (detail === null) {
    return (
      <SkillPageFrame
        title={`$${skillName}`}
        subtitle=""
        action={null}
        refreshing={refreshing}
        onRefresh={() => void handleRefresh()}
      >
        {loading ? (
          <View className="items-center justify-center px-8 pt-20">
            <AppActivityIndicator />
          </View>
        ) : notFound ? (
          <View className="px-8 pt-16">
            <EmptyState
              title={gt`$${{ name: skillName }} was not found`}
              detail={gt`It may have been removed or belongs to another server.`}
              variant="plain"
            />
          </View>
        ) : (
          <View className="px-8 pt-16">
            <EmptyState
              title={gt`Could not load skill`}
              detail={error ?? gt`Try again in a moment.`}
              variant="plain"
              action={<Button label={gt`Retry`} size="compact" onPress={refresh} />}
            />
          </View>
        )}
      </SkillPageFrame>
    );
  }

  const { skill, proposals } = detail;
  const retired = skill.retiredAt !== null;
  const scopeLabel = formatSkillScope(skill.scope, products, m);
  const pinStatus = skillHasStaleOrBrokenPin(skill);
  const pendingProposals = proposals.filter((entry) => entry.status === "pending");
  const shownWorkScope = findWorkScope(products, workScope.slug);

  const handleAskAgentToEdit = async () => {
    if (startingThread || retired) return;
    const targetProject = findCheckoutForSkill({
      skill,
      products,
      checkouts,
      preferredEnvironmentId: skillsHome,
      activeScopeProjects: shownWorkScope?.projects,
    });
    if (targetProject === null) {
      Dialog.alert(
        gt`No project available`,
        gt`Add a project checkout on a connected environment to ask an agent to edit this skill.`,
      );
      return;
    }

    setStartingThread(true);
    try {
      await waitForComposerDraftsLoaded();
      const draftKey = createNewTaskDraft({
        environmentId: targetProject.environmentId,
        projectId: targetProject.id,
      });
      const prompt = `Help me edit the Moorage skill $moorage:${skill.name} (currently v${skill.headRev}). Inspect its current files first, then ask what changes I'd like to make before publishing or proposing updates.`;
      setComposerDraftText(draftKey, prompt);
      navigation.dispatch(
        StackActions.push("Thread", {
          draft: {
            draftId: draftKey,
            title: gt`Edit $${{ name: skill.name }}`,
          },
        }),
      );
    } catch {
      Dialog.alert(gt`Could not open a thread`, gt`Try again in a moment.`);
    }
    setStartingThread(false);
  };

  const revisionsTabLabel =
    pendingProposals.length > 0
      ? gt`Revisions (${{ count: pendingProposals.length }})`
      : gt`Revisions`;

  return (
    <SkillPageFrame
      title={`$${skill.name}`}
      subtitle={
        retired ? gt`Retired · v${{ rev: skill.headRev }}` : `${scopeLabel} · v${skill.headRev}`
      }
      refreshing={refreshing}
      onRefresh={() => void handleRefresh()}
      action={
        retired ? null : (
          <Button
            label={gt`Ask an agent to edit`}
            icon="square.and.pencil"
            tone="primary"
            fullWidth
            loading={startingThread}
            onPress={() => void handleAskAgentToEdit()}
          />
        )
      }
    >
      <View className="gap-3 px-4 pt-4">
        <View className="gap-2 px-1">
          <View className="flex-row flex-wrap items-center gap-1.5">
            <View className="rounded-full bg-subtle-strong px-2.5 py-0.5">
              <Text className="text-xs font-t3-medium text-foreground-muted">{scopeLabel}</Text>
            </View>
            <View className="rounded-full bg-subtle-strong px-2.5 py-0.5">
              <Text className="font-mono text-xs font-t3-medium tabular-nums text-foreground-muted">
                {`v${skill.headRev}`}
              </Text>
            </View>
            {retired ? (
              <View className="rounded-full bg-warning px-2.5 py-0.5">
                <Text className="text-xs font-t3-semibold text-warning-foreground">
                  {gt({ context: "skill status" })`Retired`}
                </Text>
              </View>
            ) : null}
            {pinStatus.broken ? (
              <View className="flex-row items-center gap-1 rounded-full bg-danger px-2.5 py-0.5">
                <SymbolView
                  name="exclamationmark.triangle"
                  size={12}
                  tintColorClassName="accent-danger-foreground"
                />
                <Text className="text-xs font-t3-semibold text-danger-foreground">
                  {gt`Broken pin`}
                </Text>
              </View>
            ) : pinStatus.stale ? (
              <View className="flex-row items-center gap-1 rounded-full bg-warning px-2.5 py-0.5">
                <SymbolView name="pin" size={12} tintColorClassName="accent-warning-foreground" />
                <Text className="text-xs font-t3-semibold text-warning-foreground">
                  {gt`Stale pin`}
                </Text>
              </View>
            ) : null}
          </View>

          {skill.description ? (
            <Text selectable className="text-base leading-6 text-foreground">
              {skill.description}
            </Text>
          ) : null}
        </View>

        {pendingProposals.length > 0 && tab !== "revisions" ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setTab("revisions")}
            className="flex-row items-center justify-between gap-2 rounded-2xl bg-update px-3.5 py-2.5 active:opacity-80"
          >
            <Text className="min-w-0 flex-1 text-xs font-t3-semibold text-update-foreground">
              {gt`${plural(
                { count: pendingProposals.length },
                {
                  one: part`${{ count: pendingProposals.length }} AI proposal awaiting review`,
                  other: part`${{ count: pendingProposals.length }} AI proposals awaiting review`,
                },
              )}`}
            </Text>
            <Text className="text-xs font-t3-bold text-update-foreground">
              <T>Review</T>
            </Text>
          </Pressable>
        ) : null}

        {skill.notices.length > 0 ? (
          <View className="gap-1.5">
            {skill.notices.map((notice) => (
              <Notice
                key={`${notice.code}:${notice.path}`}
                tone={notice.severity === "warning" ? "danger" : "default"}
                icon="exclamationmark.triangle"
                message={notice.message}
              />
            ))}
          </View>
        ) : null}

        <SegmentedControl
          size="compact"
          role="tab"
          selected={tab}
          onSelect={setTab}
          options={[
            { value: "read", label: gt({ context: "skill detail tab" })`Read` },
            { value: "scope", label: gt`Scope & Pins` },
            { value: "revisions", label: revisionsTabLabel },
          ]}
        />
      </View>

      {tab === "read" ? (
        <ReadSkillSection key={skill.name} detail={detail} />
      ) : tab === "scope" ? (
        <ScopeAndPinsSection
          key={skill.name}
          detail={detail}
          products={products}
          activeProductSlug={shownWorkScope?.product?.slug ?? null}
          activeProjectSlug={shownWorkScope?.project?.slug ?? null}
          mayChange={mayChange}
        />
      ) : (
        <RevisionsAndProposalsSection
          key={skill.name}
          detail={detail}
          mayChange={mayChange}
          mayApprove={mayApprove}
        />
      )}
    </SkillPageFrame>
  );
}
