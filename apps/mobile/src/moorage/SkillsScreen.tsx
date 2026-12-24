import { LegendList } from "@legendapp/list/react-native";
import { useNavigationState } from "@react-navigation/native";
import { findWorkScope, type ProductEntry } from "@t3tools/client-runtime/moorage-sample-work";
import {
  skillHasStaleOrBrokenPin,
  skillScopeMatchesContext,
} from "@t3tools/client-runtime/moorage-skills";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { MoorageSkillSummary } from "@t3tools/contracts/moorageSkills";
import { msg, part, plural, useGT, useMessages, type Msg } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Keyboard, Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../components/RelativeTime";
import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import { Chip } from "../components/ui/Chip";
import { EmptyState } from "../components/ui/EmptyState";
import { RefreshControl } from "../components/ui/RefreshControl";
import { useContentTopInset } from "../components/ui/useBarInset";
import { useSelectWorkspaceDetail } from "../features/layout/workspace/useSelectWorkspaceDetail";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../features/layout/workspace/WorkspaceTabsContext";
import { cn } from "../lib/cn";
import { NativeScrollView } from "../native/NativeScrollViewMarker";
import { useProducts } from "./products";
import { formatSkillScope, useSkillsHome, useSkillsList } from "./skillsServer";
import { useWorkScope } from "./work";

type SkillsFilter = "all" | "proposals" | "shared" | "product" | "project" | "retired";

const FILTERS: ReadonlyArray<{ readonly key: SkillsFilter; readonly label: string | Msg }> = [
  { key: "all", label: msg({ context: "skills filter chip" })`All` },
  { key: "proposals", label: msg("Pending proposals") },
  { key: "shared", label: msg({ context: "skill scope" })`Shared` },
  { key: "product", label: msg({ context: "skill scope" })`Product` },
  { key: "project", label: msg({ context: "skill scope" })`Project` },
  { key: "retired", label: msg({ context: "skill status" })`Retired` },
];

/** The skill open beside the list on a tablet, by name. */
function openSkillName(state: {
  readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object }>;
}): string | null {
  const params = state.routes.findLast((route) => route.name === "Skill")?.params as
    | { readonly name?: string }
    | undefined;
  return typeof params?.name === "string" ? params.name : null;
}

function matchesFilter(
  skill: MoorageSkillSummary,
  filter: SkillsFilter,
  productSlug: string | null,
  projectSlug: string | null,
  productProjectSlugs: ReadonlySet<string>,
): boolean {
  if (filter === "retired") return skill.retiredAt !== null;
  if (skill.retiredAt !== null) return false;
  switch (filter) {
    case "all":
      return skillScopeMatchesContext({
        skill,
        productSlug,
        projectSlug,
        productProjectSlugs,
      });
    case "proposals":
      return skill.pendingProposalCount > 0;
    case "shared":
      return skill.scope.kind === "shared";
    case "product":
      return (
        skill.scope.kind === "product" && (productSlug === null || skill.scope.slug === productSlug)
      );
    case "project": {
      if (skill.scope.kind !== "project") return false;
      if (projectSlug !== null) return skill.scope.slug === projectSlug;
      if (productSlug !== null) return productProjectSlugs.has(skill.scope.slug);
      return true;
    }
  }
}

function matchesQuery(skill: MoorageSkillSummary, query: string): boolean {
  if (query === "") return true;
  return (
    skill.name.toLowerCase().includes(query) || skill.description.toLowerCase().includes(query)
  );
}

