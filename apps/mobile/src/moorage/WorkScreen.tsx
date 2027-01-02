/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { LegendList } from "@legendapp/list/react-native";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import {
  featureOf,
  findWorkScope,
  groupByFeature,
  isOpenWork,
  type FeatureGroup,
  type Milestone,
  type ProductEntry,
  type ProjectEntry,
  type WorkRow,
} from "@t3tools/client-runtime/moorage-work-shapes";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Keyboard, Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../components/ui/AppBar";
import { Chip } from "../components/ui/Chip";
import { EmptyState } from "../components/ui/EmptyState";
import { ScreenContent } from "../components/ui/ScreenContent";
import { SegmentedControl } from "../components/ui/SegmentedControl";
import { useContentTopInset } from "../components/ui/useBarInset";
import { WorkspaceConnectionTitle } from "../features/home/WorkspaceConnectionTitle";
import { useSelectWorkspaceDetail } from "../features/layout/workspace/useSelectWorkspaceDetail";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../features/layout/workspace/WorkspaceTabsContext";
import { openSettings } from "../features/settings/settings-navigation";
import { useHardwareBack } from "../lib/backHandler";
import { NativeScrollView } from "../native/NativeScrollViewMarker";
import { useProducts } from "./products";
import { SkillsScreen } from "./SkillsScreen";
import { useSkillsHome, useSkillsList } from "./skillsServer";
import { FeatureHeadingView, MilestoneRowView, WorkRowView } from "./WorkRows";
import { WorkTitle } from "./WorkTitle";
import { useWorkGrouped, useWorkScope, useWorkSection, workInScope, type WorkView } from "./work";

/** Merged, On dev and Released wait for the person's check before they are Done. */
const TO_CHECK: ReadonlyArray<WorkRow["state"]> = ["landed", "on_dev", "released"];
const isListed = (row: WorkRow) => isOpenWork(row) || TO_CHECK.includes(row.state);

const STATES = [
  { key: "all", label: "All open", shows: (_row: WorkRow) => true },
  { key: "proposed", label: "To decide", shows: (row: WorkRow) => row.state === "proposed" },
  { key: "to_check", label: "To check", shows: (row: WorkRow) => TO_CHECK.includes(row.state) },
  {
    key: "in_progress",
    label: "In progress",
    shows: (row: WorkRow) => row.state === "in_progress",
  },
  { key: "accepted", label: "Ready", shows: (row: WorkRow) => row.state === "accepted" },
] as const;

/** The item open beside the list on a tablet, as `slug:number`. */
function openItemKey(state: {
  readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object }>;
}) {
  const params = state.routes.findLast((route) => route.name === "WorkItem")?.params as
    | { readonly slug: string; readonly number: number }
    | undefined;
  return params ? `${params.slug}:${params.number}` : null;
}

type Entry =
  | {
      readonly kind: "item";
      readonly key: string;
      readonly project: ProjectEntry;
      readonly row: WorkRow;
    }
  | {
      readonly kind: "heading";
      readonly key: string;
      readonly head: FeatureGroup["head"];
      readonly count: number;
    }
  | {
      readonly kind: "milestone";
      readonly key: string;
      readonly project: ProjectEntry;
      readonly milestone: Milestone;
      readonly members: ReadonlyArray<WorkRow>;
    };

type Listed = Pick<Extract<Entry, { kind: "item" }>, "project" | "row">;

const itemEntry = ({ project, row }: Listed): Entry => ({
  kind: "item",
  key: `${project.slug}:${row.number}`,
  project,
  row,
});

/** Each Feature as a heading, then its items. */
const groupedEntries = (rows: ReadonlyArray<Listed>): ReadonlyArray<Entry> =>
  groupByFeature(rows.map(({ project, row }) => ({ ...row, project }))).flatMap((group) => [
    {
      kind: "heading",
      // As an item's key: a Feature is never also a row of its own here.
      key: group.head === null ? "no-feature" : `${group.head.project.slug}:${group.head.number}`,
      head: group.head,
      count: group.rows.length,
    },
    ...group.rows.map((row) => itemEntry({ project: row.project, row })),
  ]);

