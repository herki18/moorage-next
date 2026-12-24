import type { ProductEntry, ProjectEntry } from "@t3tools/client-runtime/moorage-sample-work";
import {
  newerSkill,
  newestSkillRevAt,
  resolveSkillInheritanceAt,
  skillModeLabel,
  skillPlaceAbove,
  skillTargetLabel,
} from "@t3tools/client-runtime/moorage-skills";
import type {
  MoorageSkillActivationMode,
  MoorageSkillBindingTarget,
  MoorageSkillDetail,
  MoorageSkillScope,
  MoorageSkillSummary,
} from "@t3tools/contracts/moorageSkills";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import { Chip } from "../components/ui/Chip";
import * as Dialog from "../components/ui/Dialog";
import { Menu } from "../components/ui/Menu";
import { cn } from "../lib/cn";
import { resetSkillBinding, retireSkill, setSkillBinding, unretireSkill } from "./skillsServer";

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

function targetIcon(target: MoorageSkillBindingTarget): AppSymbolName {
  if (target.kind === "everywhere") return "globe";
  if (target.kind === "product") return "square.grid.2x2";
  return "folder";
}

/** Where the skill is on, on request or off, and at which version. */
export function SkillPlaces({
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
  const { revisions } = detail;
  const [saved, setSaved] = useState<MoorageSkillSummary | null>(null);
  // A second change right after the first must build on what the first one made.
  const skill = newerSkill(detail.skill, saved);
  const retired = skill.retiredAt !== null;
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const rows = buildHierarchyRows(
    skill.scope,
    products,
    activeProductSlug,
    activeProjectSlug,
    skillTargetLabel({ kind: "everywhere" }, products, m),
  );

  const run = async (key: string, sent: ReturnType<typeof setSkillBinding>) => {
    setBusyKey(key);
    const result = await sent;
    if (result.problem === null) setSaved(result.value);
    setBusyKey(null);
    if (result.problem !== null) Dialog.alert(gt`Not saved`, result.problem);
  };

  const handleSetBinding = (
    target: MoorageSkillBindingTarget,
    mode: MoorageSkillActivationMode,
    pinnedRev: number | null,
    expectedRevision: number | null,
  ) =>
    run(
      targetKey(target),
      setSkillBinding({ name: skill.name, target, mode, pinnedRev, expectedRevision }),
    );

  const handleResetBinding = (target: MoorageSkillBindingTarget, expectedRevision: number) =>
    run(targetKey(target), resetSkillBinding({ name: skill.name, target, expectedRevision }));

  const handleToggleRetire = () => {
    if (busyKey !== null) return;
    const input = { name: skill.name, expectedRevision: skill.revision };
    if (retired) {
      void run("lifecycle", unretireSkill(input));
      return;
    }
    void Dialog.confirm({
      title: gt`Retire ${{ name: skill.name }}?`,
      message: gt`Agents no longer get it anywhere until you bring it back. Its versions stay.`,
      confirmText: gt`Retire`,
      destructive: true,
      onConfirm: () => {
        void run("lifecycle", retireSkill(input));
      },
    });
  };

  return (
    <View className="gap-4 px-4 pt-4">
      <View className="gap-1 px-1">
        <Text className="text-xs font-t3-semibold text-foreground-muted">
          {gt`Where agents get it`.toUpperCase()}
        </Text>
        <Text className="text-xs leading-5 text-foreground-muted">
          <T>
            On: agents see it and use it when it fits. On request: only when you pick it in a
            message.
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
          const above = skillPlaceAbove(skill, row.target, row.parentProductSlug);
          const newest = newestSkillRevAt(skill, row.target);
          const newestLabel =
            newest === skill.headRev
              ? gt`Newest version (${{ version: newest }})`
              : gt`Newest version (${{ version: newest }} for now)`;
          const pinLabel =
            decision.pinnedRev === null
              ? newestLabel
              : gt`Always version ${{ version: decision.pinnedRev }}`;

          const statusParts = [
            effectiveMode === null ? skillModeLabel("off", m) : skillModeLabel(effectiveMode, m),
            decision.inheritedFrom !== null
              ? gt`as in ${{ place: skillTargetLabel(decision.inheritedFrom, products, m) }}`
              : explicit !== null
                ? gt`set here`
                : gt`not set`,
            ...(effectiveMode !== null && effectiveMode !== "off"
              ? [
                  decision.pinnedRev === null
                    ? gt`newest version`
                    : gt`always version ${{ version: decision.pinnedRev }}`,
                ]
              : []),
          ];

          const pinTrigger = (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Version for ${{ place: row.label }}`}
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
                          {gt`Version ${{ version: decision.pinnedRev }} is not used: retired`}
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
                          {gt`Newer version: ${{ version: skill.headRev }}`}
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
                    label={skillModeLabel(mode, m)}
                    selected={effectiveMode === mode}
                    disabled={controlsDisabled}
                    onPress={() =>
                      void handleSetBinding(
                        row.target,
                        mode,
                        decision.pinnedRev,
                        explicit?.revision ?? null,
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
                    title={gt`Version`}
                    actions={[
                      {
                        id: "latest",
                        title: newestLabel,
                        state: decision.pinnedRev === null ? "on" : "off",
                      },
                      ...revisions.map((entry) => ({
                        id: String(entry.rev),
                        title: gt`Always version ${{ version: entry.rev }}`,
                        state:
                          decision.pinnedRev === entry.rev ? ("on" as const) : ("off" as const),
                      })),
                    ]}
                    onPressAction={({ nativeEvent }) => {
                      const nextPin =
                        nativeEvent.event === "latest" ? null : Number(nativeEvent.event);
                      // Choosing what applies already would make a setting of its own out of it.
                      if (nextPin === decision.pinnedRev) return;
                      const nextMode = explicit?.mode ?? effectiveMode ?? "listed";
                      void handleSetBinding(
                        row.target,
                        nextMode,
                        nextPin,
                        explicit?.revision ?? null,
                      );
                    }}
                  >
                    {pinTrigger}
                  </Menu>
                )}

                {decision.stalePin && explicit !== null && mayChange && !retired ? (
                  <Chip
                    size="small"
                    label={gt`Use the newest`}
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
                    label={
                      above === null
                        ? gt`Remove setting`
                        : gt`Follow ${{ place: skillTargetLabel(above, products, m) }}`
                    }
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
          <Text className="text-sm leading-5 text-foreground-muted">
            {retired
              ? gt`This skill is retired: agents don't get it anywhere.`
              : gt`Retire it to take it away from all agents. Its versions stay, and you can bring it back.`}
          </Text>
          <Button
            label={retired ? gt`Bring back` : gt`Retire`}
            loading={busyKey === "lifecycle"}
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