function SkillRowView({
  skill,
  products,
  selected,
  sidebar,
  onPress,
}: {
  readonly skill: MoorageSkillSummary;
  readonly products: ReadonlyArray<ProductEntry>;
  readonly selected: boolean;
  readonly sidebar: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const pinStatus = skillHasStaleOrBrokenPin(skill);
  const scopeLabel = formatSkillScope(skill.scope, products, m);
  const retired = skill.retiredAt !== null;
  const activeBindingCount = skill.bindings.filter(
    (binding) => binding.mode === "listed" || binding.mode === "on_request",
  ).length;
  const updatedAt = new Date(skill.updatedAt).toISOString();

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={gt`Skill $${{ name: skill.name }}, v${{ rev: skill.headRev }}, ${{ scope: scopeLabel }}`}
      onPress={onPress}
      className={cn(
        "flex-row items-center gap-3 px-4 active:bg-row-hover",
        sidebar && "px-5",
        selected && "bg-thread-selected",
      )}
    >
      <View className="min-w-0 flex-1 gap-1 border-b border-border-subtle py-3">
        <View className="flex-row items-center gap-1.5">
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
            {`${scopeLabel} · v${skill.headRev}`}
          </Text>
          {skill.hasScripts ? (
            <SymbolView name="terminal" size={12} tintColorClassName="accent-icon-muted" />
          ) : null}
          <Text className="text-2xs tabular-nums text-foreground-muted">
            <RelativeTime timestamp={updatedAt} />
          </Text>
        </View>

        <Text
          className={cn(
            "font-mono text-base leading-5 font-t3-semibold text-foreground",
            retired && "line-through opacity-60",
          )}
          numberOfLines={1}
        >
          {`$${skill.name}`}
        </Text>

        {skill.description ? (
          <Text className="text-sm leading-5 text-foreground-muted" numberOfLines={2}>
            {skill.description}
          </Text>
        ) : null}

        {retired ||
        skill.pendingProposalCount > 0 ||
        pinStatus.broken ||
        pinStatus.stale ||
        activeBindingCount > 0 ? (
          <View className="flex-row flex-wrap items-center gap-1.5 pt-0.5">
            {retired ? (
              <View className="rounded-full bg-subtle-strong px-2 py-0.5">
                <Text className="text-2xs font-t3-medium text-foreground-muted">
                  {gt({ context: "skill status" })`Retired`}
                </Text>
              </View>
            ) : null}

            {skill.pendingProposalCount > 0 ? (
              <View className="rounded-full bg-update px-2 py-0.5">
                <Text className="text-2xs font-t3-semibold tabular-nums text-update-foreground">
                  {gt`${plural(
                    { count: skill.pendingProposalCount },
                    {
                      one: part`${{ count: skill.pendingProposalCount }} proposal`,
                      other: part`${{ count: skill.pendingProposalCount }} proposals`,
                    },
                  )}`}
                </Text>
              </View>
            ) : null}

            {pinStatus.broken ? (
              <View className="flex-row items-center gap-1 rounded-full bg-danger px-2 py-0.5">
                <SymbolView
                  name="exclamationmark.triangle"
                  size={11}
                  tintColorClassName="accent-danger-foreground"
                />
                <Text className="text-2xs font-t3-semibold text-danger-foreground">
                  {gt`Broken pin`}
                </Text>
              </View>
            ) : pinStatus.stale ? (
              <View className="flex-row items-center gap-1 rounded-full bg-warning px-2 py-0.5">
                <SymbolView name="pin" size={11} tintColorClassName="accent-warning-foreground" />
                <Text className="text-2xs font-t3-semibold text-warning-foreground">
                  {gt`Stale pin`}
                </Text>
              </View>
            ) : null}

            {!retired && activeBindingCount > 0 ? (
              <Text className="text-2xs text-foreground-muted">
                {gt`${plural(
                  { count: activeBindingCount },
                  {
                    one: part`${{ count: activeBindingCount }} binding`,
                    other: part`${{ count: activeBindingCount }} bindings`,
                  },
                )}`}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
      {sidebar ? null : (
        <SymbolView name="chevron.right" size={14} tintColorClassName="accent-icon-muted" />
      )}
    </Pressable>
  );
}

/**
 * Mobile Skills browser rendered inside the Work tab (and usable standalone).
 * Respects the active Product/Project scope from WorkTitle and the shared tab search bar.
 */
export function SkillsScreen({
  sidebar = false,
  headerTop,
}: {
  readonly sidebar?: boolean;
  readonly headerTop?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const workspace = useWorkspaceTabControls();
  const tab = useWorkspaceTabsSelector((state) => state.tabs.work);
  const selectDetail = useSelectWorkspaceDetail();
  const openSkill = useNavigationState(openSkillName);
  const [workScope] = useWorkScope();
  const { products } = useProducts();
  const { keepsSkills, waiting } = useSkillsHome();
  const { skills, loading, error, refresh } = useSkillsList();
  const [filter, setFilter] = useState<SkillsFilter>("all");
  const [refreshing, setRefreshing] = useState(false);

  const shownScope = findWorkScope(products, workScope.slug);
  const productSlug = shownScope?.product?.slug ?? null;
  const projectSlug = shownScope?.project?.slug ?? null;
  const productProjectSlugs = new Set(
    shownScope?.product?.projects.map((entry) => entry.slug) ?? [],
  );

  const searching = tab !== undefined && tab.searchMode !== "resting";
  const query = searching ? tab.query.trim().toLowerCase() : "";

  const filtered = skills.filter(
    (skill) =>
      matchesFilter(skill, filter, productSlug, projectSlug, productProjectSlugs) &&
      matchesQuery(skill, query),
  );

  const countFor = (candidate: SkillsFilter) =>
    skills.filter((skill) =>
      matchesFilter(skill, candidate, productSlug, projectSlug, productProjectSlugs),
    ).length;

  const handleRefresh = async () => {
    setRefreshing(true);
    await settlePromise(async () => refresh());
    setRefreshing(false);
  };

  return (
    <LegendList
      key={`${workScope.slug}:${filter}`}
      data={keepsSkills ? filtered : []}
      extraData={openSkill}
      keyExtractor={(skill) => skill.name}
      estimatedItemSize={96}
      recycleItems
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      renderScrollComponent={Platform.OS === "ios" ? NativeScrollView : undefined}
      contentInset={Platform.OS === "ios" ? { top: contentTopInset } : undefined}
      contentContainerStyle={{
        paddingBottom: Math.max(insets.bottom, workspace?.bottomClearance ?? 16),
      }}
      refreshControl={
        keepsSkills ? (
          <RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />
        ) : undefined
      }
      ListHeaderComponent={
        <View>
          {headerTop}
          {keepsSkills ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{
                paddingHorizontal: sidebar ? 20 : 12,
                paddingTop: headerTop ? 4 : 12,
                paddingBottom: 8,
                gap: 8,
                alignItems: "center",
              }}
            >
              {FILTERS.map((entry) => (
                <Chip
                  key={entry.key}
                  label={`${m(entry.label)} ${countFor(entry.key)}`}
                  selected={filter === entry.key}
                  onPress={() => setFilter(entry.key)}
                />
              ))}
            </ScrollView>
          ) : null}
        </View>
      }
      ListEmptyComponent={
        waiting || loading ? null : !keepsSkills ? (
          <View className="px-8 pt-16">
            <EmptyState
              title={gt`Skills unavailable`}
              detail={gt`Connect a server with Moorage Skills enabled to browse them here.`}
              variant="plain"
            />
          </View>
        ) : error !== null && skills.length === 0 ? (
          <View className="px-8 pt-16">
            <EmptyState
              title={gt`Could not load skills`}
              detail={error}
              variant="plain"
              action={<Button label={gt`Retry`} size="compact" onPress={refresh} />}
            />
          </View>
        ) : (
          <View className="px-8 pt-16">
            <EmptyState
              title={
                query
                  ? gt`No matching skills`
                  : filter === "proposals"
                    ? gt`No pending proposals`
                    : filter === "retired"
                      ? gt`No retired skills`
                      : gt`No skills here`
              }
              detail={
                query
                  ? gt`Try a different search term.`
                  : filter === "proposals"
                    ? gt`Agent-proposed skill edits will appear here for review.`
                    : gt`Skills in this scope will appear here once added.`
              }
              variant="plain"
            />
          </View>
        )
      }
      renderItem={({ item }) => (
        <SkillRowView
          skill={item}
          products={products}
          sidebar={sidebar}
          selected={sidebar && openSkill === item.name}
          onPress={() => {
            Keyboard.dismiss();
            selectDetail({ name: "Skill", params: { name: item.name } });
          }}
        />
      )}
    />
  );
}