/**
 * What the list shows, and how many items each state has. One call with plain values, so that the
 * compiler keeps its answer: with a hook between the steps, every render would sort and group anew.
 */
function listWork(
  products: ReadonlyArray<ProductEntry>,
  slug: string,
  view: WorkView,
  state: (typeof STATES)[number]["key"],
  query: string,
  grouped: boolean,
): { readonly entries: ReadonlyArray<Entry>; readonly counts: ReadonlyArray<number> } {
  const work = workInScope(products, slug);
  if (view === "milestones")
    return {
      counts: [],
      entries: work.milestones
        .filter((entry) => entry.milestone.title.toLowerCase().includes(query))
        .map((entry) => ({
          kind: "milestone",
          key: `${entry.project.slug}:${entry.milestone.key}`,
          ...entry,
        })),
    };
  const open = work.rows.filter((entry) => isListed(entry.row));
  const { shows } = STATES.find((entry) => entry.key === state)!;
  const matching = open.filter(
    ({ row }) =>
      shows(row) &&
      (String(row.number).startsWith(query) || row.title.toLowerCase().includes(query)),
  );
  return {
    counts: STATES.map((entry) => open.filter(({ row }) => entry.shows(row)).length),
    entries: grouped ? groupedEntries(matching) : matching.map(itemEntry),
  };
}

/**
 * The Work tab. A phone has no left side, so the web's left-side choices sit above the list: the
 * Project in the title, then Items or Milestones, then the state.
 */
