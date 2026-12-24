import { LegendList } from "@legendapp/list/react-native";
import { useNavigationState } from "@react-navigation/native";
import {
  findWorkScope,
  type ProductEntry,
  type WorkScope,
} from "@t3tools/client-runtime/moorage-sample-work";
import {
  skillHasStaleOrBrokenPin,
  skillScopeLabel,
  skillScopeMatchesContext,
  skillSourceLink,
  skillStateOnPage,
} from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillProposal, MoorageSkillSummary } from "@t3tools/contracts/moorageSkills";
import { msg, part, plural, useGT, useMessages, type Msg } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Keyboard, Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../components/RelativeTime";
import { AppActivityIndicator } from "../components/ui/AppActivityIndicator";
import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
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
import { SkillsProblem, SkillsStaleNotice } from "./SkillsProblem";
import {
  usePendingProposals,
  useSkillsHome,
  useSkillsList,
  useSkillsRefresh,
} from "./skillsServer";
import { useWorkScope } from "./work";

type SkillsFilter = "all" | "suggested" | "shared" | "product" | "project" | "retired";

const FILTERS: ReadonlyArray<{ readonly key: SkillsFilter; readonly label: string | Msg }> = [
  { key: "all", label: msg({ context: "skills filter chip" })`All` },
  { key: "suggested", label: msg({ context: "skills filter chip" })`Suggested` },
  { key: "shared", label: msg({ context: "a skill that belongs to no one product" })`Shared` },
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

interface Scope {
  readonly productSlug: string | null;
  readonly projectSlug: string | null;
  readonly productProjectSlugs: ReadonlySet<string>;
}

type Row =
  | { readonly name: string; readonly skill: MoorageSkillSummary }
  | {
      readonly name: string;
      readonly skill: null;
      /** What agents suggest under a name no skill has. */
      readonly proposals: ReadonlyArray<MoorageSkillProposal>;
    };

function matchesFilter(row: Row, filter: SkillsFilter, scope: Scope): boolean {
  if (row.skill === null)
    return (
      filter === "suggested" ||
      (filter === "all" &&
        row.proposals.some((proposal) => skillScopeMatchesContext({ skill: proposal, ...scope })))
    );
  const { skill } = row;
  // The number on the tab counts those of retired skills too.
  if (filter === "suggested") return skill.pendingProposalCount > 0;
  if (filter === "retired") return skill.retiredAt !== null;
  return (
    skill.retiredAt === null &&
    skillScopeMatchesContext({ skill, ...scope }) &&
    (filter === "all" || skill.scope.kind === filter)
  );
}

const suggestionsOf = (row: Row) =>
  row.skill === null ? row.proposals.length : row.skill.pendingProposalCount;

function matchesQuery(row: Row, query: string): boolean {
  const texts =
    row.skill === null
      ? row.proposals.map(({ description }) => description)
      : [row.skill.description];
  return [row.name, ...texts].some((text) => text.toLowerCase().includes(query));
}

function rowsOf(
  skills: ReadonlyArray<MoorageSkillSummary>,
  proposals: ReadonlyArray<MoorageSkillProposal>,
): ReadonlyArray<Row> {
  const known = new Set<string>(skills.map(({ name }) => name));
  const fresh = new Map<string, Array<MoorageSkillProposal>>();
  for (const proposal of proposals) {
    if (known.has(proposal.skillName)) continue;
    fresh.set(proposal.skillName, [...(fresh.get(proposal.skillName) ?? []), proposal]);
  }
  return [
    ...[...fresh].map(([name, entries]): Row => ({ name, skill: null, proposals: entries })),
    ...skills.map((skill): Row => ({ name: skill.name, skill })),
  ];
}

function Pill({ label, strong }: { readonly label: string; readonly strong?: boolean }) {
  return (
    <View className={cn("rounded-full px-2 py-0.5", strong ? "bg-update" : "bg-subtle-strong")}>
      <Text
        className={cn(
          "text-2xs font-t3-semibold tabular-nums",
          strong ? "text-update-foreground" : "text-foreground-muted",
        )}
      >
        {label}
      </Text>
    </View>
  );
}

function SkillRowView({
  row,
  products,
  shownScope,
  selected,
  sidebar,
  onPress,
}: {
  readonly row: Row;
  readonly products: ReadonlyArray<ProductEntry>;
  readonly shownScope: WorkScope | undefined;
  readonly selected: boolean;
  readonly sidebar: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { name, skill } = row;
  const shown = row.skill ?? row.proposals[0]!;
  const place = skillScopeLabel(shown.scope, products, m);
  const retired = skill !== null && skill.retiredAt !== null;
  const suggestions = suggestionsOf(row);
  const older = skill !== null && !retired && skillHasStaleOrBrokenPin(skill).stale;
  const used = skill !== null && skill.bindings.some(({ mode }) => mode !== "off");
  const updatedAt = new Date(skill?.updatedAt ?? shown.createdAt).toISOString();
  const version =
    skill === null || shownScope === undefined
      ? skill?.headRev
      : skillStateOnPage(skill, shownScope, products).rev;
  const facts = [
    place,
    ...(version === undefined ? [] : [gt`version ${{ version }}`]),
    ...(skill === null || skill.source === null ? [] : [skillSourceLink(skill.source).label]),
  ].join(" · ");
  const suggested = gt`${plural(
    { count: suggestions },
    {
      one: part`${{ count: suggestions }} suggestion`,
      other: part`${{ count: suggestions }} suggestions`,
    },
  )}`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={[
        name,
        facts,
        ...(skill === null ? [gt`New, suggested`] : suggestions > 0 ? [suggested] : []),
        ...(retired ? [m(msg({ context: "skill status" })`Retired`)] : []),
      ].join(", ")}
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
            {facts}
          </Text>
          {skill?.hasScripts ? (
            <SymbolView name="terminal" size={12} tintColorClassName="accent-icon-muted" />
          ) : null}
          <Text className="text-2xs tabular-nums text-foreground-muted">
            <RelativeTime timestamp={updatedAt} />
          </Text>
        </View>
        <Text
          className={cn(
            "text-base leading-5 font-t3-semibold text-foreground",
            retired && "opacity-60",
          )}
          numberOfLines={1}
        >
          {name}
        </Text>
        {shown.description === "" ? null : (
          <Text className="text-sm leading-5 text-foreground-muted" numberOfLines={2}>
            {shown.description}
          </Text>
        )}
        {skill !== null && !retired && suggestions === 0 && !older && used ? null : (
          <View className="flex-row flex-wrap items-center gap-1.5 pt-0.5">
            {skill === null ? <Pill strong label={gt`New, suggested`} /> : null}
            {skill !== null && suggestions > 0 ? <Pill strong label={suggested} /> : null}
            {retired ? <Pill label={gt({ context: "skill status" })`Retired`} /> : null}
            {older ? <Pill label={gt`Older version in use`} /> : null}
            {skill !== null && !retired && !used ? (
              <Pill label={gt({ context: "a skill that no place turned on" })`Off everywhere`} />
            ) : null}
          </View>
        )}
      </View>
      {sidebar ? null : (
        <SymbolView name="chevron.right" size={14} tintColorClassName="accent-icon-muted" />
      )}
    </Pressable>
  );
}

/** The skills of the place the Work tab shows, and what agents suggest. */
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
  const { environmentId, state } = useSkillsHome();
  const { skills, loading, error, refresh: retry } = useSkillsList();
  const waiting = usePendingProposals();
  const { refreshing, refresh } = useSkillsRefresh();
  const [filter, setFilter] = useState<SkillsFilter>("all");
  const kept = environmentId !== null;

  const shownScope = findWorkScope(products, workScope.slug);
  const scope: Scope = {
    productSlug: shownScope?.product?.slug ?? null,
    projectSlug: shownScope?.project?.slug ?? null,
    productProjectSlugs: new Set(shownScope?.product?.projects.map((entry) => entry.slug) ?? []),
  };
  const searching = tab !== undefined && tab.searchMode !== "resting";
  const query = searching ? tab.query.trim().toLowerCase() : "";

  const rows = kept && !loading ? rowsOf(skills, waiting.proposals) : [];
  const rowsFor = (candidate: SkillsFilter) =>
    rows.filter((row) => matchesFilter(row, candidate, scope));
  const countFor = (candidate: SkillsFilter) =>
    candidate === "suggested"
      ? rowsFor(candidate).reduce((count, row) => count + suggestionsOf(row), 0)
      : rowsFor(candidate).length;
  const nothing = skills.length === 0 && (loading || error !== null);

  return (
    <LegendList
      key={`${workScope.slug}:${filter}`}
      data={rowsFor(filter).filter((row) => matchesQuery(row, query))}
      extraData={openSkill}
      keyExtractor={(row) => row.name}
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
        kept ? (
          <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />
        ) : undefined
      }
      ListHeaderComponent={
        <View>
          {headerTop}
          {kept ? (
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
          {nothing ? null : (
            <View style={{ paddingHorizontal: sidebar ? 20 : 12, paddingBottom: 4 }}>
              <SkillsStaleNotice error={error ?? waiting.error} />
            </View>
          )}
        </View>
      }
      ListEmptyComponent={
        <View className="items-center pt-16">
          {state === "waiting" || (state === "here" && loading) ? (
            <AppActivityIndicator />
          ) : !kept || nothing ? (
            <SkillsProblem error={error} onRetry={retry} />
          ) : query !== "" ? (
            <EmptyState
              variant="plain"
              title={gt`No matching skills`}
              detail={gt`Try another word.`}
            />
          ) : filter === "suggested" ? (
            <EmptyState
              variant="plain"
              title={gt`Nothing suggested`}
              detail={gt`When an agent suggests a new skill or a change, you decide here.`}
            />
          ) : filter === "retired" ? (
            <EmptyState
              variant="plain"
              title={gt`No retired skills`}
              detail={gt`Skills you take away from all agents show here.`}
            />
          ) : (
            <EmptyState
              variant="plain"
              title={gt`No skills here`}
              detail={gt`Skills tell agents how you want work done. Write one or add one from GitHub in the web app.`}
            />
          )}
        </View>
      }
      renderItem={({ item }) => (
        <SkillRowView
          row={item}
          products={products}
          shownScope={shownScope}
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