export function WorkScreen({ sidebar = false }: { readonly sidebar?: boolean }) {
  const gt = useGT();
  const navigation = useNavigation();
  const workspace = useWorkspaceTabControls()!;
  const tab = useWorkspaceTabsSelector((state) => state.tabs.work)!;
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const selectDetail = useSelectWorkspaceDetail();
  const [scope, setScope] = useWorkScope();
  const [grouped, setGrouped] = useWorkGrouped();
  const [section, setSection] = useWorkSection();
  const keepsSkills = useSkillsHome().environmentId !== null;
  const { pendingProposals } = useSkillsList();
  const showingSkills = keepsSkills && section === "skills";
  const openItem = useNavigationState(openItemKey);
  const [state, setState] = useState<(typeof STATES)[number]["key"]>("all");
  const { products, loading } = useProducts();
  const showProject = findWorkScope(products, scope.slug)?.project == null;
  const searching = tab.searchMode !== "resting";
  const query = searching ? tab.query.trim().toLowerCase() : "";
  const { entries, counts } = listWork(products, scope.slug, scope.view, state, query, grouped);
  const closeSearch = () => {
    Keyboard.dismiss();
    workspace.dispatch({ type: "cancel", tab: "work" });
  };
  useHardwareBack(searching && workspace.isTabActive("work"), () => {
    closeSearch();
    return true;
  });

  const sectionSwitcher = keepsSkills ? (
    <View style={{ paddingHorizontal: sidebar ? 20 : 12, paddingTop: 12, paddingBottom: 4 }}>
      <SegmentedControl
        size="compact"
        role="tab"
        selected={section}
        onSelect={setSection}
        options={[
          { value: "work", label: gt({ context: "work tab section" })`Work` },
          {
            value: "skills",
            label:
              pendingProposals > 0
                ? gt`Skills (${{ count: pendingProposals }})`
                : gt({ context: "work tab section" })`Skills`,
          },
        ]}
      />
    </View>
  ) : null;

  const list = showingSkills ? (
    <SkillsScreen sidebar={sidebar} headerTop={sectionSwitcher} />
  ) : (
    <LegendList
      key={`${scope.slug}:${scope.view}`}
      data={entries}
      extraData={openItem}
      keyExtractor={(entry) => entry.key}
      getItemType={(entry) => entry.kind}
      estimatedItemSize={84}
      recycleItems
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      renderScrollComponent={Platform.OS === "ios" ? NativeScrollView : undefined}
      contentInset={Platform.OS === "ios" ? { top: contentTopInset } : undefined}
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, workspace.bottomClearance) }}
      ListHeaderComponent={
        <View>
          {sectionSwitcher}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{
              paddingHorizontal: sidebar ? 20 : 12,
              paddingTop: sectionSwitcher ? 4 : 12,
              paddingBottom: 8,
              gap: 8,
              alignItems: "center",
            }}
          >
            <Chip
              label="Items"
              selected={scope.view === "items"}
              onPress={() => setScope({ ...scope, view: "items" })}
            />
            <Chip
              label="Milestones"
              selected={scope.view === "milestones"}
              onPress={() => setScope({ ...scope, view: "milestones" })}
            />
            {scope.view === "items" ? (
              <>
                <View className="mx-1 h-5 w-px bg-border" />
                <Chip
                  label="By Feature"
                  accessibilityLabel="Group by Feature"
                  selected={grouped}
                  onPress={() => setGrouped(!grouped)}
                />
                <View className="mx-1 h-5 w-px bg-border" />
                {STATES.map((entry, index) => (
                  <Chip
                    key={entry.key}
                    label={`${entry.label} ${counts[index]}`}
                    selected={state === entry.key}
                    onPress={() => setState(entry.key)}
                  />
                ))}
              </>
            ) : null}
          </ScrollView>
        </View>
      }
      ListEmptyComponent={
        // Until the server's list is read, nothing: never "Nothing here" for a moment.
        loading ? null : (
          <View className="px-8 pt-16">
            <EmptyState
              title={scope.view === "milestones" ? "No open Milestones" : "Nothing here"}
              detail={query ? "Nothing matches your search." : "There is none yet."}
              variant="plain"
            />
          </View>
        )
      }
      renderItem={({ item }) => {
        if (item.kind === "milestone")
          return (
            <MilestoneRowView
              milestone={item.milestone}
              projectName={showProject ? item.project.name : undefined}
              members={item.members}
              onPress={() =>
                selectDetail({
                  name: "Milestone",
                  params: { slug: item.project.slug, milestone: item.milestone.key },
                })
              }
            />
          );
        const openWorkItem = (slug: string, number: number) => {
          Keyboard.dismiss();
          selectDetail({ name: "WorkItem", params: { slug, number } });
        };
        const selected = sidebar && openItem === item.key;
        if (item.kind === "heading") {
          const { head } = item;
          return (
            <FeatureHeadingView
              head={head}
              count={item.count}
              projectName={showProject ? head?.project.name : undefined}
              sidebar={sidebar}
              selected={selected}
              onPress={() => head && openWorkItem(head.project.slug, head.number)}
            />
          );
        }
        const { project, row } = item;
        return (
          <WorkRowView
            row={row}
            projectName={showProject ? project.name : undefined}
            featureTitle={grouped ? undefined : featureOf({ ...row, project })?.title}
            sidebar={sidebar}
            selected={selected}
            onPress={() => openWorkItem(project.slug, row.number)}
          />
        );
      }}
    />
  );

  if (Platform.OS === "ios")
    return <View className={sidebar ? "flex-1 bg-drawer" : "flex-1 bg-screen"}>{list}</View>;
  return (
    <View className="flex-1 bg-header">
      <AppBar
        title="Work"
        titleContent={
          <WorkspaceConnectionTitle
            grow
            onPress={() => openSettings(navigation, "SettingsEnvironments")}
            brand={<WorkTitle />}
          />
        }
        search={{
          value: tab.query,
          onChangeText: (next) => workspace.dispatch({ type: "query", tab: "work", query: next }),
          placeholder: showingSkills
            ? gt`Search skills`
            : scope.view === "milestones"
              ? "Search Milestones"
              : "Number or title",
          active: searching,
          onOpen: () => workspace.dispatch({ type: "search", tab: "work" }),
          onClose: closeSearch,
        }}
      />
      <ScreenContent {...(sidebar ? { insetHorizontal: true } : {})}>{list}</ScreenContent>
    </View>
  );
}
